/**
 * Marks the traces that lose spans to a full export queue (D-126). The mark cannot go on the root,
 * which ends last and is often lost too; it goes on the next span of the trace that is exported.
 * The queue is first in, first out, so when a span is dropped, earlier ones of its trace are
 * usually still in it.
 */
import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  ATTR_SPANS_DROPPED,
  ATTR_SPANS_DROPPED_PREFIX,
} from "../trace-limit.js";

/** Beside the span kinds of D-78, so a server that does not know it still counts the total. */
const ATTR_QUEUE_FULL = `${ATTR_SPANS_DROPPED_PREFIX}queue_full`;

/** Traces remembered at most; the oldest is forgotten past this. */
export const MAX_LOSSY_TRACES = 10_000;

/** Counts by attribute: the total, `queue_full`, and what a lost span itself carried. */
type Counts = Record<string, number>;

export interface QueueLosses {
  /** The queue dropped `span`. */
  lost(span: ReadableSpan): void;
  /** These spans were not delivered: the counts they carried go on a later span of their trace. */
  carry(spans: readonly ReadableSpan[]): void;
  /** The batch, with the counts on the first span of each trace that lost some since its last mark. */
  mark(spans: ReadableSpan[]): ReadableSpan[];
}

export function createQueueLosses(): QueueLosses {
  const losses = new Map<string, Counts>();
  /** Everything behind it is deleted, so it always stands at the oldest trace. */
  let oldest = losses.keys();

  const countsOf = (traceId: string): Counts => {
    let counts = losses.get(traceId);
    if (counts === undefined) {
      if (losses.size >= MAX_LOSSY_TRACES) {
        losses.delete(oldest.next().value as string);
      }
      counts = {};
      losses.set(traceId, counts);
    }
    return counts;
  };

  const carry = (span: ReadableSpan): void => {
    // Every span that carries counts carries the total.
    if (span.attributes[ATTR_SPANS_DROPPED] === undefined) return;
    addCounts(countsOf(span.spanContext().traceId), span.attributes);
  };

  return {
    lost(span) {
      const counts = countsOf(span.spanContext().traceId);
      addCounts(counts, { [ATTR_SPANS_DROPPED]: 1, [ATTR_QUEUE_FULL]: 1 });
      carry(span);
    },
    carry(spans) {
      for (const span of spans) carry(span);
    },
    mark(spans) {
      if (losses.size === 0) return spans;
      // An iterator that rests keeps every table the map has outgrown since in memory.
      oldest = losses.keys();
      return spans.map((span) => {
        const { traceId } = span.spanContext();
        const counts = losses.get(traceId);
        if (counts === undefined) return span;
        losses.delete(traceId);
        // The root may carry the counts of `maxSpansPerTrace` already.
        addCounts(counts, span.attributes);
        return {
          ...copySpan(span),
          attributes: { ...span.attributes, ...counts },
        };
      });
    },
  };
}

function addCounts(counts: Counts, attributes: Attributes): void {
  for (const key of Object.keys(attributes)) {
    const value = attributes[key];
    if (key.startsWith(ATTR_SPANS_DROPPED) && typeof value === "number") {
      counts[key] = (counts[key] ?? 0) + value;
    }
  }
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
