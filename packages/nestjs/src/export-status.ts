/**
 * Export status (issues #21 and #39, D-82): what Nestrix's own OTLP pipeline knows about its
 * exports, per signal, for the host to read (`getExportStatus()`), to log at most once per change
 * of state, and to report as two observable counters (metrics/binding.ts).
 *
 * Read-only and process-wide, like the owned pipeline itself. Only Nestrix's own exporters feed it:
 * with a host-owned SDK (D-69), or with Nestrix disabled, every signal stays `inactive`.
 *
 * Fed from the exporters' result callbacks (otel/observe-export.ts), which run on the batch
 * processors' and the metric reader's timers, never in a request path. Nothing here throws.
 *
 * `export.onFailure` (D-110) is called from the same place, once per failed export: exactly when
 * a signal's `failures` total goes up.
 */
import { Logger } from "@nestjs/common";

/** The OTLP signals Nestrix can export. */
export type NestrixExportSignal = "traces" | "logs" | "metrics";

/**
 * Why an export failed:
 * - `unreachable`: no connection (refused, reset, DNS, no route).
 * - `unauthorized`: HTTP 401 or 403 (a missing, wrong or revoked ingest key).
 * - `rate_limited`: HTTP 429.
 * - `server_error`: HTTP 5xx other than 501.
 * - `timeout`: no answer within `export.otlp.timeoutMillis` (or HTTP 408).
 * - `not_supported`: HTTP 404, 405 or 501: the endpoint does not accept this signal.
 * - `other`: anything else (another 4xx, a malformed response).
 */
export type NestrixExportFailureReason =
  | "unreachable"
  | "unauthorized"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "not_supported"
  | "other";

/**
 * - `inactive`: Nestrix does not export this signal (export off, the host's SDK owns it, Nestrix
 *   disabled, or the app closed).
 * - `pending`: exporting, no export has finished yet.
 * - `ok`: the last export succeeded.
 * - `failing`: the last export failed.
 * - `stopped`: the endpoint does not accept this signal (`not_supported`), so Nestrix stopped
 *   exporting it until the process restarts. Only metrics stop.
 */
export type NestrixExportState =
  | "inactive"
  | "pending"
  | "ok"
  | "failing"
  | "stopped";

const SIGNALS: readonly NestrixExportSignal[] = ["traces", "logs", "metrics"];

export interface NestrixExportFailure {
  readonly reason: NestrixExportFailureReason;
  /** The HTTP status of the last answer, when there was one. */
  readonly httpStatus: number | null;
}

/** What `export.onFailure` receives: one failed export of one signal. Frozen. */
export interface NestrixExportFailureEvent extends NestrixExportFailure {
  readonly signal: NestrixExportSignal;
  /**
   * The exporter's own error, when it gave one. It can carry the endpoint's response text: log
   * it with care.
   */
  readonly error?: unknown;
}

/**
 * `export.onFailure`: called once per failed export of Nestrix's own OTLP pipeline, after the
 * exporter's retries. Synchronous: a returned promise is not awaited. Never called for exports a
 * host-owned SDK makes.
 */
export type NestrixExportFailureCallback = (
  failure: NestrixExportFailureEvent,
) => void;

/** Where a throwing `export.onFailure` is counted (Diagnostics' shape). */
export interface ExportFailureListener {
  readonly onFailure: NestrixExportFailureCallback | undefined;
  readonly diagnostics: {
    logOnce(key: string, message: string): void;
    countFailure(where: string, error: unknown): void;
  };
}

