/**
 * The owned export pipeline: spans are encoded soon after they end, wait as bytes in a
 * `BatchSpanProcessor` and leave through OpenTelemetry's OTLP/HTTP exporter.
 */
import { gzipSync } from "node:zlib";
import {
  context,
  createNoopMeter,
  type Meter,
  type MeterProvider,
  ROOT_CONTEXT,
  TraceFlags,
} from "@opentelemetry/api";
import {
  type ExportResult,
  ExportResultCode,
  suppressTracing,
} from "@opentelemetry/core";
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { recordQueueFull } from "../export-status.js";
import {
  createExportAgents,
  type ResponseStatusTracker,
} from "./export-agent.js";
import { createExportGate, settle } from "./export-gate.js";
import { type ObservableExporter, observeExports } from "./observe-export.js";
import { type EncodedSpan, readResponse, writeBatch } from "./otlp-spans.js";
import { createQueueLosses } from "./queue-losses.js";
import {
  createSpanEncoder,
  type RedactionCounters,
  type SpanEncoderOptions,
} from "./span-encoder.js";
import type { TelemetryConfig, TelemetryDiagnostics } from "./types.js";

/**
 * The provider's processors: the export chain when export is on, the dashboard store's
 * processor when the dashboard is on. Either, both or neither.
 */
export function spanProcessors(
  pipeline: Pipeline | undefined,
  storeProcessor: SpanProcessor | undefined,
): SpanProcessor[] {
  const processors: SpanProcessor[] = [];
  if (pipeline) processors.push(pipeline.processor);
  if (storeProcessor) processors.push(storeProcessor);
  return processors;
}

export interface PipelineCounters extends RedactionCounters {
  droppedSpans: number;
  /** D-100: spans dropped at the tail-sampling buffer's bound. */
  tailDroppedSpans: number;
}

/**
 * The batch processor's self-observability metric (sdk-trace 3.1.1,
 * `export/SpanProcessorMetrics.mjs`): `dropSpans(n)` adds `n` to this counter with
 * `error.type = "queue_full"` (`BatchSpanProcessorBase.mjs:64-68`). Incubating semconv
 * names, so string literals.
 */
const PROCESSED_METRIC = "otel.sdk.processor.span.processed";
/** The same for the log batch processor (sdk-logs 3.1.1, `LogRecordProcessorMetrics.mjs`). */
export const LOG_PROCESSED_METRIC = "otel.sdk.processor.log.processed";
const ERROR_TYPE = "error.type";
const QUEUE_FULL = "queue_full";

/**
 * A `MeterProvider` whose only live instrument counts the batch processor's queue-full
 * drops. Passed as `selfObsMeterProvider`, a public (experimental) option of
 * `BatchSpanProcessor`; the drop counter itself (`_droppedSpansCount`) is private and
 * reset after each warning. Every other instrument is the API's no-op. `metricName` is
 * the processed-items counter to watch: spans by default, `LOG_PROCESSED_METRIC` for the
 * log batch processor, whose queue-full drops are reported the same way (D-82).
 */
export function createDropCountingMeterProvider(
  onDropped: (count: number) => void,
  metricName: string = PROCESSED_METRIC,
): MeterProvider {
  const noop = createNoopMeter();
  const meter: Meter = {
    createCounter(name, options) {
      if (name !== metricName) return noop.createCounter(name, options);
      return {
        add(value, attributes) {
          try {
            if (attributes?.[ERROR_TYPE] === QUEUE_FULL) onDropped(value);
          } catch {
            // Counting never throws into the batch processor.
          }
        },
      };
    },
    createGauge: (name, options) => noop.createGauge(name, options),
    createHistogram: (name, options) => noop.createHistogram(name, options),
    createUpDownCounter: (name, options) =>
      noop.createUpDownCounter(name, options),
    createObservableGauge: (name, options) =>
      noop.createObservableGauge(name, options),
    createObservableCounter: (name, options) =>
      noop.createObservableCounter(name, options),
    createObservableUpDownCounter: (name, options) =>
      noop.createObservableUpDownCounter(name, options),
    addBatchObservableCallback: (callback, observables) =>
      noop.addBatchObservableCallback(callback, observables),
    removeBatchObservableCallback: (callback, observables) =>
      noop.removeBatchObservableCallback(callback, observables),
  };
  return { getMeter: () => meter };
}

/**
 * Wraps a processor so no method can throw into the SDK (which does not guard processor
 * calls: `MultiSpanProcessor.mjs`, `Span.mjs:188-191`) and `forceFlush`/`shutdown` never
 * reject. A plain object: no SDK class is extended.
 */
export function guardProcessor(
  inner: SpanProcessor,
  diagnostics: TelemetryDiagnostics,
): SpanProcessor {
  return {
    onStart(span, parentContext) {
      try {
        inner.onStart(span, parentContext);
      } catch (error) {
        diagnostics.countFailure("otel.processor.onStart", error);
      }
    },
    onEnd(span) {
      try {
        inner.onEnd(span);
      } catch (error) {
        diagnostics.countFailure("otel.processor.onEnd", error);
      }
    },
    forceFlush() {
      return settle(() => inner.forceFlush());
    },
    shutdown() {
      return settle(() => inner.shutdown());
    },
  };
}

