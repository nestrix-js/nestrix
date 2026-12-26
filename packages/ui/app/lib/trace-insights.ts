// Pure logic of the trace insights: slow database spans and repeated statements. No React.
import type { SpanRecord } from "@nestrix-js/protocol";

import { isErrorSpan } from "@/lib/trace-tree";

/** A database span longer than this is highlighted in the waterfall. */
export const SLOW_DB_MS = 100;
/** A statement seen this many times in a row in one trace is listed as repeated. */
export const REPEAT_MIN_COUNT = 3;
/** Calls with a longer pause between them are not one loop. */
const RUN_PAUSE_MS = 1000;

/** A database span carries `db.system.name` (current convention) or `db.system` (legacy). */
export const isDbSpan = (span: SpanRecord): boolean =>
  span.attributes["db.system.name"] !== undefined ||
  span.attributes["db.system"] !== undefined;

export const isSlowDbSpan = (span: SpanRecord): boolean =>
  isDbSpan(span) && span.durationMs > SLOW_DB_MS;

export interface RepeatedQuery {
  /** The statement, `db.query.text`. */
  text: string;
  count: number;
  totalMs: number;
  spanIds: string[];
}

/** BEGIN, COMMIT and the like: running them again and again is not a repeated query. */
export const isTransactionControl = (statement: string): boolean =>
  /^\s*(?:begin|start\s+transaction|commit|rollback|savepoint|release)\b/i.test(
    statement,
  );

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

/**
 * Statements (`db.query.text` of database spans) that run `minCount` or more times in a row, most
 * total time first (ties: higher count, then text). Transaction control is left out.
 */
export function repeatedQueries(
  spans: readonly SpanRecord[],
  minCount = REPEAT_MIN_COUNT,
): RepeatedQuery[] {
  const groups = new Map<string, SpanRecord[]>();
  for (const span of spans) {
    if (!isDbSpan(span)) continue;
    const text = span.attributes["db.query.text"];
    if (typeof text !== "string" || text === "" || isTransactionControl(text))
      continue;
    const group = groups.get(text);
    if (group === undefined) groups.set(text, [span]);
    else group.push(span);
  }
  return [...groups]
    .map(([text, all]) => {
      const calls = longestRun(all);
      return {
        text,
        count: calls.length,
        totalMs: calls.reduce((sum, c) => sum + c.durationMs, 0),
        spanIds: calls.map((c) => c.spanId),
      };
    })
    .filter((g) => g.count >= minCount)
    .sort(
      (a, b) =>
        b.totalMs - a.totalMs ||
        b.count - a.count ||
        (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
    );
}

/**
 * The failed spans with no failed span inside them: where a failure started. The failed spans
 * around them only passed it on.
 */
export function failureOrigins(
  spans: readonly SpanRecord[],
): readonly SpanRecord[] {
  const failed = spans.filter(isErrorSpan);
  const around = new Set(failed.map((s) => s.parentSpanId));
  return failed.filter((s) => !around.has(s.spanId));
}

/**
 * The failed span the failure started in, the first to end when there are several. Not simply the
 * first failed span to end: the clocks of a request and of its spans can differ by a fraction of
 * a millisecond, which would name the request itself.
 */
export function firstFailure(
  spans: readonly SpanRecord[],
): { span: SpanRecord; message: string | undefined } | undefined {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const depth = (span: SpanRecord): number => {
    const seen = new Set([span.spanId]);
    for (
      let id = span.parentSpanId;
      id !== undefined && byId.has(id) && !seen.has(id);
      id = byId.get(id)?.parentSpanId
    )
      seen.add(id);
    return seen.size;
  };
  const end = (s: SpanRecord) => s.startTimeUnixMs + s.durationMs;
  const span = [...failureOrigins(spans)].sort(
    (a, b) => end(a) - end(b) || depth(b) - depth(a),
  )[0];
  if (!span) return undefined;
  const thrown = span.events.find((e) => e.name === "exception")?.attributes?.[
    "exception.message"
  ];
  const message =
    span.status.message ?? (typeof thrown === "string" ? thrown : undefined);
  return { span, message: message || undefined };
}