export interface NestrixSignalExportStatus {
  readonly state: NestrixExportState;
  /** When the last export succeeded, in milliseconds since the epoch. */
  readonly lastSuccessAt: number | null;
  /** When the last export failed, in milliseconds since the epoch. */
  readonly lastFailureAt: number | null;
  readonly lastFailure: NestrixExportFailure | null;
  /** Failed exports since the last success. */
  readonly consecutiveFailures: number;
  /** Failed exports since this signal's export started, by reason. */
  readonly failures: Readonly<Record<NestrixExportFailureReason, number>>;
  /**
   * Spans (traces) or log records (logs) dropped before export because the bounded queue was full.
   * Always 0 for metrics, which are aggregated, not queued.
   */
  readonly dropped: number;
  /**
   * `true` while the bounded queue is losing spans or log records: it was full within the last
   * minute. `state` can be `ok` then, because the exports themselves succeed.
   */
  readonly dropping: boolean;
}

export interface NestrixExportStatus {
  /**
   * `true` when a signal Nestrix exports is `failing` or `stopped`, or is `dropping`. Telemetry
   * only: never a reason to restart.
   */
  readonly degraded: boolean;
  readonly traces: NestrixSignalExportStatus;
  readonly logs: NestrixSignalExportStatus;
  readonly metrics: NestrixSignalExportStatus;
}

interface SignalState {
  state: NestrixExportState;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailure: NestrixExportFailure | null;
  consecutiveFailures: number;
  failures: Record<NestrixExportFailureReason, number>;
  dropped: number;
  /** Reasons already logged in the current failing episode (one line per reason at most). */
  logged: Set<NestrixExportFailureReason>;
  /** `dropped` when the current failing episode began. */
  droppedAtEpisodeStart: number;
  /** When the queue last dropped something, in milliseconds since the epoch; 0 for not lately. */
  lastQueueDropAt: number;
  /** Items the full queue dropped in the current dropping episode; 0 outside one (D-123). */
  queueDrops: number;
  /** Whether the current dropping episode has had its warning. */
  queueWarned: boolean;
  /** Items dropped in episodes that ended and still need their stop line. */
  stoppedDrops: number;
  /** `export.onFailure` of the app whose exporter this is (D-110). */
  listener: ExportFailureListener | undefined;
}

function zeroFailures(): Record<NestrixExportFailureReason, number> {
  return {
    unreachable: 0,
    unauthorized: 0,
    rate_limited: 0,
    server_error: 0,
    timeout: 0,
    not_supported: 0,
    other: 0,
  };
}

function freshState(state: NestrixExportState): SignalState {
  return {
    state,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailure: null,
    consecutiveFailures: 0,
    failures: zeroFailures(),
    dropped: 0,
    logged: new Set(),
    droppedAtEpisodeStart: 0,
    lastQueueDropAt: 0,
    queueDrops: 0,
    queueWarned: false,
    stoppedDrops: 0,
    listener: undefined,
  };
}

const states: Record<NestrixExportSignal, SignalState> = {
  traces: freshState("inactive"),
  logs: freshState("inactive"),
  metrics: freshState("inactive"),
};

/** A dropping episode ends once the queue has dropped nothing for this long. */
const DROPPING_WINDOW_MILLIS = 60_000;

function isDropping(s: SignalState): boolean {
  return (
    s.state !== "inactive" &&
    Date.now() - s.lastQueueDropAt < DROPPING_WINDOW_MILLIS
  );
}

function endDropping(s: SignalState): void {
  s.lastQueueDropAt = 0;
  s.queueDrops = 0;
  s.queueWarned = false;
}

const LOG_CONTEXT = "Nestrix";
let logger: Logger | undefined;

/** Internal test seam: where the state-change lines go. */
export const exportStatusLog: {
  warn(message: string): void;
  log(message: string): void;
} = {
  warn(message) {
    logger ??= new Logger(LOG_CONTEXT);
    logger.warn(message);
  },
  log(message) {
    logger ??= new Logger(LOG_CONTEXT);
    logger.log(message);
  },
};

function safeLog(level: "warn" | "log", message: string): void {
  try {
    exportStatusLog[level](message);
  } catch {
    // A logger that throws changes nothing here.
  }
}

const NOUN: Record<NestrixExportSignal, string> = {
  traces: "spans",
  logs: "log records",
  metrics: "metrics",
};

