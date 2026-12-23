/**
 * Decides how many exports of one signal are on the network at a time (D-125). It stands between
 * a batch processor (spans or log records) and Nestrix's OTLP exporter.
 *
 * - **While exports succeed: up to `PARALLEL_EXPORTS`.** The SDK's batch processors send one batch
 *   and wait for its answer, so they can never send more than one batch per round trip, and lose
 *   what does not fit their queue. The gate answers the processor as soon as a batch is on its way
 *   and a place is free, so the next full batch follows at once. (The OpenTelemetry specification
 *   forbids concurrent `Export()` calls, not exporting concurrently.) The answer comes in a later
 *   turn of the event loop, so at most one batch is redacted and serialized per turn.
 * - **After a failed export: one**, until an export succeeds. During an outage the processor then
 *   holds new items in its bounded queue and drops (and counts) what does not fit, and memory is
 *   bounded by the queue plus `PARALLEL_EXPORTS` batches (architecture §4.9, "Outage bound").
 *
 * The processor is never told that an export failed (except after `abort()`): the gate reports the
 * failure itself (`onFailed`, and OpenTelemetry's global error handler, as the processor would
 * have) and answers `SUCCESS`. SDK 3.1.1's `BatchSpanProcessor` needs that: after an export it saw
 * fail, `.finally()` starts the next export and the chained `.catch()` then clears its
 * `_isExporting` flag (`BatchSpanProcessorBase.mjs:129-140`), so every later full batch starts
 * another export, up to the OTLP exporter's limit of 30. A processor does nothing else with a
 * failure: no retry, no re-queue, only a self-observability metric that Nestrix does not read.
 *
 * When no place is free, one further batch waits here. A batch beyond that is not sent, is
 * reported as failed and is answered at once; that needs the processor's own export timeout to
 * fire first (`batchExportTimeout` in pipeline.ts keeps it from doing so). Exports started by a
 * `forceFlush` (see `duringFlush`) or after shutdown began are not limited, because the final
 * flush hands over every queued batch at once, and are answered only with their result.
 *
 * Every method catches everything; an `export` callback is called exactly once.
 */
import { context } from "@opentelemetry/api";
import {
  type ExportResult,
  ExportResultCode,
  globalErrorHandler,
  suppressTracing,
} from "@opentelemetry/core";
import type { ObservableExporter } from "./observe-export.js";
import type { TelemetryDiagnostics } from "./types.js";

/** Exports on the network at once while they succeed. */
export const PARALLEL_EXPORTS = 4;

export interface ExportGateOptions<T> {
  diagnostics: TelemetryDiagnostics;
  /** Runs on each batch just before it is sent. An empty result is not sent. */
  transform?: ((items: T[]) => T[]) | undefined;
  onExported?: (count: number) => void;
  onFailed?: (count: number) => void;
}

export interface ExportGate<T> extends ObservableExporter<T[]> {
  forceFlush(): Promise<void>;
  /**
   * Fails every export still in flight or waiting, and every later one, at once.
   * Called when the shutdown bound expires: the batch processor clears its export timer
   * only when the exporter calls back, and that timer would keep the process alive.
   */
  abort(): void;
  /**
   * Runs `fn` (the batch processor's `forceFlush`) with the limit lifted for the exports
   * it starts synchronously: `BatchSpanProcessor._flushAll` hands every queued batch to
   * `export` before it returns (sdk-trace 3.1.1, `BatchSpanProcessorBase.mjs:82-126`).
   * A waiting batch starts at once too. Throws what `fn` throws.
   */
  duringFlush<R>(fn: () => R): R;
  /** Resolves when every export handed over before the call has its result. Never rejects. */
  drained(): Promise<void>;
  /**
   * The batch processor is shutting down: from now on no export is limited. It accepts
   * no new items, and its final flush starts a few microtasks later, so it cannot be
   * marked synchronously as `duringFlush` does. A waiting batch starts at once. Never
   * throws.
   */
  beginShutdown(): void;
}

/** One `export` call. */
interface Job<T> {
  readonly items: T[];
  /** Items to count when it ends: fewer once `transform` left some out. */
  count: number;
  /** Handed to the inner exporter. */
  started: boolean;
  /** Part of a flush: answered with its result only. */
  readonly flush: boolean;
  /** Answers the batch processor; only the first call does anything. */
  readonly answer: (result: ExportResult) => void;
  answered: boolean;
  readonly settled: PromiseWithResolvers<void>;
}

/** The longest delay a timer takes. */
const MAX_TIMER_MILLIS = 2 ** 31 - 1;

const SUCCESS: ExportResult = { code: ExportResultCode.SUCCESS };

