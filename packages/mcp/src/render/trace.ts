import type {
  AttributeValue,
  SpanRecord,
  TraceResponse,
} from "@nestrix-js/protocol";
import { clean, fmtMs, fmtPct, oneLine, plural, truncate } from "./format.js";

/** A span is slow when it lasts longer than this, or longer than `SLOW_SHARE` of the trace. */
export const SLOW_MS = 100;
export const SLOW_SHARE = 0.2;
/** The same statement this many times in one trace is called out. */
export const REPEAT_MIN = 3;
/** Calls with a longer pause between them are not one loop. */
const RUN_PAUSE_MS = 1000;
/** Spans drawn in the tree, by default. */
export const DEFAULT_MAX_SPANS = 400;
/** Hard cap on one rendered trace, in characters. */
export const MAX_OUTPUT_CHARS = 200_000;
/** Deeper than this, indentation is replaced by a `[depth N]` prefix. */
export const MAX_INDENT_DEPTH = 40;

const STATEMENT_KEYS = ["db.query.text", "db.statement"] as const;

/** The SQL (or other statement text) of a span, when it has one. */
export function statementOf(span: SpanRecord): string | undefined {
  for (const key of STATEMENT_KEYS) {
    const value = span.attributes[key];
    if (typeof value === "string" && value !== "") return oneLine(value);
  }
  return undefined;
}

/** The class of a method span: `AuthGuard` of `code.function.name = "AuthGuard.canActivate"`. */
export function classOf(span: SpanRecord): string | undefined {
  const name = span.attributes["code.function.name"];
  if (typeof name !== "string") return undefined;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : undefined;
}

export interface TraceTree {
  spans: SpanRecord[];
  byId: Map<string, SpanRecord>;
  /** Children by parent id, ordered by start time then id. */
  children: Map<string, SpanRecord[]>;
  /** Spans whose parent is not in the trace (a remote parent counts as none). */
  roots: SpanRecord[];
  /** Duration minus the time covered by children, never below 0. */
  selfMs: Map<string, number>;
  /** Duration of the longest root. */
  traceMs: number;
}

function byStart(a: SpanRecord, b: SpanRecord): number {
  return (
    a.startTimeUnixMs - b.startTimeUnixMs ||
    (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0)
  );
}

/** Builds the span tree and the self time of every span. Parallel children are counted once (union of their intervals). */
export function buildTree(trace: TraceResponse): TraceTree {
  const spans = [...trace.spans].sort(byStart);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const children = new Map<string, SpanRecord[]>();
  const roots: SpanRecord[] = [];
  for (const span of spans) {
    const parent = span.parentSpanId;
    if (parent !== undefined && parent !== span.spanId && byId.has(parent)) {
      const list = children.get(parent);
      if (list) list.push(span);
      else children.set(parent, [span]);
    } else {
      roots.push(span);
    }
  }
  // Parent cycles leave no root: start from the earliest span.
  const first = spans[0];
  if (roots.length === 0 && first !== undefined) roots.push(first);
  const selfMs = new Map<string, number>();
  for (const span of spans) {
    selfMs.set(span.spanId, selfTime(span, children.get(span.spanId) ?? []));
  }
  const traceMs = roots.reduce((max, r) => Math.max(max, r.durationMs), 0);
  return { spans, byId, children, roots, selfMs, traceMs };
}

function selfTime(span: SpanRecord, kids: SpanRecord[]): number {
  if (kids.length === 0) return span.durationMs;
  const from = span.startTimeUnixMs;
  const to = from + span.durationMs;
  const intervals = kids
    .map((k): [number, number] => [
      Math.max(from, k.startTimeUnixMs),
      Math.min(to, k.startTimeUnixMs + k.durationMs),
    ])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let curStart = Number.NaN;
  let curEnd = Number.NaN;
  for (const [a, b] of intervals) {
    if (Number.isNaN(curStart)) {
      curStart = a;
      curEnd = b;
    } else if (a <= curEnd) {
      curEnd = Math.max(curEnd, b);
    } else {
      covered += curEnd - curStart;
      curStart = a;
      curEnd = b;
    }
  }
  if (!Number.isNaN(curStart)) covered += curEnd - curStart;
  return Math.max(0, span.durationMs - covered);
}