const DESCRIBE: Record<NestrixExportFailureReason, string> = {
  unreachable: "the endpoint is unreachable",
  unauthorized: "the endpoint refused the credentials",
  rate_limited: "the endpoint is rate limiting",
  server_error: "the endpoint answered with a server error",
  timeout: "the export timed out",
  not_supported: "the endpoint does not accept this signal",
  other: "the export failed",
};

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Calls `export.onFailure` with a frozen event. A throw is counted (`export.onFailure`, logged
 * once); a returned promise is not awaited, and its rejection is counted the same way, so it
 * never becomes an unhandled rejection. Never throws.
 */
function notifyFailure(
  s: SignalState,
  signal: NestrixExportSignal,
  failure: NestrixExportFailure,
  error: unknown,
): void {
  const listener = s.listener;
  const callback = listener?.onFailure;
  if (listener === undefined || callback === undefined) return;
  const { diagnostics } = listener;
  try {
    const event: NestrixExportFailureEvent = Object.freeze(
      error === undefined
        ? { signal, reason: failure.reason, httpStatus: failure.httpStatus }
        : {
            signal,
            reason: failure.reason,
            httpStatus: failure.httpStatus,
            error,
          },
    );
    const returned: unknown = callback(event);
    if (isThenable(returned)) {
      diagnostics.logOnce(
        "export.onFailure-async",
        "export.onFailure returned a promise. Nestrix calls it synchronously and does not wait for it; a rejection is counted, not thrown.",
      );
      Promise.resolve(returned).then(undefined, (reason: unknown) =>
        diagnostics.countFailure("export.onFailure", reason),
      );
    }
  } catch (thrown) {
    diagnostics.countFailure("export.onFailure", thrown);
  }
}

function describe(failure: NestrixExportFailure): string {
  const status =
    failure.httpStatus === null ? "" : `, HTTP ${failure.httpStatus}`;
  return `${failure.reason}${status}: ${DESCRIBE[failure.reason]}`;
}

const INACTIVE_SIGNAL: NestrixSignalExportStatus = Object.freeze({
  state: "inactive",
  lastSuccessAt: null,
  lastFailureAt: null,
  lastFailure: null,
  consecutiveFailures: 0,
  failures: Object.freeze(zeroFailures()),
  dropped: 0,
  dropping: false,
});

const INACTIVE_STATUS: NestrixExportStatus = Object.freeze({
  degraded: false,
  traces: INACTIVE_SIGNAL,
  logs: INACTIVE_SIGNAL,
  metrics: INACTIVE_SIGNAL,
});

/**
 * Where Nestrix's own OTLP export stands, per signal: a snapshot of plain frozen objects. Every
 * signal is `inactive` when Nestrix is disabled, exports nothing, or the host's OpenTelemetry SDK
 * owns the signal (Nestrix never reads a host's exporters). Cheap (no I/O, a few small objects);
 * never throws.
 */
export function getExportStatus(): NestrixExportStatus {
  const read = (signal: NestrixExportSignal): NestrixSignalExportStatus => {
    const s = states[signal];
    return Object.freeze({
      state: s.state,
      lastSuccessAt: s.lastSuccessAt,
      lastFailureAt: s.lastFailureAt,
      lastFailure:
        s.lastFailure === null ? null : Object.freeze({ ...s.lastFailure }),
      consecutiveFailures: s.consecutiveFailures,
      failures: Object.freeze({ ...s.failures }),
      dropped: s.dropped,
      dropping: isDropping(s),
    });
  };
  try {
    const traces = read("traces");
    const logs = read("logs");
    const metrics = read("metrics");
    const degraded = [traces, logs, metrics].some(
      (s) => s.state === "failing" || s.state === "stopped" || s.dropping,
    );
    return Object.freeze({ degraded, traces, logs, metrics });
  } catch {
    // Unreachable in practice (plain objects); a caller's readiness check must never throw.
    return INACTIVE_STATUS;
  }
}

