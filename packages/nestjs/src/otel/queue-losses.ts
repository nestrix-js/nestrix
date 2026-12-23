/**
 * Marks the traces that lose spans to a full export queue (D-126). The mark cannot go on the root,
 * which ends last and is often lost too; it goes on the next span of the trace that is exported.
 * The queue is first in, first out, so when a span is dropped, earlier ones of its trace are
 * usually still in it.
 */
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  ATTR_SPANS_DROPPED,
  ATTR_SPANS_DROPPED_PREFIX,
} from "../trace-limit.js";

/** Beside the span kinds of D-78, so a server that does not know it still counts the total. */
const ATTR_QUEUE_FULL = `${ATTR_SPANS_DROPPED_PREFIX}queue_full`;

/** Traces remembered at most; the oldest is forgotten past this. */
export const MAX_LOSSY_TRACES = 10_000;

export interface QueueLosses {
  /** A span of `traceId` was dropped. */
  lost(traceId: string): void;
  /** The batch, with the counts on the first span of each trace that lost some since its last mark. */
  mark(spans: ReadableSpan[]): ReadableSpan[];
}

export function createQueueLosses(): QueueLosses {
  const losses = new Map<string, number>();
  return {
    lost(traceId) {
      const count = losses.get(traceId);
      if (count === undefined && losses.size >= MAX_LOSSY_TRACES) {
        losses.delete(losses.keys().next().value as string);
      }
      losses.set(traceId, (count ?? 0) + 1);
    },
    mark(spans) {
      if (losses.size === 0) return spans;
      return spans.map((span) => {
        const { traceId } = span.spanContext();
        const count = losses.get(traceId);
        if (count === undefined) return span;
        losses.delete(traceId);
        // The root may carry the counts of `maxSpansPerTrace` already.
        const before = span.attributes[ATTR_SPANS_DROPPED];
        return {
          ...copySpan(span),
          attributes: {
            ...span.attributes,
            [ATTR_SPANS_DROPPED]:
              (typeof before === "number" ? before : 0) + count,
            [ATTR_QUEUE_FULL]: count,
          },
        };
      });
    },
  };
}

/** A plain object with the span's fields: the SDK's own is shared with the other processors. */
export function copySpan(span: ReadableSpan): ReadableSpan {
  const spanContext = span.spanContext();
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => spanContext,
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes: span.attributes,
    links: span.links,
    events: span.events,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}