/** Duck-typed: no SDK class is extended or checked with `instanceof`. */
export function createExportGate<T>(
  inner: ObservableExporter<T[]>,
  options: ExportGateOptions<T>,
): ExportGate<T> {
  const { diagnostics, transform } = options;
  /** Exports without a result yet, in flight or waiting. */
  const pending = new Set<Job<T>>();
  /** Inner exports started and not yet answered by the inner exporter. */
  let inFlight = 0;
  /** At most one batch waiting for a place. */
  let waiting: Job<T> | undefined;
  /** The last result was a success (or there is none yet). */
  let healthy = true;
  let answerScheduled = false;
  /**
   * Keeps the process alive while an export has no result: the exporter's sockets are unref'ed,
   * and the batch processor's own timer, which does this in the SDK, ends when it is answered.
   */
  let hold: NodeJS.Timeout | undefined;
  let flushDepth = 0;
  let shuttingDown = false;
  let aborted = false;

  const placeFree = (): boolean =>
    inFlight === 0 || (healthy && inFlight < PARALLEL_EXPORTS);

  /** The job's result is known: reports it, once, and answers the processor. */
  const settleJob = (
    job: Job<T>,
    outcome: "exported" | "failed" | "empty",
    answer: ExportResult = SUCCESS,
  ): void => {
    if (pending.delete(job)) {
      try {
        if (outcome === "exported") options.onExported?.(job.count);
        else if (outcome === "failed") options.onFailed?.(job.count);
      } catch {
        // Counting never stops the callback.
      }
      job.settled.resolve();
      if (pending.size === 0) {
        clearInterval(hold);
        hold = undefined;
      }
    }
    job.answer(answer);
  };

  /** Starts the waiting batch when a place is free, or at once when `force`. */
  const release = (force: boolean): void => {
    if (waiting === undefined || !(force || placeFree())) return;
    const job = waiting;
    waiting = undefined;
    if (!pending.has(job)) return;
    // The processor suppresses tracing around `export`; a flush or a late answer runs elsewhere,
    // and Nestrix must not trace its own request.
    context.with(suppressTracing(context.active()), () => start(job));
  };

  /** Lets the processor hand over its next batch while this one is still on the network. */
  const answerEarly = (): void => {
    if (answerScheduled || !healthy || inFlight >= PARALLEL_EXPORTS) return;
    answerScheduled = true;
    setImmediate(() => {
      answerScheduled = false;
      if (waiting !== undefined || !placeFree()) return;
      for (const job of pending) {
        if (job.started && !job.flush && !job.answered) job.answer(SUCCESS);
      }
    });
  };

  /** Hands a batch to the inner exporter. Never throws. */
  const start = (job: Job<T>): void => {
    if (aborted) {
      settleJob(job, "failed", abortResult());
      return;
    }
    job.started = true;
    inFlight++;
    let done = false;
    /** The inner exporter answered or threw: one place free, exactly once. */
    const finish = (
      outcome: "exported" | "failed" | "empty",
      error?: unknown,
    ): void => {
      if (done) return;
      done = true;
      inFlight--;
      if (outcome !== "empty") healthy = outcome === "exported";
      // After abort() the batch was already failed and reported.
      if (error !== undefined && pending.has(job)) {
        try {
          globalErrorHandler(error as Error);
        } catch {
          // A host's error handler never stops the callback.
        }
      }
      settleJob(job, outcome);
      release(false);
      answerEarly();
    };
    try {
      const out = transform ? transform(job.items) : job.items;
      job.count = out.length;
      if (out.length === 0) {
        finish("empty");
        return;
      }
      inner.export(out, (result) => {
        if (result.code === ExportResultCode.SUCCESS) finish("exported");
        else
          finish("failed", result.error ?? new Error("Nestrix: export failed"));
      });
    } catch (error) {
      diagnostics.countFailure("otel.exporter.export", error);
      // A throw after the inner exporter already answered changes nothing.
      finish("failed");
    }
  };

  const drained = async (): Promise<void> => {
    await Promise.all(Array.from(pending, (job) => job.settled.promise));
  };

  return {
    abort() {
      try {
        aborted = true;
        waiting = undefined;
        for (const job of [...pending]) settleJob(job, "failed", abortResult());
      } catch (error) {
        diagnostics.countFailure("otel.exporter.abort", error);
      }
    },
    duringFlush(fn) {
      flushDepth++;
      try {
        release(true);
        return fn();
      } finally {
        flushDepth--;
      }
    },
    beginShutdown() {
      shuttingDown = true;
      release(true);
    },
    drained,
    export(items, resultCallback) {
      const flush = flushDepth > 0 || shuttingDown;
      const job: Job<T> = {
        items,
        count: items.length,
        started: false,
        flush,
        answered: false,
        settled: Promise.withResolvers<void>(),
        answer(result) {
          if (job.answered) return;
          job.answered = true;
          try {
            resultCallback(result);
          } catch (error) {
            diagnostics.countFailure("otel.exporter.callback", error);
          }
        },
      };
      pending.add(job);
      hold ??= setInterval(() => {}, MAX_TIMER_MILLIS);
      try {
        if (aborted || flush || placeFree()) {
          start(job);
          answerEarly();
          return;
        }
        if (waiting === undefined) {
          waiting = job;
          return;
        }
        diagnostics.logOnce(
          "otel.export-busy",
          "Exports to the OTLP endpoint were still in flight after the batch processor's export timeout, so a further batch was dropped instead of opening another connection. It is counted as a failed export.",
        );
        settleJob(job, "failed");
      } catch (error) {
        diagnostics.countFailure("otel.exporter.export", error);
        settleJob(job, "failed");
      }
    },
    shutdown() {
      return settle(async () => {
        await drained();
        await inner.shutdown();
      });
    },
    forceFlush() {
      return settle(async () => {
        await drained();
        await inner.forceFlush?.();
      });
    },
  };
}

function abortResult(): ExportResult {
  return {
    code: ExportResultCode.FAILED,
    error: new Error("Nestrix telemetry shut down before this export finished"),
  };
}

/** Runs `fn` and resolves whatever happens: return, throw or rejection. */
export function settle(fn: () => unknown): Promise<void> {
  try {
    return Promise.resolve(fn()).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
}