/** Whether Nestrix exports `signal` now (any state but `inactive`). */
export function isExportActive(signal: NestrixExportSignal): boolean {
  return states[signal].state !== "inactive";
}

/** The cumulative counts the observable counters report, for the signals that ever exported. */
export function exportCounts(): {
  signal: NestrixExportSignal;
  failures: Readonly<Record<NestrixExportFailureReason, number>>;
  dropped: number;
  active: boolean;
}[] {
  return SIGNALS.map((signal) => ({
    signal,
    failures: states[signal].failures,
    dropped: states[signal].dropped,
    active: states[signal].state !== "inactive",
  }));
}

/**
 * Nestrix's own exporter for `signal` starts: a fresh status (`pending`). Counts start again at
 * zero, because this is a new pipeline. `listener` carries the owning app's `export.onFailure`
 * (D-110). Never throws.
 */
export function activateExport(
  signal: NestrixExportSignal,
  listener?: ExportFailureListener,
): void {
  try {
    states[signal] = freshState("pending");
    states[signal].listener = listener;
  } catch {
    // Never throws.
  }
}

/** Nestrix's own exporter for `signal` is gone (shut down). Counts are kept for reading. */
export function deactivateExport(signal: NestrixExportSignal): void {
  try {
    states[signal].state = "inactive";
    states[signal].logged.clear();
    states[signal].listener = undefined;
  } catch {
    // Never throws.
  }
}

/**
 * Ends a dropping episode that had its warning and then a minute without a drop. Its stop line
 * waits for the next export result, because this also runs where a span ends.
 */
function closeQuietEpisode(s: SignalState): void {
  if (!s.queueWarned || isDropping(s)) return;
  s.stoppedDrops += s.queueDrops;
  endDropping(s);
}

/**
 * The log lines of dropping episodes (D-123): one warning, and one line once the queue has kept
 * everything for a minute. Called with an export's result, so nothing is logged in a request's
 * path. An outage fills the queue too, and gets the failing warning instead (`failing`).
 */
function reportDropping(
  s: SignalState,
  signal: NestrixExportSignal,
  failing: boolean,
): void {
  closeQuietEpisode(s);
  const noun = NOUN[signal];
  if (s.stoppedDrops > 0) {
    safeLog(
      "log",
      `The export queue stopped dropping ${noun}; ${s.stoppedDrops} were dropped.`,
    );
    s.stoppedDrops = 0;
  }
  if (failing || s.queueDrops === 0 || s.queueWarned) return;
  s.queueWarned = true;
  const advice =
    signal === "traces"
      ? " Traces can arrive incomplete. Raise export.queue.maxExportBatchSize and maxQueueSize, or record fewer spans."
      : "";
  safeLog(
    "warn",
    `The export queue is full and dropping ${noun} (${s.queueDrops} so far): they come faster than the OTLP endpoint takes them.${advice} Requests are not affected. Further drops are counted in getExportStatus(), not logged; one line follows when it stops.`,
  );
}

/**
 * An export of `signal` succeeded. Logs one line when it recovers from failing, and the lines of a
 * queue that drops while exports succeed.
 */
export function recordExportSuccess(signal: NestrixExportSignal): void {
  try {
    const s = states[signal];
    if (s.state === "inactive" || s.state === "stopped") return;
    const wasFailing = s.state === "failing";
    const failed = s.consecutiveFailures;
    s.state = "ok";
    s.lastSuccessAt = Date.now();
    s.consecutiveFailures = 0;
    if (wasFailing) {
      s.logged.clear();
      const dropped = s.dropped - s.droppedAtEpisodeStart;
      const droppedNote =
        signal === "metrics"
          ? ""
          : `; ${dropped} ${NOUN[signal]} were dropped from the queue meanwhile`;
      safeLog(
        "log",
        `Exporting ${NOUN[signal]} to the OTLP endpoint works again, after ${failed} failed export${failed === 1 ? "" : "s"}${droppedNote}.`,
      );
      endDropping(s);
    } else reportDropping(s, signal, false);
  } catch {
    // Never throws.
  }
}