/**
 * The batch processor's export timeout. It must not fire before the exporter gives up
 * on its own: when it does, the processor rejects the batch, clears its `_isExporting`
 * flag and starts the next batch while the previous request is still retrying; the
 * export gate then holds that batch, and drops any further one, instead of opening
 * another connection (export-gate.ts). The exporter's retry loop stops scheduling
 * retries at `timeoutMillis` but a last attempt started near the deadline may run up to
 * another `timeoutMillis` (otlp-exporter-base 0.301.1 `retrying-transport.mjs:29-42`,
 * `http-transport-utils.mjs:76`). Doubled, because a batch can first wait in the gate for
 * the exports that were in flight when the endpoint started failing.
 */
export function batchExportTimeout(exporterTimeoutMillis: number): number {
  return Math.max(30_000, exporterTimeoutMillis * 4 + 1_000);
}

export interface Pipeline {
  processor: SpanProcessor;
  /**
   * For when the shutdown bound expires: fails pending exports (so the batch processor
   * clears its export timer) and destroys the exporter's sockets with an error it does
   * not retry. A retry backoff timer already scheduled inside the exporter stays.
   */
  abort(): void;
}

type OtlpExporterConfig = Parameters<
  typeof import("@opentelemetry/otlp-exporter-base/node-http").convertLegacyHttpOptions
>[0];

/**
 * OpenTelemetry's OTLP/HTTP exporter (settings, sending, retries) with Nestrix's own writer
 * (otlp-spans.ts, D-138): protobuf, gzipped at level 1. It imports
 * `@opentelemetry/otlp-exporter-base` on first need instead of at module load, so an app with
 * export off never pays for it. The import starts when the pipeline is built, from sync
 * code, so nothing blocks and there is no top-level `await`. Batches handed over before
 * it resolves wait here, inside the batch processor's single in-flight export, while
 * the processor's own queue keeps buffering (and counting drops) as usual; none is lost.
 * `flush` and `shutdown` wait for the load, which is local disk and bounded by the
 * caller's shutdown bound. After `abort()` nothing more is sent. A failed import fails
 * the batches (counted) and never throws.
 */
function createLazyOtlpExporter(
  config: OtlpExporterConfig,
  gzip: boolean,
  diagnostics: TelemetryDiagnostics,
): ObservableExporter<EncodedSpan[]> & { abort(): void } {
  interface Request {
    readonly body: Buffer;
    readonly spans: number;
  }
  let loaded: ObservableExporter<Request> | undefined;
  let aborted = false;
  const loading: Promise<void> = import(
    "@opentelemetry/otlp-exporter-base/node-http"
  ).then(
    ({ convertLegacyHttpOptions, createOtlpHttpExportDelegate }) => {
      loaded = createOtlpHttpExportDelegate(
        convertLegacyHttpOptions(config, "TRACES", "v1/traces", {
          "Content-Type": "application/x-protobuf",
          ...(gzip && { "Content-Encoding": "gzip" }),
        }),
        {
          serializeRequest: ({ body }: Request) => body,
          deserializeResponse: readResponse,
        },
        "otlp_http_span_exporter",
        { name: "span", countItems: ({ spans }: Request) => spans },
        undefined,
      );
    },
    (error: unknown) => {
      diagnostics.countFailure("otel.exporter.load", error);
    },
  );
  const failed = (): ExportResult => ({ code: ExportResultCode.FAILED });
  return {
    export(spans, resultCallback) {
      if (aborted) return resultCallback(failed());
      const send = (): void => {
        if (aborted || !loaded) {
          resultCallback(failed());
          return;
        }
        const batch = writeBatch(spans);
        // Not on another thread: on a batch of this size that takes several times the CPU.
        const body = gzip ? gzipSync(batch, { level: 1 }) : batch;
        loaded.export({ body, spans: spans.length }, resultCallback);
      };
      if (loaded) return send();
      void loading.then(() => {
        try {
          send();
        } catch (error) {
          diagnostics.countFailure("otel.exporter.export", error);
          resultCallback(failed());
        }
      });
    },
    async forceFlush() {
      await loading;
      await loaded?.forceFlush?.();
    },
    async shutdown() {
      await loading;
      await loaded?.shutdown();
    },
    abort() {
      aborted = true;
    },
  };
}