export interface RepeatedStatement {
  statement: string;
  count: number;
  totalMs: number;
  /** Names of the parent spans the calls ran under, sorted. */
  parents: string[];
}

/**
 * The most calls in a row, each starting less than `RUN_PAUSE_MS` after those before it ended. A
 * timer that fires every few seconds, or a poll, stays in one trace but is no loop (D-130).
 */
function longestRun(calls: readonly SpanRecord[]): SpanRecord[] {
  let longest: SpanRecord[] = [];
  let run: SpanRecord[] = [];
  let end = Number.NEGATIVE_INFINITY;
  for (const call of [...calls].sort(
    (a, b) => a.startTimeUnixMs - b.startTimeUnixMs,
  )) {
    if (call.startTimeUnixMs - end >= RUN_PAUSE_MS) run = [];
    run.push(call);
    end = Math.max(end, call.startTimeUnixMs + call.durationMs);
    if (run.length > longest.length) longest = run;
  }
  return longest;
}

/** Statements that run at least `min` times in a row, most calls first. */
export function repeatedStatements(
  spans: readonly SpanRecord[],
  byId: ReadonlyMap<string, SpanRecord>,
  min = REPEAT_MIN,
): RepeatedStatement[] {
  const groups = new Map<string, SpanRecord[]>();
  for (const span of spans) {
    const statement = statementOf(span);
    if (statement === undefined) continue;
    const g = groups.get(statement);
    if (g === undefined) groups.set(statement, [span]);
    else g.push(span);
  }
  return [...groups]
    .map(([statement, all]) => {
      const calls = longestRun(all);
      const parents = calls.flatMap(
        (c) => byId.get(c.parentSpanId ?? "") ?? [],
      );
      return {
        statement,
        count: calls.length,
        totalMs: calls.reduce((sum, c) => sum + c.durationMs, 0),
        parents: [...new Set(parents.map((p) => clean(p.name, 60)))].sort(),
      };
    })
    .filter((g) => g.count >= min)
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.totalMs - a.totalMs ||
        (a.statement < b.statement ? -1 : 1),
    );
}

export interface SpanError {
  span: SpanRecord;
  type?: string;
  message?: string;
  /** The first stack frames (`at ...` lines), at most 3. */
  frames: string[];
  /** The exception is expected (`nestrix.exception.expected`): an answer, not counted (D-94). */
  expected?: boolean;
}

function marked(value: AttributeValue | undefined): boolean {
  return value === true || value === "true";
}

/** First `max` frames of a stack trace: its lines that start with `at `. */
export function firstFrames(stack: unknown, max = 3): string[] {
  if (typeof stack !== "string") return [];
  return stack
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("at "))
    .slice(0, max)
    .map((l) => clean(l, 160));
}