/**
 * An export of `signal` failed. Logs one warning when the signal starts failing, and one more for
 * each other reason seen in the same failing episode; never one per batch. Calls `export.onFailure`
 * every time, with the exporter's `error`. Never throws.
 */
export function recordExportFailure(
  signal: NestrixExportSignal,
  failure: NestrixExportFailure,
  error?: unknown,
): void {
  try {
    const s = states[signal];
    if (s.state === "inactive" || s.state === "stopped") return;
    const wasFailing = s.state === "failing";
    s.state = "failing";
    s.lastFailureAt = Date.now();
    s.lastFailure = failure;
    s.consecutiveFailures++;
    s.failures[failure.reason]++;
    notifyFailure(s, signal, failure, error);
    if (!wasFailing) {
      reportDropping(s, signal, true);
      // What the queue dropped just before is part of this outage; its recovery line counts it.
      s.droppedAtEpisodeStart = s.dropped - s.queueDrops;
      s.queueDrops = 0;
      s.queueWarned = false;
      s.logged.clear();
    }
    if (s.logged.has(failure.reason)) return;
    s.logged.add(failure.reason);
    const queued =
      signal === "metrics"
        ? "Metrics are kept aggregated and sent with the next successful export."
        : `New ${NOUN[signal]} are held in the bounded queue and dropped when it is full.`;
    safeLog(
      "warn",
      wasFailing
        ? `Exports of ${NOUN[signal]} to the OTLP endpoint now fail for another reason (${describe(failure)}).`
        : `Exports of ${NOUN[signal]} to the OTLP endpoint are failing (${describe(failure)}). ${queued} Requests are not affected. Further failures are counted in getExportStatus(), not logged; one line follows when exports succeed again.`,
    );
  } catch {
    // Never throws.
  }
}

/** `count` items of `signal` were dropped before export, for any reason. Never throws. */
export function recordExportDropped(
  signal: NestrixExportSignal,
  count: number,
): void {
  try {
    if (!Number.isFinite(count) || count <= 0) return;
    const s = states[signal];
    if (s.state === "inactive") return;
    s.dropped += count;
  } catch {
    // Never throws.
  }
}

/**
 * The full queue dropped `count` items of `signal`: counted, and `dropping` until it has kept
 * everything for a minute. Runs where a span ends, so it logs nothing itself. Never throws.
 */
export function recordQueueFull(
  signal: NestrixExportSignal,
  count: number,
): void {
  try {
    if (!Number.isFinite(count) || count <= 0) return;
    const s = states[signal];
    closeQuietEpisode(s);
    recordExportDropped(signal, count);
    s.lastQueueDropAt = Date.now();
    if (s.state !== "failing") s.queueDrops += count;
  } catch {
    // Never throws.
  }
}

/**
 * The endpoint does not accept `signal` (`not_supported`): the failure is counted (and passed to
 * `export.onFailure`), the state becomes `stopped` and one warning says so. The caller stops the
 * exporter. Never throws.
 */
export function recordExportStopped(
  signal: NestrixExportSignal,
  failure: NestrixExportFailure,
  message: string,
  error?: unknown,
): void {
  try {
    const s = states[signal];
    if (s.state === "inactive" || s.state === "stopped") return;
    s.state = "stopped";
    s.lastFailureAt = Date.now();
    s.lastFailure = failure;
    s.consecutiveFailures++;
    s.failures[failure.reason]++;
    notifyFailure(s, signal, failure, error);
    safeLog("warn", message);
  } catch {
    // Never throws.
  }
}

/** Internal, for tests only. */
export function resetExportStatusForTests(): void {
  for (const signal of SIGNALS) states[signal] = freshState("inactive");
  logger = undefined;
}