/** Builds the pipeline, or returns `undefined` when export is off. */
export function createPipeline(
  config: TelemetryConfig,
  counters: PipelineCounters,
  diagnostics: TelemetryDiagnostics,
): Pipeline | undefined {
  const otlp = config.export.otlp;
  if (otlp === false) return undefined;
  const tracker: ResponseStatusTracker = { lastStatus: undefined };
  const agents = createExportAgents(tracker);
  const exporter = createLazyOtlpExporter(
    {
      url: otlp.url,
      headers: { ...otlp.headers },
      timeoutMillis: otlp.timeoutMillis,
      // The writer compresses; the exporter's own type is an enum of these two words.
      compression: "none" as NonNullable<OtlpExporterConfig["compression"]>,
      httpAgentOptions: (protocol: string) => agents.factory(protocol),
    },
    otlp.compression === "gzip",
    diagnostics,
  );
  // D-82: every export's result feeds getExportStatus(), passed on unchanged.
  const observed = observeExports(exporter, { signal: "traces", tracker });
  const chain = createProcessorChain(observed, {
    scrub: config.scrub,
    scrubAttribute: config.scrubAttribute,
    redact: config.redact,
    queue: config.export.queue,
    exportTimeoutMillis: batchExportTimeout(otlp.timeoutMillis),
    counters,
    diagnostics,
  });
  return {
    processor: chain.processor,
    abort() {
      exporter.abort();
      chain.abort();
      agents.abort();
    },
  };
}

export interface ProcessorChainOptions extends SpanEncoderOptions {
  queue: TelemetryConfig["export"]["queue"];
  /** The batch processor's own export timeout. */
  exportTimeoutMillis: number;
  counters: PipelineCounters;
}

/** Spans that ended wait for this many before they are encoded, all in one go, ... */
const ENCODE_SPANS = 64;
/** ... or for this long. */
const ENCODE_MILLIS = 100;

/**
 * Everything between the provider and the network exporter: guard, encoder, batch processor and
 * gated exporter. Separate from `createPipeline` so tests can put a scripted exporter where the
 * OTLP exporter goes. `abort` fails what is pending.
 */
export function createProcessorChain(
  exporter: ObservableExporter<EncodedSpan[]>,
  options: ProcessorChainOptions,
): Pipeline {
  const { counters, diagnostics, queue } = options;
  const losses = createQueueLosses();
  const encode = createSpanEncoder(options);
  const gate = createExportGate(exporter, {
    diagnostics,
    transform: losses.mark,
    onExported: (count) => {
      counters.exportedSpans += count;
    },
    onFailed: (spans) => {
      counters.exportFailedSpans += spans.length;
      losses.carry(spans);
    },
  });
  /** The span the batch processor is taking: its drop counter runs inside `onEnd`. */
  let ending: EncodedSpan | undefined;
  // Of a span it reads the context's flags and whether the resource is complete; the rest is for
  // the exporter, which is the gate.
  const batch = new BatchSpanProcessor({
    exporter: gate as unknown as SpanExporter,
    maxQueueSize: queue.maxQueueSize,
    maxExportBatchSize: queue.maxExportBatchSize,
    scheduledDelayMillis: queue.scheduledDelayMillis,
    exportTimeoutMillis: options.exportTimeoutMillis,
    selfObsMeterProvider: createDropCountingMeterProvider((count) => {
      counters.droppedSpans += count;
      recordQueueFull("traces", count);
      if (ending) losses.lost(ending);
    }),
  });

  // Not in `onEnd` itself: spans that are encoded one after another cost less than one at a time
  // between the app's own work. Few enough that they are still young when they go.
  let ended: ReadableSpan[] = [];
  let timer: NodeJS.Timeout | undefined;
  const most = Math.min(ENCODE_SPANS, queue.maxExportBatchSize);
  const encodeEnded = (): void => {
    if (ended.length === 0) return;
    // A span that the `redact` hook starts would come back here for ever.
    context.with(suppressTracing(ROOT_CONTEXT), encodeAll);
  };
  const encodeAll = (): void => {
    const spans = ended;
    ended = [];
    try {
      for (const span of spans) {
        ending = encode(span);
        if (ending) batch.onEnd(ending as unknown as ReadableSpan);
      }
    } finally {
      ending = undefined;
    }
  };
  const processor: SpanProcessor = {
    onStart: (span, parentContext) => batch.onStart(span, parentContext),
    onEnd(span) {
      if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) === 0) return;
      if (ended.push(span) >= most) encodeEnded();
      else if (timer === undefined) {
        timer = setTimeout(
          () => {
            timer = undefined;
            encodeEnded();
          },
          Math.min(ENCODE_MILLIS, queue.scheduledDelayMillis),
        );
        timer.unref();
      }
    },
    // Tells the export gate when the processor flushes or shuts down, so those exports are not
    // limited (export-gate.ts), and makes a flush wait for the exports already on the network,
    // which the processor does not know about. Errors reach guardProcessor.
    async forceFlush() {
      encodeEnded();
      const before = gate.drained();
      await gate.duringFlush(() => batch.forceFlush());
      await before;
    },
    shutdown() {
      clearTimeout(timer);
      encodeEnded();
      gate.beginShutdown();
      return batch.shutdown();
    },
  };
  return {
    processor: guardProcessor(processor, diagnostics),
    abort: () => gate.abort(),
  };
}
