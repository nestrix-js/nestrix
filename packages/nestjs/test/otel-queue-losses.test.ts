// Marking the traces that lose spans to a full export queue (queue-losses.ts, D-126), through the
// real BatchSpanProcessor with a scripted exporter. Registers no OpenTelemetry global.
import { ExportResultCode } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import { createProcessorChain } from "../src/otel/pipeline.js";
import {
  createQueueLosses,
  MAX_LOSSY_TRACES,
} from "../src/otel/queue-losses.js";
import { recordingDiagnostics } from "./otel-helpers.js";

const TOTAL = "nestrix.trace.spans_dropped";
const QUEUE_FULL = "nestrix.trace.spans_dropped.queue_full";

function span(traceId: string, name: string, attributes = {}): ReadableSpan {
  return {
    name,
    kind: 0,
    spanContext: () => ({ traceId, spanId: "b".repeat(16), traceFlags: 1 }),
    attributes,
    status: { code: 0 },
    events: [],
    links: [],
    resource: { attributes: {} },
  } as unknown as ReadableSpan;
}

function chain(redact?: (s: { attributes: object }) => void) {
  const exported: ReadableSpan[] = [];
  /** Exports left to fail. */
  const outage = { failures: 0 };
  const exporter: SpanExporter = {
    export(spans, done) {
      if (outage.failures > 0) {
        outage.failures--;
        done({ code: ExportResultCode.FAILED });
        return;
      }
      exported.push(...spans);
      done({ code: ExportResultCode.SUCCESS });
    },
    shutdown: () => Promise.resolve(),
  };
  const { processor } = createProcessorChain(exporter, {
    scrub: undefined,
    redact,
    queue: {
      maxQueueSize: 4,
      maxExportBatchSize: 4,
      scheduledDelayMillis: 60_000,
    },
    exportTimeoutMillis: 1000,
    counters: {
      droppedSpans: 0,
      tailDroppedSpans: 0,
      exportedSpans: 0,
      exportFailedSpans: 0,
      redactDroppedSpans: 0,
      redactFailedSpans: 0,
    },
    diagnostics: recordingDiagnostics(),
  });
  return { exported, outage, processor };
}

const marks = (spans: ReadableSpan[]) =>
  spans
    .filter((s) => TOTAL in s.attributes)
    .map((s) => [s.name, s.attributes[TOTAL], s.attributes[QUEUE_FULL]]);

describe("traces that lose spans to a full queue", () => {
  it("are marked on a span still in the queue, though the root is lost; others are not", async () => {
    const { exported, processor } = chain();
    // The first full batch leaves the queue at once; the processor is busy until its answer.
    for (let i = 0; i < 4; i++) processor.onEnd(span("0", `first-${i}`));
    const queued = span("a", "a-1");
    processor.onEnd(queued);
    processor.onEnd(span("a", "a-2"));
    processor.onEnd(span("b", "b-1"));
    processor.onEnd(span("b", "b-root"));
    processor.onEnd(span("a", "a-3"));
    processor.onEnd(span("a", "a-root"));
    await processor.forceFlush();
    expect(exported.map((s) => s.name)).not.toContain("a-root");
    expect(marks(exported)).toEqual([["a-1", 2, 2]]);
    expect(queued.attributes).toEqual({}); // the dashboard's store has the same object
    // Counted once: the trace's later spans carry only what was lost since.
    processor.onEnd(span("a", "a-4"));
    await processor.forceFlush();
    expect(marks(exported)).toHaveLength(1);
    await processor.shutdown();
  });

  it("keep the mark when the export that carried it fails", async () => {
    const { exported, outage, processor } = chain();
    for (let i = 0; i < 10; i++) processor.onEnd(span("a", `a-${i}`));
    outage.failures = 1; // the four queued spans, the first of them marked
    await processor.forceFlush();
    expect(marks(exported)).toEqual([]);
    processor.onEnd(span("a", "later"));
    await processor.forceFlush();
    expect(marks(exported)).toEqual([["later", 2, 2]]);
    await processor.shutdown();
  });

  it("keep the mark when the redact hook clears the attributes", async () => {
    const { exported, processor } = chain((s) => {
      s.attributes = {};
    });
    for (let i = 0; i < 9; i++) processor.onEnd(span("a", `${i}`));
    await processor.forceFlush();
    expect(marks(exported)).toEqual([["4", 1, 1]]);
    await processor.shutdown();
  });
});

describe("createQueueLosses", () => {
  it("keeps the counts a lost root carried itself", () => {
    const losses = createQueueLosses();
    const limited = { [TOTAL]: 5, "nestrix.trace.spans_dropped.db": 5 };
    losses.lost(span("a", "root", limited));
    const [marked] = losses.mark([span("a", "s")]);
    expect(marked?.attributes).toEqual({
      [TOTAL]: 6,
      "nestrix.trace.spans_dropped.db": 5,
      [QUEUE_FULL]: 1,
    });
  });

  it("adds to the counts maxSpansPerTrace left on the span", () => {
    const losses = createQueueLosses();
    losses.lost(span("a", "lost"));
    const [marked] = losses.mark([span("a", "root", { [TOTAL]: 5 })]);
    expect(marked?.attributes).toEqual({ [TOTAL]: 6, [QUEUE_FULL]: 1 });
  });

  it("returns the batch itself when nothing was lost, and remembers a bounded number of traces", () => {
    const losses = createQueueLosses();
    const batch = [span("0", "s")];
    expect(losses.mark(batch)).toBe(batch);
    for (let i = 0; i <= MAX_LOSSY_TRACES; i++)
      losses.lost(span(String(i), "lost"));
    expect(marks(losses.mark(batch))).toEqual([]);
    expect(marks(losses.mark([span("1", "s")]))).toEqual([["s", 1, 1]]);
  });
});
