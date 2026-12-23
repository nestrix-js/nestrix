/** What a stored span's own time is counted from: its facts and its children. */
import type { SpanRecord } from "../store/protocol-types.js";
import type { SpanFacts } from "./compute.js";

const str = (a: SpanRecord["attributes"], key: string): string | undefined => {
  const v = a[key];
  return typeof v === "string" && v !== "" ? v : undefined;
};

/** The facts `timeKeyOf` decides on, from a stored span. */
export function factsOf(span: SpanRecord): SpanFacts {
  const a = span.attributes;
  return {
    kind: span.kind,
    dbSystem: (str(a, "db.system.name") ?? str(a, "db.system"))?.toLowerCase(),
    messaging: str(a, "messaging.system") !== undefined,
    http:
      str(a, "http.request.method") !== undefined ||
      str(a, "http.method") !== undefined ||
      str(a, "url.full") !== undefined,
    nest:
      str(a, "nestrix.class") !== undefined ||
      str(a, "nestrix.component") !== undefined,
  };
}

/** Each span with its own time: its duration minus its direct children's, never below 0. */
export function ownTimes(
  spans: readonly SpanRecord[],
): { span: SpanRecord; ownMs: number }[] {
  const childMs = new Map<string, number>();
  for (const s of spans) {
    if (s.parentSpanId === undefined) continue;
    childMs.set(
      s.parentSpanId,
      (childMs.get(s.parentSpanId) ?? 0) + s.durationMs,
    );
  }
  return spans.map((span) => ({
    span,
    ownMs: Math.max(0, span.durationMs - (childMs.get(span.spanId) ?? 0)),
  }));
}