function str(value: AttributeValue | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Spans with an error status or an exception event, in start order. A span whose exceptions are
 * all marked `nestrix.exception.propagated` is left out: the same error is listed on the deeper
 * span that recorded it first (D-93). Expected exceptions are kept and flagged (D-94).
 */
export function spanErrors(spans: readonly SpanRecord[]): SpanError[] {
  const out: SpanError[] = [];
  for (const span of spans) {
    const exceptions = span.events.filter((e) => e.name === "exception");
    const own = exceptions.filter(
      (e) => !marked(e.attributes["nestrix.exception.propagated"]),
    );
    if (exceptions.length > 0 && own.length === 0) continue;
    const event =
      own.find((e) => !marked(e.attributes["nestrix.exception.expected"])) ??
      own[0];
    if (span.status.code !== "error" && event === undefined) continue;
    const type = str(event?.attributes["exception.type"]);
    const message =
      str(event?.attributes["exception.message"]) ?? span.status.message;
    const error: SpanError = {
      span,
      frames: firstFrames(event?.attributes["exception.stacktrace"]),
    };
    if (type !== undefined) error.type = type;
    if (message !== undefined) error.message = oneLine(message);
    if (marked(event?.attributes["nestrix.exception.expected"])) {
      error.expected = true;
    }
    out.push(error);
  }
  return out;
}

/** Attributes worth showing in a tree line; everything else is noise for a reader. */
function keyAttributes(span: SpanRecord, rootService?: string): string[] {
  const a = span.attributes;
  const out: string[] = [];
  const statement = statementOf(span);
  if (statement !== undefined) {
    const system = str(a["db.system.name"]) ?? str(a["db.system"]);
    out.push(`${clean(system ?? "db", 40)}: ${truncate(statement, 120)}`);
  }
  const method = str(a["http.request.method"]);
  const target =
    str(a["url.full"]) ?? str(a["http.route"]) ?? str(a["url.path"]);
  if (method !== undefined && span.kind === "client" && target !== undefined) {
    out.push(`${clean(method, 16)} ${clean(target, 100)}`);
  }
  const status = a["http.response.status_code"];
  if (typeof status === "number") out.push(`status ${status}`);
  const destination = str(a["messaging.destination.name"]);
  if (destination !== undefined) {
    out.push(
      `${clean(str(a["messaging.system"]) ?? "queue", 40)} ${clean(destination, 100)}`,
    );
  }
  if (span.service !== undefined && span.service !== rootService) {
    out.push(`service ${clean(span.service, 80)}`);
  }
  return out;
}

export interface RenderTraceOptions {
  maxSpans?: number;
  slowMs?: number;
}

/** A model-friendly rendering of one trace: header, call-outs, then an indented span tree with self times. */
export function renderTrace(
  trace: TraceResponse,
  options: RenderTraceOptions = {},
): string {
  const maxSpans = options.maxSpans ?? DEFAULT_MAX_SPANS;
  const slowMs = options.slowMs ?? SLOW_MS;
  const tree = buildTree(trace);
  const { spans, roots, selfMs, traceMs } = tree;
  const lines: string[] = [];

  if (spans.length === 0) {
    return `Trace ${clean(trace.traceId, 64)}: no spans stored.`;
  }
  const root = roots[0] as SpanRecord;
  const rootServiceRaw = str(trace.resource["service.name"]) ?? root.service;
  const rootService =
    rootServiceRaw === undefined ? undefined : clean(rootServiceRaw, 80);
  const releaseRaw = str(trace.resource["service.version"]);
  const release = releaseRaw === undefined ? undefined : clean(releaseRaw, 80);
  const methodRaw = str(root.attributes["http.request.method"]);
  const method = methodRaw === undefined ? undefined : clean(methodRaw, 16);
  const routeRaw = str(root.attributes["http.route"]);
  const route = routeRaw === undefined ? undefined : clean(routeRaw, 160);
  const statusCode = root.attributes["http.response.status_code"];
  const target = route ?? clean(str(root.attributes["url.path"]) ?? "", 160);
  const title =
    method && target ? `${method} ${target}` : clean(root.name, 160);
  const head = [
    `${title}${typeof statusCode === "number" ? ` -> ${statusCode}` : ""}`,
    fmtMs(traceMs),
    plural(spans.length, "span"),
  ];
  if (rootService) head.push(`service ${rootService}`);
  if (release) head.push(`release ${release}`);
  lines.push(`Trace ${clean(trace.traceId, 64)}: ${head.join(", ")}`);
  if (roots.length > 1) {
    lines.push(
      `(${roots.length} root spans: the trace crosses a boundary or lost a parent)`,
    );
  }

  const isSlow = (s: SpanRecord): boolean =>
    !roots.includes(s) &&
    (s.durationMs > slowMs ||
      (traceMs > 0 && s.durationMs > traceMs * SLOW_SHARE));
  const slow = spans.filter(isSlow);
  const errors = spanErrors(spans);
  const repeated = repeatedStatements(spans, tree.byId);

  if (repeated.length > 0) {
    lines.push("", "Repeated statements (possible N+1):");
    for (const r of repeated.slice(0, 5)) {
      const where =
        r.parents.length > 0
          ? ` under ${r.parents.slice(0, 2).join(", ")}`
          : "";
      lines.push(
        `- ${r.count}x ${truncate(r.statement, 160)} (${fmtMs(r.totalMs)} total${where})`,
      );
    }
    if (repeated.length > 5)
      lines.push(`- ... ${repeated.length - 5} more repeated statements`);
  }

  if (errors.length > 0) {
    lines.push("", `Errors (${errors.length}):`);
    for (const e of errors.slice(0, 10)) {
      const what =
        [e.type, e.message].filter(Boolean).join(": ") ||
        "error status, no message";
      lines.push(
        `- ${clean(e.span.name, 120)}: ${clean(what, 240)}${e.expected ? " (expected, not counted as an error)" : ""}`,
      );
      for (const f of e.frames) lines.push(`    ${f}`);
    }
    if (errors.length > 10)
      lines.push(`- ... ${errors.length - 10} more errors`);
  }

  if (slow.length > 0) {
    lines.push(
      "",
      `Slow spans (over ${fmtMs(slowMs)} or over ${trimPct(SLOW_SHARE)} of the trace), longest first:`,
    );
    const ranked = [...slow].sort(
      (a, b) => b.durationMs - a.durationMs || byStart(a, b),
    );
    for (const s of ranked.slice(0, 8)) {
      lines.push(
        `- ${clean(s.name, 120)}: ${fmtMs(s.durationMs)} (self ${fmtMs(selfMs.get(s.spanId) ?? 0)}, ${fmtPct(s.durationMs, traceMs)} of trace)`,
      );
    }
    if (ranked.length > 8)
      lines.push(`- ... ${ranked.length - 8} more slow spans`);
  }

  // Which spans to draw: all of them, or when there are too many, errors first, then slow spans,
  // then the longest others, each with as many ancestors as the budget still allows.
  const shown = new Set<string>();
  const errorIds = new Set(errors.map((e) => e.span.spanId));
  const flagged = new Set<string>([...errorIds, ...slow.map((s) => s.spanId)]);
  if (spans.length <= maxSpans) {
    for (const s of spans) shown.add(s.spanId);
  } else {
    const weight = (s: SpanRecord): number =>
      errorIds.has(s.spanId) ? 2 : flagged.has(s.spanId) ? 1 : 0;
    const ranked = [...spans].sort(
      (a, b) =>
        weight(b) - weight(a) || b.durationMs - a.durationMs || byStart(a, b),
    );
    for (const s of ranked) {
      if (shown.size >= maxSpans) break;
      if (shown.has(s.spanId)) continue;
      shown.add(s.spanId);
      // Ancestors count against the budget; a chain that does not fit is left detached.
      const seen = new Set<SpanRecord>([s]);
      let cursor =
        s.parentSpanId === undefined
          ? undefined
          : tree.byId.get(s.parentSpanId);
      while (
        cursor !== undefined &&
        !seen.has(cursor) &&
        !shown.has(cursor.spanId) &&
        shown.size < maxSpans
      ) {
        seen.add(cursor);
        shown.add(cursor.spanId);
        cursor =
          cursor.parentSpanId === undefined
            ? undefined
            : tree.byId.get(cursor.parentSpanId);
      }
    }
  }

  lines.push(
    "",
    "Span tree (duration, self time = duration minus time in child spans):",
  );
  const visited = new Set<SpanRecord>();
  const indent = (depth: number): string =>
    depth > MAX_INDENT_DEPTH ? `[depth ${depth}] ` : "  ".repeat(depth);
  type Work =
    | { kind: "span"; span: SpanRecord; depth: number }
    | { kind: "hidden"; hidden: SpanRecord[]; depth: number };
  const draw = (start: SpanRecord, startDepth: number): void => {
    const stack: Work[] = [{ kind: "span", span: start, depth: startDepth }];
    while (stack.length > 0) {
      const item = stack.pop() as Work;
      if (item.kind === "hidden") {
        lines.push(`${indent(item.depth)}${hiddenSummary(item.hidden, tree)}`);
        continue;
      }
      const { span, depth } = item;
      if (visited.has(span)) continue;
      visited.add(span);
      const flags = [
        errorIds.has(span.spanId) ? "ERROR" : "",
        flagged.has(span.spanId) && !errorIds.has(span.spanId) ? "SLOW" : "",
      ].filter(Boolean);
      const attrs = keyAttributes(span, rootService);
      const kids = tree.children.get(span.spanId) ?? [];
      const selfText =
        kids.length > 0 ? ` self ${fmtMs(selfMs.get(span.spanId) ?? 0)}` : "";
      lines.push(
        `${indent(depth)}${clean(span.name, 120)} [${clean(String(span.kind), 16)}] ${fmtMs(span.durationMs)}${selfText}${flags.length ? ` <${flags.join(",")}>` : ""}${attrs.length ? ` | ${attrs.join(" | ")}` : ""}`,
      );
      const hidden: SpanRecord[] = [];
      const drawn: SpanRecord[] = [];
      for (const kid of kids) {
        if (visited.has(kid)) continue;
        if (shown.has(kid.spanId)) drawn.push(kid);
        else hidden.push(kid);
      }
      // Popped last: the summary of hidden children follows the drawn ones.
      if (hidden.length > 0) {
        stack.push({ kind: "hidden", hidden, depth: depth + 1 });
      }
      for (let i = drawn.length - 1; i >= 0; i--) {
        stack.push({
          kind: "span",
          span: drawn[i] as SpanRecord,
          depth: depth + 1,
        });
      }
    }
  };
  for (const r of roots) draw(r, 0);
  // Shown spans whose ancestors did not fit in the budget are drawn on their own.
  const detached = spans.filter((s) => shown.has(s.spanId) && !visited.has(s));
  if (detached.length > 0) {
    lines.push(
      "(spans below were cut loose from their ancestors by the span limit; their depth is not shown)",
    );
    for (const s of detached) draw(s, 0);
  }
  if (spans.length > maxSpans) {
    lines.push(
      "",
      `Output limited to about ${maxSpans} of ${spans.length} spans: errors, slow spans and the longest others are drawn; hidden ones are summarised per parent.`,
    );
  }
  const out = lines.join("\n");
  if (out.length <= MAX_OUTPUT_CHARS) return out;
  const cutAt = out.lastIndexOf("\n", MAX_OUTPUT_CHARS);
  return `${out.slice(0, cutAt > 0 ? cutAt : MAX_OUTPUT_CHARS)}\n... cut: the rendering reached ${MAX_OUTPUT_CHARS / 1000} KB; use a lower maxSpans.`;
}

function trimPct(share: number): string {
  return `${Math.round(share * 100)}%`;
}

function hiddenSummary(hidden: SpanRecord[], tree: TraceTree): string {
  const counts = new Map<string, number>();
  let total = 0;
  let size = 0;
  const seen = new Set<SpanRecord>();
  const visit = (root: SpanRecord): void => {
    const stack = [root];
    while (stack.length > 0) {
      const s = stack.pop() as SpanRecord;
      if (seen.has(s)) continue;
      seen.add(s);
      size++;
      for (const k of tree.children.get(s.spanId) ?? []) stack.push(k);
    }
  };
  for (const s of hidden) {
    const name = clean(s.name, 60);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    total += s.durationMs;
    visit(s);
  }
  const names = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 3)
    .map(([name, n]) => `${name} x${n}`)
    .join(", ");
  const more =
    size > hidden.length ? ` (${size} spans with their children)` : "";
  return `... ${plural(hidden.length, "span")} not shown${more}, ${fmtMs(total)} total: ${names}`;
}
