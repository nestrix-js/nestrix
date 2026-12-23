// Pure logic of the trace insights: slow database spans and repeated statements. No React.
import type { SpanRecord } from "@nestrix-js/protocol";

import { isErrorSpan } from "@/lib/trace-tree";

/** A database span longer than this is highlighted in the waterfall. */
export const SLOW_DB_MS = 100;
/** A statement seen this many times in one trace is listed as repeated. */
export const REPEAT_MIN_COUNT = 3;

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
 * Statements (`db.query.text` of database spans) that occur `minCount` or more times, most
 * total time first (ties: higher count, then text). Transaction control is left out.
 */
export function repeatedQueries(
  spans: readonly SpanRecord[],
  minCount = REPEAT_MIN_COUNT,
): RepeatedQuery[] {
  const groups = new Map<string, RepeatedQuery>();
  for (const span of spans) {
    if (!isDbSpan(span)) continue;
    const text = span.attributes["db.query.text"];
    if (typeof text !== "string" || text === "" || isTransactionControl(text))
      continue;
    const group = groups.get(text) ?? {
      text,
      count: 0,
      totalMs: 0,
      spanIds: [],
    };
    group.count += 1;
    group.totalMs += span.durationMs;
    group.spanIds.push(span.spanId);
    groups.set(text, group);
  }
  return [...groups.values()]
    .filter((g) => g.count >= minCount)
    .sort(
      (a, b) =>
        b.totalMs - a.totalMs ||
        b.count - a.count ||
        (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
    );
}

/**
 * The failed span that ended first: where the failure started, since the spans around it end
 * after it. A tie goes to the deeper span.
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
  const span = spans
    .filter(isErrorSpan)
    .sort((a, b) => end(a) - end(b) || depth(b) - depth(a))[0];
  if (!span) return undefined;
  const thrown = span.events.find((e) => e.name === "exception")?.attributes?.[
    "exception.message"
  ];
  const message =
    span.status.message ?? (typeof thrown === "string" ? thrown : undefined);
  return { span, message: message || undefined };
}
