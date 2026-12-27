// Marking the traces that lose spans to a full export queue (queue-losses.ts, D-126), through the
// real BatchSpanProcessor with a scripted exporter. Registers no OpenTelemetry global.
import { ExportResultCode } from "@opentelemetry/core";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import type { ObservableExporter } from "../src/otel/observe-export.js";
import { type EncodedSpan, writeBatch } from "../src/otel/otlp-spans.js";
import { createProcessorChain } from "../src/otel/pipeline.js";
import {
  createQueueLosses,
  MAX_LOSSY_TRACES,
} from "../src/otel/queue-losses.js";
import {
  encodeAll,
  type ReceivedSpan,
  readSpans,
  recordingDiagnostics,
  redactionCounters,
} from "./otel-helpers.js";
import { fakeSpan } from "./store-helpers.js";

const TOTAL = "nestrix.trace.spans_dropped";
const QUEUE_FULL = "nestrix.trace.spans_dropped.queue_full";

const span = (trace: string, name: string, attributes = {}): ReadableSpan =>
  fakeSpan({ trace: Number.parseInt(trace, 16), name, attributes });

function chain(redact?: (s: { attributes: object }) => void) {
  const exported: ReceivedSpan[] = [];
  /** Exports left to fail. */
  const outage = { failures: 0 };
  const exporter: ObservableExporter<EncodedSpan[]> = {
    export(spans, done) {
      if (outage.failures > 0) {
        outage.failures--;
        done({ code: ExportResultCode.FAILED });
        return;
      }
      exported.push(...readSpans(writeBatch(spans)));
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
      ...redactionCounters(),
    },
    diagnostics: recordingDiagnostics(),
  });
  return { exported, outage, processor };
}

const marks = (spans: ReceivedSpan[]) =>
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
  const encoded = (...args: Parameters<typeof span>) =>
    encodeAll([span(...args)]).encoded[0] as EncodedSpan;
  const read = (spans: EncodedSpan[]) => readSpans(writeBatch(spans));

  it("keeps the counts a lost root carried itself", () => {
    const losses = createQueueLosses();
    const limited = { [TOTAL]: 5, "nestrix.trace.spans_dropped.db": 5 };
    losses.lost(encoded("a", "root", limited));
    const [marked] = read(losses.mark([encoded("a", "s", { kept: 1 })]));
    expect(marked?.attributes).toEqual({
      kept: 1,
      [TOTAL]: 6,
      "nestrix.trace.spans_dropped.db": 5,
      [QUEUE_FULL]: 1,
    });
  });

  it("adds to the counts maxSpansPerTrace left on the span", () => {
    const losses = createQueueLosses();
    losses.lost(encoded("a", "lost"));
    const root = encoded("a", "root", { [TOTAL]: 5 });
    const [marked] = read(losses.mark([root]));
    expect(marked?.attributes).toEqual({ [TOTAL]: 6, [QUEUE_FULL]: 1 });
    // The root itself is as it was, for a batch that is built again.
    expect(read([root])[0]?.attributes).toEqual({ [TOTAL]: 5 });
  });

  it("returns the batch itself when nothing was lost, and remembers a bounded number of traces", () => {
    const losses = createQueueLosses();
    const batch = [encoded("0", "s")];
    expect(losses.mark(batch)).toBe(batch);
    for (let i = 0; i <= MAX_LOSSY_TRACES; i++)
      losses.lost(encoded(i.toString(16), "lost"));
    expect(marks(read(losses.mark(batch)))).toEqual([]);
    expect(marks(read(losses.mark([encoded("1", "s")])))).toEqual([
      ["s", 1, 1],
    ]);
  });
});
