/**
 * The dashboard's in-memory trace store (architecture §4.6, backlog P2-03): one per
 * process, created on first need by the setup code or by `nestrixSpanProcessor()`.
 *
 * Request path. `enqueue` (called from the span processor's `onEnd`, inside host code
 * for every recording span) only pushes the span onto a bounded queue and schedules one
 * drain per batch with `setImmediate`. Conversion, redaction (D-37) and insertion happen
 * in the drain. Nothing here throws to a caller.
 *
 * Closed by default. The store accepts spans only while at least one Nestrix app with
 * the dashboard on is attached (`attach`); until then, and after the last detaches,
 * `enqueue` ignores spans. A host that adds `nestrixSpanProcessor()` to its own provider
 * while the dashboard is off therefore stores nothing.
 *
 * Shape. Spans are grouped by trace id. A trace becomes listed (gets a sequence number
 * and appears in the trace list) when its first local-root candidate ends: a span with
 * no parent, or whose parent is remote (`parentSpanContext.isRemote`, which is how an
 * incoming `traceparent` arrives). Spans ending later are appended to the same trace
 * and change its span count, not its place in the list. The summary's root is the
 * earliest-starting candidate whose parent is not in the trace (`chooseRoot`), and it
 * follows the true root when that arrives later.
 *
 * Eviction. Bounded by `maxTraces` (listed or not) and by approximate bytes
 * (`record.ts`). The trace whose first span arrived earliest is evicted first, with its
 * error items. A late span of an evicted trace starts a new, unlisted entry that is
 * evicted in turn; a span estimated larger than `maxBytes` on its own is dropped.
 */
import type { LogLevel } from "@nestjs/common";
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { diagnostics as processDiagnostics } from "../diagnostics.js";
import {
  getTraceLogSink,
  setTraceLogSink,
  type TraceLogInput,
  type TraceLogSink,
} from "../logs/sink.js";
import type { RedactableSpan, RedactHook } from "../options.js";
import { redactSpan } from "../otel/redaction.js";
import type { TelemetryDiagnostics } from "../otel/types.js";
import { SUPPRESS_TRACING_KEY } from "../outbound/rules.js";
import { timeByKindOf } from "../overview/compute.js";
import { factsOf, ownTimes } from "../overview/facts.js";
import { buildRedactedQueryKeys, scrubSpanAttributes } from "../privacy.js";
import { UNMATCHED_ROUTE } from "../stats/route-stats.js";
import { type CursorKind, decodeCursor, encodeCursor } from "./cursor.js";
import { droppedSpansOf } from "./dropped-spans.js";
import {
  isErrorOccurrence,
  isFailedSpan,
  primaryException,
  sameException,
} from "./error-facts.js";
import { type ErrorOccurrence, groupErrors } from "./error-groups.js";
import {
  addToHeatmap,
  assembleInsights,
  emptyHeatmap,
  INSIGHTS_MS,
} from "./error-insights.js";
import {
  DEFAULT_STORE_LIMITS,
  DRAIN_CHUNK,
  MAX_LOG_CONTEXT_LENGTH,
  MAX_LOG_MESSAGE_LENGTH,
  MAX_LOGS_PER_TRACE,
  MAX_PENDING_SPANS,
  normaliseLimits,
  type StoreLimits,
} from "./limits.js";
import type {
  Attributes,
  ErrorGroupsResponse,
  ErrorInsightsResponse,
  ErrorItem,
  ErrorListResponse,
  SpanRecord,
  TimeByKind,
  TraceListResponse,
  TraceLogRecord,
  TraceLogsResponse,
  TraceResponse,
  TraceSummary,
  TraceType,
} from "./protocol-types.js";
import {
  buildRecord,
  ERROR_ITEM_BYTES,
  readIdentity,
  readResource,
  TRACE_BYTES,
} from "./record.js";

/** Nestrix's scrub step and the user's hook, as the app that attached configured them. */
export interface StoreRedaction {
  /** Defaults to Nestrix's scrub with the default redacted query keys. */
  readonly scrub?: ((span: RedactableSpan) => void) | undefined;
  readonly redact?: RedactHook | undefined;
  /** Default true. `false`: this attachment does not make the store the logger's trace slot. */
  readonly keepLogs?: boolean | undefined;
}

export interface TraceListQuery {
  readonly limit: number;
  readonly before?: string | undefined;
  readonly after?: string | undefined;
  readonly route?: string | undefined;
  readonly method?: string | undefined;
  readonly status?: "ok" | "error" | "4xx" | "5xx" | undefined;
  readonly minDurationMs?: number | undefined;
  readonly maxDurationMs?: number | undefined;
  /**
   * Case-insensitive substring of any span name in the trace, or of the route; or exactly a
   * request id recorded on the trace (its `x-request-id` request or response header, D-102).
   */
  readonly search?: string | undefined;
  /**
   * `TraceSummary.type`, except `job`, which matches every trace with `hasJob` (any root): a
   * request that enqueued a job appears under both `http` and `job`.
   */
  readonly type?: TraceType | undefined;
  /** Exact `service.version` of the trace's resource. */
  readonly release?: string | undefined;
  /** Exact `user.id` of the root span. */
  readonly user?: string | undefined;
  /** `TraceSummary.hasErrors`: any span failed, the root included (D-94). */
  readonly hasErrors?: boolean | undefined;
  /** The root started at or after / at or before this Unix time in milliseconds. */
  readonly fromUnixMs?: number | undefined;
  readonly toUnixMs?: number | undefined;
  /** D-102: every `[key, value]` must equal the trace's attribute text (`traceAttributeText`). */
  readonly attributes?: ReadonlyArray<readonly [string, string]> | undefined;
}

/** The filters of {@link TraceListQuery}, without paging. */
export type TraceFilter = Omit<TraceListQuery, "limit" | "before" | "after">;

export interface ErrorListQuery {
  /** Only the errors of the window of `groupErrors` this long; all of them when unset. */
  readonly windowMinutes?: number | undefined;
  readonly limit: number;
  readonly before?: string | undefined;
  readonly after?: string | undefined;
  readonly route?: string | undefined;
  /** D-102: the error's trace has these attribute values. */
  readonly attributes?: ReadonlyArray<readonly [string, string]> | undefined;
}

/** Counters only grow, except the current sizes (`traces`, `spans`, `bytes`, ...). */
export interface StoreStats {
  /** Trace entries held, listed or not. */
  readonly traces: number;
  /** Of those, how many have a local root and appear in the trace list. */
  readonly listedTraces: number;
  readonly spans: number;
  readonly errorItems: number;
  /** Estimated bytes held. */
  readonly bytes: number;
  readonly maxTraces: number;
  readonly maxBytes: number;
  readonly evictedTraces: number;
  /** Sum of the five drop counters below (the query API's `droppedSpans`). */
  readonly droppedSpans: number;
  /** `onEnd` found the pending queue full. */
  readonly queueDroppedSpans: number;
  /** The `redact` hook returned `false`. */
  readonly redactDroppedSpans: number;
  /** Scrub or `redact` threw, returned a promise or left the span unusable. */
  readonly redactFailedSpans: number;
  /** Not a usable span (no valid ids or times). */
  readonly invalidSpans: number;
  /** Estimated larger than `maxBytes` on its own. */
  readonly oversizeSpans: number;
  /** Spans the drain has taken in while attached (stored or dropped). `> 0` means spans arrive. */
  readonly receivedSpans: number;
  /** `nestrixSpanProcessor()` calls (processors a host created for its own provider). */
  readonly processors: number;
  /** Apps attached now; spans are accepted only while this is above 0. */
  readonly attached: number;
  /** Log lines held (P9-07). */
  readonly logs: number;
  /** Log lines not kept because their trace already held `MAX_LOGS_PER_TRACE`. */
  readonly droppedLogs: number;
}

export interface TraceStore {
  /** Random per process; carried by every cursor and the query API's `processId`. */
  readonly processId: string;
  readonly limits: StoreLimits;
  /**
   * Starts accepting spans, redacted with `redaction` (the first attached app's wins
   * while it stays attached). Returns an idempotent detach. Never throws.
   */
  attach(redaction: StoreRedaction): () => void;
  /** Called from `onEnd`: enqueue and schedule a drain. O(1), never throws. */
  enqueue(span: unknown): void;
  /** Converts and inserts everything pending now. Never throws. */
  drainNow(): void;
  /** Records a `nestrixSpanProcessor()` call, so setup knows whether to print the host hint. */
  countProcessor(): void;
  /** Newest first. Never throws on any input; a bad cursor answers `reset: true`. */
  listTraces(query: TraceListQuery): TraceListResponse;
  /** All stored spans of a trace, by start time; `undefined` when not stored. */
  getTrace(traceId: string): TraceResponse | undefined;
  /**
   * Keeps a log line next to its trace (P9-07), while attached. O(1) amortised, never throws.
   * The store registers itself as `NestrixLogger`'s trace slot while attached.
   */
  addLog(record: TraceLogInput): void;
  /** The kept log lines of a trace, oldest first; no items when there are none. Never throws. */
  getTraceLogs(traceId: string): TraceLogsResponse;
  listErrors(query: ErrorListQuery): ErrorListResponse;
  /** Error occurrences of the window grouped by (type, normalised message, route). */
  groupErrors(
    windowMinutes: number,
    now?: number,
    attributes?: ReadonlyArray<readonly [string, string]>,
    route?: string,
  ): ErrorGroupsResponse;
  /**
   * Error events by weekday and hour (UTC) and per release over the last 7 days, as far as the
   * store holds them (`coveredFromUnixMs`). Never throws.
   */
  errorInsights(
    query: { route?: string | undefined },
    now?: number,
  ): ErrorInsightsResponse;
  /**
   * Calls `visit` with the stored spans of each trace held (oldest first). The array is the
   * store's own: read it, do not keep or change it. Never throws; a fault in `visit` stops the scan.
   */
  scanAllTraces(visit: (spans: readonly SpanRecord[]) => void): void;
  /**
   * Calls `visit` with the root of every listed trace matching `filter` (the trace list's
   * filters), oldest first. Never throws.
   */
  scanMatching(filter: TraceFilter, visit: (root: SpanRecord) => void): void;
  /**
   * Calls `visit` for every listed trace (one with a local root) whose root started at or after
   * `sinceUnixMs`, oldest first. `visit` must not keep or change `spans`. Never throws.
   */
  scanTraces(
    sinceUnixMs: number,
    visit: (
      root: SpanRecord,
      spans: readonly SpanRecord[],
      resource: Attributes,
      traceId: string,
    ) => void,
  ): void;
  stats(): StoreStats;
}

interface TraceEntry {
  readonly traceId: string;
  readonly spans: SpanRecord[];
  /**
   * Span ids stored, so a span seen twice (two processors on one provider) is stored once.
   * Created only once the trace holds more than `SMALL_TRACE_SPANS` spans; before that the check scans `spans`
   * (most traces are small, and a `Set` per trace was a measurable share of the per-span cost, P2-15).
   */
  spanIds: Set<string> | undefined;
  resource: Attributes;
  bytes: number;
  /** The trace's local root (see `chooseRoot`); set once a candidate has arrived. */
  root: SpanRecord | undefined;
  /**
   * Local-root candidates: spans with no parent, or with a remote one. A candidate whose
   * parent is stored in this trace is not the root (a service calling itself over HTTP:
   * its inner server span has a remote parent, the client span, that is in the trace).
   */
  candidates: SpanRecord[];
  /** Any span stored so far is a consumer span or has `nestrix.entry = 'job'`. */
  hasJob: boolean;
  /** Any span stored so far failed (`isFailedSpan`, D-94). */
  hasErrors: boolean;
  /** `TraceSummary.timeByKind`, computed when a list first asks; a new span drops it. */
  timeByKind: TimeByKind | undefined;
  /** Position in the trace list; 0 until listed. */
  seq: number;
  dead: boolean;
  readonly errors: ErrorEntry[];
  /**
   * Log lines (P9-07), in arrival order. A line usually arrives before its span ends, so a
   * line can create the entry; such an entry has no spans (and no resource) until one arrives.
   */
  readonly logs: TraceLogRecord[];
  /** Lines not kept because `logs` was full. */
  droppedLogs: number;
  /** `resource` was read from a span (false for an entry a log line created). */
  hasResource: boolean;
  /** Created by a log line and still without a span: not counted toward `maxTraces`, capped apart. */
  logOnly: boolean;
}

interface ErrorEntry {
  readonly seq: number;
  readonly trace: TraceEntry;
  /** Replaced by `RELEASED` on eviction (see `evict`). */
  span: SpanRecord;
  dead: boolean;
}

/** Stands in for the records of an evicted trace; never returned by a query. */
const RELEASED: SpanRecord = Object.freeze({
  spanId: "",
  name: "",
  kind: "internal",
  startTimeUnixMs: 0,
  durationMs: 0,
  attributes: {},
  events: [],
  status: { code: "unset" },
  links: [],
}) as SpanRecord;

interface Sequenced {
  readonly seq: number;
  dead: boolean;
}

interface Page<T> {
  items: T[];
  /** More matching items exist after the last one returned. */
  more: boolean;
  head: T | undefined;
  reset: boolean;
}

const ATTR_METHOD = "http.request.method";
const ATTR_ROUTE = "http.route";
const ATTR_PATH = "url.path";
const ATTR_STATUS = "http.response.status_code";
const ATTR_USER_ID = "user.id";
const ATTR_SERVICE_VERSION = "service.version";
/** Set by Nestrix's entry-method spans (P3-02, D-62, D-133): `job`, `scheduled` or `message`. */
const ATTR_NESTRIX_ENTRY = "nestrix.entry";

/**
 * What started a trace, from its root (backlog P3-03): `http` for a server span; `job` for a
 * consumer span or `nestrix.entry = 'job'`; `scheduled` for `nestrix.entry = 'scheduled'`;
 * otherwise `other`.
 */
export function traceTypeOf(root: SpanRecord): TraceType {
  // A `@MessagePattern` handler's SERVER span carries a messaging operation: not HTTP.
  if (
    root.kind === "server" &&
    root.attributes["messaging.operation.type"] !== undefined
  )
    return "other";
  if (root.kind === "server") return "http";
  const entry = root.attributes[ATTR_NESTRIX_ENTRY];
  if (root.kind === "consumer" || entry === "job") return "job";
  if (entry === "scheduled") return "scheduled";
  return "other";
}

/** A request's route as the statistics name it: `(unmatched)` when no route took it. */
export function routeOf(root: SpanRecord): string | undefined {
  return (
    stringAttr(root, ATTR_ROUTE) ??
    (traceTypeOf(root) === "http" && stringAttr(root, ATTR_METHOD) !== undefined
      ? UNMATCHED_ROUTE
      : undefined)
  );
}

function releaseOf(entry: { resource: Attributes }): string | undefined {
  const value = entry.resource[ATTR_SERVICE_VERSION];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The drain runs the user's `redact` hook, which may start spans of its own. Under this
 * context the SDK hands out non-recording spans, so a helper span never reaches a
 * processor (this one included): no feedback loop, nothing stored or exported.
 */
const SUPPRESSED = ROOT_CONTEXT.setValue(SUPPRESS_TRACING_KEY, true);

/** Captured at load so a host test's fake timers cannot stall the drain. */
const schedule: (fn: () => void) => unknown = globalThis.setImmediate;

function randomId(): string {
  const bytes = new Uint8Array(9);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function stringAttr(record: SpanRecord, key: string): string | undefined {
  const value = record.attributes[key];
  return typeof value === "string" ? value : undefined;
}

/** An attribute's text as the filters compare it (D-102): strings, finite numbers, booleans. */
function attributeTextOf(value: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return undefined;
}

/**
 * The trace's value of attribute `key` (D-102), as the standalone server indexes it: the root's,
 * else the first span's (in stored order) that has one.
 */
function traceAttributeText(
  spans: readonly SpanRecord[],
  root: SpanRecord | undefined,
  key: string,
): string | undefined {
  if (root !== undefined) {
    const own = attributeTextOf(root.attributes[key]);
    if (own !== undefined) return own;
  }
  for (const span of spans) {
    const text = attributeTextOf(span.attributes[key]);
    if (text !== undefined) return text;
  }
  return undefined;
}

function matchesAttributes(
  spans: readonly SpanRecord[],
  root: SpanRecord | undefined,
  filters: ReadonlyArray<readonly [string, string]> | undefined,
): boolean {
  if (filters === undefined) return true;
  for (const [key, value] of filters) {
    if (traceAttributeText(spans, root, key) !== value) return false;
  }
  return true;
}

/** Recorded request ids (D-102): `x-request-id`, as the header allowlist records it. */
const REQUEST_ID_ATTRIBUTES = [
  "http.request.header.x-request-id",
  "http.response.header.x-request-id",
];

/** Whether `needle` is exactly one of the request ids recorded on the trace's spans. */
function hasRequestId(spans: readonly SpanRecord[], needle: string): boolean {
  // An always-redacted header is recorded as `REDACTED`: that is not anyone's request id.
  if (needle === "REDACTED") return false;
  for (const span of spans) {
    for (const key of REQUEST_ID_ATTRIBUTES) {
      const value = span.attributes[key];
      if (value === needle) return true;
      if (Array.isArray(value) && value.includes(needle)) return true;
    }
  }
  return false;
}

/** Nest's levels as OTLP `SeverityNumber` (the values `logs/export.ts` sends). */
const LOG_SEVERITY: Readonly<Record<LogLevel, number>> = {
  verbose: 1,
  debug: 5,
  log: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

/** Fixed estimate per kept log line (object, fields, array slot), as `record.ts` estimates spans. */
const LOG_BYTES = 160;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

function logBytes(record: TraceLogRecord): number {
  return (
    LOG_BYTES +
    2 *
      (record.message.length +
        record.level.length +
        (record.context?.length ?? 0) +
        (record.spanId?.length ?? 0))
  );
}

/** Traces up to this many spans use a scan for the duplicate check; larger ones a `Set`. */
const SMALL_TRACE_SPANS = 8;

/**
 * The local root: the earliest-starting candidate whose parent is not stored in the
 * trace (all of them, when every candidate has a stored parent). A span that ended
 * before its parent arrived can be chosen until the parent ends; it is replaced then,
 * and the trace keeps its place in the list. Start times tie at clock resolution, so
 * the parent check, not the start time, is what keeps an inner span from the root.
 */
function chooseRoot(entry: TraceEntry): SpanRecord {
  let best: SpanRecord | undefined;
  let bestAny: SpanRecord | undefined;
  for (const c of entry.candidates) {
    if (bestAny === undefined || c.startTimeUnixMs < bestAny.startTimeUnixMs) {
      bestAny = c;
    }
    if (c.parentSpanId !== undefined && hasSpan(entry, c.parentSpanId))
      continue;
    if (best === undefined || c.startTimeUnixMs < best.startTimeUnixMs)
      best = c;
  }
  return (best ?? bestAny) as SpanRecord;
}

/** `TraceSummary.hasErrors`: a failed span, or an error root (D-94). */
function hasErrorsOf(entry: TraceEntry): boolean {
  return (
    entry.hasErrors || (entry.root !== undefined && isErrorSpan(entry.root))
  );
}

function hasSpan(entry: TraceEntry, spanId: string): boolean {
  if (entry.spanIds !== undefined) return entry.spanIds.has(spanId);
  for (const span of entry.spans) if (span.spanId === spanId) return true;
  return false;
}

export function statusCodeOf(record: SpanRecord): number | undefined {
  const value = record.attributes[ATTR_STATUS];
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : Number.NaN;
  return Number.isInteger(n) ? n : undefined;
}

/**
 * The error definition (backlog "Public API"): the span's status code is `error`. An
 * exception event alone (a thrown 4xx) is not an error. Which error spans are listed as error
 * occurrences is `isErrorOccurrence` (D-93, D-94).
 */
export function isErrorSpan(record: SpanRecord): boolean {
  return record.status.code === "error";
}

/**
 * Depth of each span in its trace: 0 when its parent is not among `spans` (a root or a
 * remote parent), else its parent's depth plus one. A parent cycle (only possible with
 * forged ids) stops at the span where it is detected.
 */
function depthsOf(spans: readonly SpanRecord[]): Map<SpanRecord, number> {
  const byId = new Map<string, SpanRecord>();
  for (const span of spans) byId.set(span.spanId, span);
  const depths = new Map<SpanRecord, number>();
  for (const span of spans) {
    const chain: SpanRecord[] = [];
    const onChain = new Set<SpanRecord>();
    let current: SpanRecord | undefined = span;
    let base = 0;
    while (current !== undefined) {
      const known = depths.get(current);
      if (known !== undefined) {
        base = known + 1;
        break;
      }
      if (onChain.has(current)) break;
      chain.push(current);
      onChain.add(current);
      current =
        current.parentSpanId === undefined
          ? undefined
          : byId.get(current.parentSpanId);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      depths.set(chain[i] as SpanRecord, base++);
    }
  }
  return depths;
}

/** Index of the item with `seq` in an array sorted by `seq`, or -1. */
function indexOfSeq(items: readonly Sequenced[], seq: number): number {
  let lo = 0;
  let hi = items.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = (items[mid] as Sequenced).seq;
    if (s === seq) return mid;
    if (s < seq) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/**
 * One page, newest first, over `items` (ascending by `seq`, dead ones not yet compacted).
 *
 * - No cursor: the newest `limit` matches.
 * - `before`: matches older than the cursor's item. `reset` when that item is no longer
 *   stored (evicted) or the cursor is another process's; the page then starts from the newest.
 * - `after`: matches newer than the cursor, for polling. `reset` when the cursor is
 *   unusable (another process's, malformed, or its item evicted), or when more than
 *   `limit` items match (a gap); the page is then the newest `limit` matches. A newer
 *   item that was evicted is not a reset: the client cannot see it either way.
 */
function page<T extends Sequenced>(
  items: readonly T[],
  query: {
    limit: number;
    before?: string | undefined;
    after?: string | undefined;
  },
  decode: (cursor: string) => number | undefined,
  matches: (item: T) => boolean,
): Page<T> {
  const limit = Math.max(1, Math.floor(query.limit) || 1);
  let head: T | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as T;
    if (!item.dead) {
      head = item;
      break;
    }
  }
  /** Live matches from index `from` down to `to`, at most `limit`, and whether more follow. */
  const collect = (from: number, to: number): { out: T[]; more: boolean } => {
    const out: T[] = [];
    for (let i = from; i >= to; i--) {
      const item = items[i] as T;
      if (item.dead || !matches(item)) continue;
      if (out.length === limit) return { out, more: true };
      out.push(item);
    }
    return { out, more: false };
  };
  if (query.before !== undefined) {
    const seq = decode(query.before);
    const index = seq === undefined ? -1 : indexOfSeq(items, seq);
    if (index !== -1 && !(items[index] as T).dead) {
      const { out, more } = collect(index - 1, 0);
      return { items: out, more, head, reset: false };
    }
  } else if (query.after !== undefined) {
    const seq = decode(query.after);
    const index = seq === undefined ? -1 : indexOfSeq(items, seq);
    if (index !== -1 && !(items[index] as T).dead) {
      // Everything after the cursor's item is newer.
      const { out, more } = collect(items.length - 1, index + 1);
      // A poll answers only what is new; "load older" is the client's own state.
      if (!more) return { items: out, more: false, head, reset: false };
      // More new items than one page: the poller cannot catch up without a gap.
    }
  }
  // No cursor, or one that cannot be continued: the newest page.
  const reset = query.before !== undefined || query.after !== undefined;
  const { out, more } = collect(items.length - 1, 0);
  return { items: out, more, head, reset };
}

class Store implements TraceStore {
  readonly processId = randomId();
  limits: StoreLimits;
  limitsExplicit: boolean;

  private readonly diagnostics: TelemetryDiagnostics;
  private readonly attachments: StoreRedaction[] = [];
  private pending: unknown[] = [];
  private scheduled = false;
  private defaultScrub: ((span: RedactableSpan) => void) | undefined;

  /** Insertion order is eviction order: the trace whose first span arrived earliest goes first. */
  private readonly traces = new Map<string, TraceEntry>();
  /**
   * The same entries as `traces`, in the same order, as an array with a moving head. Taking
   * the oldest from a `Map` (`values().next()`) scans every deleted slot in front of it until
   * V8 rehashes, which cost about 40% of the store's time per span once the store was full
   * (P2-15); the array head is O(1). An entry leaves both only in `evict`.
   */
  private order: (TraceEntry | undefined)[] = [];
  private orderHead = 0;
  private listed: TraceEntry[] = [];
  private errors: ErrorEntry[] = [];
  private deadListed = 0;
  private deadErrors = 0;
  private traceSeq = 0;
  private errorSeq = 0;

  private bytes = 0;
  private spanCount = 0;
  private evictedTraces = 0;
  private queueDropped = 0;
  private redactDropped = 0;
  private redactFailed = 0;
  private invalid = 0;
  private oversize = 0;
  private received = 0;
  private processors = 0;
  private logCount = 0;
  private droppedLogs = 0;
  /** Entries created by a log line that have no span yet, oldest first (with a moving head). */
  private logOnlyQueue: (TraceEntry | undefined)[] = [];
  private logOnlyHead = 0;
  private logOnlyCount = 0;
  /** `NestrixLogger`'s trace slot while this store is attached. */
  private readonly logSink: TraceLogSink = {
    add: (record) => this.addLog(record),
  };

  constructor(
    limits: StoreLimits,
    explicit: boolean,
    diagnostics: TelemetryDiagnostics,
  ) {
    this.limits = limits;
    this.limitsExplicit = explicit;
    this.diagnostics = diagnostics;
  }

  attach(redaction: StoreRedaction): () => void {
    const token: StoreRedaction = {
      scrub: redaction?.scrub,
      redact: redaction?.redact,
      keepLogs: redaction?.keepLogs,
    };
    try {
      this.attachments.push(token);
      if (token.keepLogs !== false) setTraceLogSink(this.logSink);
    } catch (error) {
      this.diagnostics.countFailure("store.attach", error);
    }
    let detached = false;
    return () => {
      try {
        if (detached) return;
        detached = true;
        const index = this.attachments.indexOf(token);
        if (index !== -1) this.attachments.splice(index, 1);
        if (this.attachments.length === 0) {
          this.pending = [];
          if (getTraceLogSink() === this.logSink) setTraceLogSink(undefined);
        }
      } catch (error) {
        this.diagnostics.countFailure("store.detach", error);
      }
    };
  }

  countProcessor(): void {
    this.processors++;
  }

  enqueue(span: unknown): void {
    try {
      if (this.attachments.length === 0) return;
      if (this.pending.length >= MAX_PENDING_SPANS) {
        this.queueDropped++;
        return;
      }
      this.pending.push(span);
      if (!this.scheduled) {
        this.scheduled = true;
        schedule(this.onImmediate);
      }
    } catch (error) {
      this.diagnostics.countFailure("store.enqueue", error);
    }
  }

  /** Schedules a drain unless one is pending. */
  private scheduleDrain(): void {
    if (!this.scheduled) {
      this.scheduled = true;
      schedule(this.onImmediate);
    }
  }

  private readonly onImmediate = (): void => {
    try {
      this.scheduled = false;
      context.with(SUPPRESSED, () => this.drainChunk(DRAIN_CHUNK));
      this.enforceLimits();
      if (this.pending.length > 0 && !this.scheduled) {
        this.scheduled = true;
        schedule(this.onImmediate);
      }
    } catch (error) {
      // An immediate that throws would be an uncaughtException in the host.
      this.diagnostics.countFailure("store.drain", error);
    }
  };

  drainNow(): void {
    try {
      // Bounded to what is pending now: a span that arrives meanwhile waits for its own drain.
      context.with(SUPPRESSED, () => {
        let remaining = this.pending.length;
        while (remaining > 0 && this.pending.length > 0) {
          const taken = this.drainChunk(Math.min(remaining, DRAIN_CHUNK));
          remaining -= taken;
        }
      });
      this.enforceLimits();
    } catch (error) {
      this.diagnostics.countFailure("store.drain", error);
    }
  }

  /** Ingests up to `max` pending spans, oldest first; returns how many it took. */
  private drainChunk(max: number): number {
    let batch: unknown[];
    if (this.pending.length <= max) {
      batch = this.pending;
      this.pending = [];
    } else {
      batch = this.pending.splice(0, max);
    }
    for (const span of batch) this.ingest(span);
    return batch.length;
  }

  private currentScrub(): (span: RedactableSpan) => void {
    const attached = this.attachments[0]?.scrub;
    if (attached) return attached;
    if (!this.defaultScrub) {
      const keys = buildRedactedQueryKeys();
      this.defaultScrub = (span) => scrubSpanAttributes(span, keys);
    }
    return this.defaultScrub;
  }

  /** One span, start to end. Catches everything; each failure is counted. */
  private ingest(span: unknown): void {
    const redaction = this.attachments[0];
    if (redaction === undefined) return; // Detached since it was queued.
    this.received++;
    let identity: ReturnType<typeof readIdentity>;
    try {
      identity = readIdentity(span);
    } catch (error) {
      this.invalid++;
      this.diagnostics.countFailure("store.span", error);
      return;
    }
    let result: ReturnType<typeof redactSpan>;
    try {
      result = redactSpan(span as Parameters<typeof redactSpan>[0], {
        scrub: this.currentScrub(),
        redact: redaction.redact,
        diagnostics: this.diagnostics,
      });
    } catch (error) {
      result = { outcome: "fail", error };
    }
    if (result.outcome === "fail") {
      // Fail closed, as the exporter does: a span whose redaction did not finish is not stored.
      this.redactFailed++;
      this.diagnostics.countFailure("store.redact", result.error);
      return;
    }
    if (result.outcome === "drop") {
      this.redactDropped++;
      return;
    }
    try {
      const built = buildRecord(span, identity, result);
      if (built.bytes > this.limits.maxBytes) {
        this.oversize++;
        this.diagnostics.logOnce(
          "store.oversize",
          `A span was larger than the dashboard store's whole byte limit (store.maxBytes, ${this.limits.maxBytes}) and was not stored.`,
        );
        return;
      }
      this.insert(span, identity, built.record, built.bytes);
    } catch (error) {
      this.invalid++;
      this.diagnostics.countFailure("store.span", error);
    }
  }

  private insert(
    span: unknown,
    identity: ReturnType<typeof readIdentity>,
    record: SpanRecord,
    bytes: number,
  ): void {
    const entry =
      this.traces.get(identity.traceId) ?? this.newEntry(identity.traceId);
    if (!entry.hasResource) {
      const resource = readResource(span);
      entry.resource = resource.attributes;
      entry.hasResource = true;
      entry.bytes += resource.bytes;
      this.bytes += resource.bytes;
    }
    if (hasSpan(entry, identity.spanId)) return;
    entry.spans.push(record);
    entry.timeByKind = undefined;
    if (entry.logOnly) {
      entry.logOnly = false;
      this.logOnlyCount--;
    }
    if (
      !entry.hasJob &&
      (record.kind === "consumer" ||
        record.attributes[ATTR_NESTRIX_ENTRY] === "job")
    ) {
      entry.hasJob = true;
    }
    if (!entry.hasErrors && isFailedSpan(record.status.code, record.events)) {
      entry.hasErrors = true;
    }
    if (entry.spanIds !== undefined) {
      entry.spanIds.add(identity.spanId);
    } else if (entry.spans.length > SMALL_TRACE_SPANS) {
      entry.spanIds = new Set(entry.spans.map((s) => s.spanId));
    }
    entry.bytes += bytes;
    this.bytes += bytes;
    this.spanCount++;
    if (identity.localRoot) entry.candidates.push(record);
    if (entry.candidates.length > 0) {
      entry.root = chooseRoot(entry);
      if (entry.seq === 0) {
        entry.seq = ++this.traceSeq;
        this.listed.push(entry);
      }
    }
    if (isErrorOccurrence(record.status.code, record.events)) {
      this.addErrorItem(entry, record);
    }
    this.enforceLimits();
  }

  /**
   * Adds `record` as an error occurrence of `entry`, applying the legacy parent rule (D-93): a span
   * whose direct child already holds the same primary exception is not added, and a parent added
   * earlier with the same exception as `record` is withdrawn (spans can end in any order).
   */
  private addErrorItem(entry: TraceEntry, record: SpanRecord): void {
    const primary = primaryException(record.events);
    if (primary !== undefined) {
      const same = (other: ErrorEntry): boolean => {
        if (other.dead) return false;
        const theirs = primaryException(other.span.events);
        return theirs !== undefined && sameException(primary, theirs);
      };
      for (const other of entry.errors) {
        if (other.span.parentSpanId === record.spanId && same(other)) return;
      }
      for (let i = entry.errors.length - 1; i >= 0; i--) {
        const other = entry.errors[i] as ErrorEntry;
        if (
          record.parentSpanId !== undefined &&
          other.span.spanId === record.parentSpanId &&
          same(other)
        ) {
          other.dead = true;
          other.span = RELEASED;
          this.deadErrors++;
          entry.errors.splice(i, 1);
          entry.bytes -= ERROR_ITEM_BYTES;
          this.bytes -= ERROR_ITEM_BYTES;
        }
      }
    }
    const item: ErrorEntry = {
      seq: ++this.errorSeq,
      trace: entry,
      span: record,
      dead: false,
    };
    entry.errors.push(item);
    this.errors.push(item);
    entry.bytes += ERROR_ITEM_BYTES;
    this.bytes += ERROR_ITEM_BYTES;
  }

  /** A new, empty entry, last in eviction order. */
  private newEntry(traceId: string, logOnly = false): TraceEntry {
    const entry: TraceEntry = {
      traceId,
      spans: [],
      spanIds: undefined,
      resource: {},
      bytes: TRACE_BYTES,
      root: undefined,
      candidates: [],
      hasJob: false,
      hasErrors: false,
      timeByKind: undefined,
      seq: 0,
      dead: false,
      errors: [],
      logs: [],
      droppedLogs: 0,
      hasResource: false,
      logOnly,
    };
    this.traces.set(traceId, entry);
    if (logOnly) {
      this.logOnlyCount++;
      this.logOnlyQueue.push(entry);
    }
    this.order.push(entry);
    this.bytes += entry.bytes;
    return entry;
  }

  addLog(input: TraceLogInput): void {
    try {
      if (this.attachments.length === 0) return;
      const { traceId, spanId } = input;
      if (typeof traceId !== "string" || !TRACE_ID.test(traceId)) return;
      const entry = this.traces.get(traceId) ?? this.newEntry(traceId, true);
      if (entry.logs.length >= MAX_LOGS_PER_TRACE) {
        entry.droppedLogs++;
        this.droppedLogs++;
        return;
      }
      const level = typeof input.level === "string" ? input.level : "log";
      const record: TraceLogRecord = {
        timeUnixMs: Number.isFinite(input.timeUnixMs)
          ? input.timeUnixMs
          : Date.now(),
        severity: Object.hasOwn(LOG_SEVERITY, level) ? LOG_SEVERITY[level] : 0,
        level: level.slice(0, MAX_LOG_CONTEXT_LENGTH),
        // The logger already cut it to MAX_BODY_LENGTH plus `…`; this bounds any other caller.
        message: String(input.body).slice(0, MAX_LOG_MESSAGE_LENGTH),
      };
      if (typeof input.context === "string" && input.context !== "") {
        record.context = input.context.slice(0, MAX_LOG_CONTEXT_LENGTH);
      }
      if (typeof spanId === "string" && SPAN_ID.test(spanId)) {
        record.spanId = spanId;
      }
      const bytes = logBytes(record);
      entry.logs.push(record);
      entry.bytes += bytes;
      this.bytes += bytes;
      this.logCount++;
      // Limits are enforced from the drain, not in the logger call.
      this.scheduleDrain();
    } catch (error) {
      this.diagnostics.countFailure("store.log", error);
    }
  }

  getTraceLogs(traceId: string): TraceLogsResponse {
    try {
      const entry =
        typeof traceId === "string" ? this.traces.get(traceId) : undefined;
      if (entry === undefined) {
        return { traceId, items: [], truncated: false };
      }
      // Arrival order is time order within a process; sorting keeps it right if clocks step.
      const items = entry.logs
        .map((record, i) => ({ record, i }))
        .sort((a, b) => a.record.timeUnixMs - b.record.timeUnixMs || a.i - b.i)
        .map(({ record }) => ({ ...record }));
      return { traceId, items, truncated: entry.droppedLogs > 0 };
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
      return { traceId, items: [], truncated: false };
    }
  }

  private enforceLimits(): void {
    const { maxTraces, maxBytes } = this.limits;
    // Entries made only by log lines (no span yet) are capped apart: at most 10% of
    // `maxTraces`, oldest dropped first, so a log flood cannot push out real traces.
    const logOnlyCap = Math.max(1, Math.floor(maxTraces / 10));
    while (this.logOnlyCount > logOnlyCap) {
      const entry = this.logOnlyQueue[this.logOnlyHead];
      this.logOnlyQueue[this.logOnlyHead++] = undefined;
      if (entry === undefined) break;
      if (entry.logOnly && !entry.dead) this.evict(entry);
    }
    if (
      this.logOnlyHead > 1024 &&
      this.logOnlyHead * 2 > this.logOnlyQueue.length
    ) {
      this.logOnlyQueue = this.logOnlyQueue.slice(this.logOnlyHead);
      this.logOnlyHead = 0;
    }
    while (
      this.traces.size > 0 &&
      (this.traces.size - this.logOnlyCount > maxTraces ||
        this.bytes > maxBytes)
    ) {
      const oldest = this.order[this.orderHead] as TraceEntry;
      this.order[this.orderHead++] = undefined;
      // Already evicted by the log-only cap.
      if (!oldest.dead) this.evict(oldest);
    }
    if (this.orderHead > 1024 && this.orderHead * 2 > this.order.length) {
      this.order = this.order.slice(this.orderHead);
      this.orderHead = 0;
    }
    if (this.deadListed > 64 && this.deadListed * 2 > this.listed.length) {
      this.listed = this.listed.filter((e) => !e.dead);
      this.deadListed = 0;
    }
    if (this.deadErrors > 64 && this.deadErrors * 2 > this.errors.length) {
      this.errors = this.errors.filter((e) => !e.dead);
      this.deadErrors = 0;
    }
  }

  private evict(entry: TraceEntry): void {
    this.traces.delete(entry.traceId);
    entry.dead = true;
    if (entry.logOnly) {
      entry.logOnly = false;
      this.logOnlyCount--;
    }
    this.bytes -= entry.bytes;
    this.spanCount -= entry.spans.length;
    this.evictedTraces++;
    if (entry.seq !== 0) {
      this.deadListed++;
    }
    for (const item of entry.errors) {
      item.dead = true;
      item.span = RELEASED;
      this.deadErrors++;
    }
    // Dead entries stay in `listed` and `errors` until the next compaction; release what
    // they hold now, so the byte limit bounds real memory and not only live records.
    this.logCount -= entry.logs.length;
    entry.spans.length = 0;
    entry.spanIds = undefined;
    entry.errors.length = 0;
    entry.logs.length = 0;
    entry.root = undefined;
    entry.candidates.length = 0;
    entry.resource = {};
  }

  private cursor(kind: CursorKind, seq: number): string {
    return encodeCursor(this.processId, kind, seq);
  }

  private summary(entry: TraceEntry): TraceSummary {
    const root = entry.root as SpanRecord;
    const item: TraceSummary = {
      traceId: entry.traceId,
      rootSpanId: root.spanId,
      name: root.name,
      error: isErrorSpan(root),
      startTimeUnixMs: root.startTimeUnixMs,
      durationMs: root.durationMs,
      spanCount: entry.spans.length,
      type: traceTypeOf(root),
      hasJob: entry.hasJob,
      hasErrors: hasErrorsOf(entry),
      cursor: this.cursor("t", entry.seq),
    };
    entry.timeByKind ??= timeByKindOf(
      ownTimes(entry.spans).map(({ span, ownMs }) => ({
        facts: factsOf(span),
        ms: ownMs,
      })),
    );
    item.timeByKind = entry.timeByKind;
    const method = stringAttr(root, ATTR_METHOD);
    if (method !== undefined) item.method = method;
    const route = stringAttr(root, ATTR_ROUTE);
    if (route !== undefined) item.route = route;
    const path = stringAttr(root, ATTR_PATH);
    if (route === undefined && item.type === "http" && path !== undefined)
      item.path = path;
    const statusCode = statusCodeOf(root);
    if (statusCode !== undefined) item.statusCode = statusCode;
    const release = releaseOf(entry);
    if (release !== undefined) item.release = release;
    const user = stringAttr(root, ATTR_USER_ID);
    if (user !== undefined) item.user = user;
    return item;
  }

  /** The listed-trace predicate of `filter`; shared by the list and the timeline. */
  private matcher(filter: TraceFilter): (entry: TraceEntry) => boolean {
    const query = filter;
    const method = query.method?.toUpperCase();
    const rawSearch = query.search;
    const search = rawSearch?.toLowerCase();
    const attributes =
      query.attributes !== undefined && query.attributes.length > 0
        ? query.attributes
        : undefined;
    return (entry: TraceEntry): boolean => {
      const root = entry.root as SpanRecord;
      if (!matchesAttributes(entry.spans, root, attributes)) return false;
      const route = stringAttr(root, ATTR_ROUTE);
      if (
        query.fromUnixMs !== undefined &&
        !(root.startTimeUnixMs >= query.fromUnixMs)
      ) {
        return false;
      }
      if (
        query.toUnixMs !== undefined &&
        !(root.startTimeUnixMs <= query.toUnixMs)
      ) {
        return false;
      }
      if (query.route !== undefined && routeOf(root) !== query.route)
        return false;
      if (query.type === "job") {
        if (!entry.hasJob) return false;
      } else if (query.type !== undefined && traceTypeOf(root) !== query.type) {
        return false;
      }
      if (query.release !== undefined && releaseOf(entry) !== query.release) {
        return false;
      }
      if (
        query.user !== undefined &&
        stringAttr(root, ATTR_USER_ID) !== query.user
      ) {
        return false;
      }
      if (
        query.hasErrors !== undefined &&
        hasErrorsOf(entry) !== query.hasErrors
      ) {
        return false;
      }
      if (
        method !== undefined &&
        stringAttr(root, ATTR_METHOD)?.toUpperCase() !== method
      ) {
        return false;
      }
      if (
        query.minDurationMs !== undefined &&
        !(root.durationMs >= query.minDurationMs)
      )
        return false;
      if (
        query.maxDurationMs !== undefined &&
        !(root.durationMs <= query.maxDurationMs)
      ) {
        return false;
      }
      if (query.status !== undefined) {
        const code = statusCodeOf(root);
        const error = isErrorSpan(root);
        switch (query.status) {
          case "error":
            if (!error) return false;
            break;
          case "ok":
            if (error || (code !== undefined && code >= 400)) return false;
            break;
          case "4xx":
            if (code === undefined || code < 400 || code > 499) return false;
            break;
          case "5xx":
            if (code === undefined || code < 500 || code > 599) return false;
            break;
        }
      }
      if (search !== undefined && search !== "") {
        if (route?.toLowerCase().includes(search)) return true;
        for (const span of entry.spans) {
          if (span.name.toLowerCase().includes(search)) return true;
        }
        // D-102: a request id a customer quotes, exactly as recorded.
        return hasRequestId(entry.spans, rawSearch as string);
      }
      return true;
    };
  }

  scanMatching(filter: TraceFilter, visit: (root: SpanRecord) => void): void {
    try {
      const matches = this.matcher(filter);
      for (const entry of this.listed) {
        if (entry.dead || entry.root === undefined) continue;
        if (matches(entry)) visit(entry.root);
      }
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
    }
  }

  listTraces(query: TraceListQuery): TraceListResponse {
    try {
      const matches = this.matcher(query);
      const result = page(
        this.listed,
        query,
        (c) => decodeCursor(c, this.processId, "t"),
        matches,
      );
      const items = result.items.map((e) => this.summary(e));
      const last = result.items[result.items.length - 1];
      return {
        items,
        head: result.head ? this.cursor("t", result.head.seq) : null,
        older: result.more && last ? this.cursor("t", last.seq) : null,
        reset: result.reset,
      };
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
      return { items: [], head: null, older: null, reset: true };
    }
  }

  scanTraces(
    sinceUnixMs: number,
    visit: (
      root: SpanRecord,
      spans: readonly SpanRecord[],
      resource: Attributes,
      traceId: string,
    ) => void,
  ): void {
    try {
      for (const entry of this.listed) {
        if (entry.dead || entry.root === undefined) continue;
        if (!(entry.root.startTimeUnixMs >= sinceUnixMs)) continue;
        visit(entry.root, entry.spans, entry.resource, entry.traceId);
      }
    } catch {
      // A failed query answers with what it had; it never reaches the caller.
    }
  }

  getTrace(traceId: string): TraceResponse | undefined {
    try {
      if (typeof traceId !== "string") return undefined;
      const entry = this.traces.get(traceId);
      // An entry with log lines only (its spans have not ended yet) is not a stored trace.
      if (entry === undefined || entry.spans.length === 0) return undefined;
      const depths = depthsOf(entry.spans);
      // By start time; on a tie (spans started within the clock's resolution) a parent
      // before its descendants, whatever order they ended in.
      const spans = entry.spans
        .slice()
        .sort(
          (a, b) =>
            a.startTimeUnixMs - b.startTimeUnixMs ||
            (depths.get(a) ?? 0) - (depths.get(b) ?? 0),
        );
      let root = entry.root;
      if (root === undefined) {
        // Not listed yet (its local root has not ended): the earliest span whose parent
        // is not among the stored spans stands in.
        root = spans.find((s) => depths.get(s) === 0) ?? spans[0];
      }
      const response: TraceResponse = {
        traceId: entry.traceId,
        rootSpanId: root?.spanId ?? "",
        resource: entry.resource,
        spans,
      };
      // The store has no per-trace span cap, so only the app's own counts (D-78) are reported.
      const droppedSpans = droppedSpansOf(spans, 0);
      if (droppedSpans !== undefined) response.droppedSpans = droppedSpans;
      return response;
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
      return undefined;
    }
  }

  private errorItem(entry: ErrorEntry): ErrorItem {
    const span = entry.span;
    // The first exception that is neither propagated nor expected (D-93, D-94).
    const exception = primaryException(span.events);
    const endMs = span.startTimeUnixMs + span.durationMs;
    const item: ErrorItem = {
      traceId: entry.trace.traceId,
      spanId: span.spanId,
      spanName: span.name,
      spanKind: span.kind,
      timeUnixMs: exception?.timeUnixMs ?? endMs,
      cursor: this.cursor("e", entry.seq),
    };
    // The trace's root once it has ended; until then, the span itself.
    const source = entry.trace.root ?? span;
    const route = stringAttr(source, ATTR_ROUTE);
    if (route !== undefined) item.route = route;
    const method = stringAttr(source, ATTR_METHOD);
    if (method !== undefined) item.method = method;
    const statusCode = statusCodeOf(source);
    if (statusCode !== undefined) item.statusCode = statusCode;
    const type = exception?.attributes["exception.type"];
    const message = exception?.attributes["exception.message"];
    const errorType = typeof type === "string" ? type : span.status.message;
    if (errorType !== undefined) item.errorType = errorType;
    const text = typeof message === "string" ? message : span.status.message;
    if (text !== undefined) item.message = text;
    return item;
  }

  listErrors(query: ErrorListQuery): ErrorListResponse {
    try {
      const attributes =
        query.attributes !== undefined && query.attributes.length > 0
          ? query.attributes
          : undefined;
      const from =
        query.windowMinutes === undefined
          ? undefined
          : groupErrors([], query.windowMinutes, Date.now()).fromUnixMs;
      const matches = (entry: ErrorEntry): boolean => {
        if (from !== undefined && this.errorItem(entry).timeUnixMs < from) {
          return false;
        }
        if (
          !matchesAttributes(entry.trace.spans, entry.trace.root, attributes)
        ) {
          return false;
        }
        if (query.route === undefined) return true;
        return routeOf(entry.trace.root ?? entry.span) === query.route;
      };
      const result = page(
        this.errors,
        query,
        (c) => decodeCursor(c, this.processId, "e"),
        matches,
      );
      const items = result.items.map((e) => this.errorItem(e));
      const last = result.items[result.items.length - 1];
      return {
        items,
        head: result.head ? this.cursor("e", result.head.seq) : null,
        older: result.more && last ? this.cursor("e", last.seq) : null,
        reset: result.reset,
      };
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
      return { items: [], head: null, older: null, reset: true };
    }
  }

  groupErrors(
    windowMinutes: number,
    now: number = Date.now(),
    attributes?: ReadonlyArray<readonly [string, string]>,
    route?: string,
  ): ErrorGroupsResponse {
    try {
      const filters =
        attributes !== undefined && attributes.length > 0
          ? attributes
          : undefined;
      const occurrences: ErrorOccurrence[] = [];
      for (const entry of this.errors) {
        if (entry.dead) continue;
        if (!matchesAttributes(entry.trace.spans, entry.trace.root, filters)) {
          continue;
        }
        if (
          route !== undefined &&
          routeOf(entry.trace.root ?? entry.span) !== route
        ) {
          continue;
        }
        const item = this.errorItem(entry);
        const resourceService = entry.trace.resource["service.name"];
        const service =
          entry.span.service ??
          (typeof resourceService === "string" ? resourceService : undefined);
        occurrences.push({
          traceId: item.traceId,
          spanId: item.spanId,
          timeUnixMs: item.timeUnixMs,
          errorType: item.errorType,
          message: item.message,
          route: item.route,
          service,
          release: releaseOf(entry.trace),
        });
      }
      return groupErrors(occurrences, windowMinutes, now);
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
      return groupErrors([], windowMinutes, now);
    }
  }

  errorInsights(
    query: { route?: string | undefined },
    now: number = Date.now(),
  ): ErrorInsightsResponse {
    try {
      const from = now - INSIGHTS_MS;
      const heatmap = emptyHeatmap();
      const releases = new Map<
        string,
        { events: number; requests: number; firstSeenUnixMs: number }
      >();
      const slot = (release: string, atMs: number) => {
        let r = releases.get(release);
        if (r === undefined) {
          r = { events: 0, requests: 0, firstSeenUnixMs: atMs };
          releases.set(release, r);
        }
        if (atMs < r.firstSeenUnixMs) r.firstSeenUnixMs = atMs;
        return r;
      };
      let covered = now;
      for (const entry of this.listed) {
        const root = entry.root;
        if (entry.dead || root === undefined) continue;
        if (root.startTimeUnixMs < from) continue;
        if (root.startTimeUnixMs < covered) covered = root.startTimeUnixMs;
        const release = releaseOf(entry);
        if (release === undefined) continue;
        const r = slot(release, root.startTimeUnixMs);
        if (
          traceTypeOf(root) === "http" &&
          (query.route === undefined || routeOf(root) === query.route)
        )
          r.requests++;
      }
      for (const entry of this.errors) {
        if (entry.dead) continue;
        const item = this.errorItem(entry);
        if (item.timeUnixMs < from || item.timeUnixMs > now) continue;
        if (
          query.route !== undefined &&
          routeOf(entry.trace.root ?? entry.span) !== query.route
        )
          continue;
        if (item.timeUnixMs < covered) covered = item.timeUnixMs;
        addToHeatmap(heatmap, item.timeUnixMs);
        const release = releaseOf(entry.trace);
        if (release !== undefined) slot(release, item.timeUnixMs).events++;
      }
      return assembleInsights({
        now,
        heatmap,
        coveredFromUnixMs: covered,
        releases: [...releases].map(([release, r]) => ({
          release,
          events: r.events,
          requests: r.requests,
          firstSeenUnixMs: r.firstSeenUnixMs,
        })),
      });
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
      return assembleInsights({
        now,
        heatmap: emptyHeatmap(),
        coveredFromUnixMs: now,
        releases: [],
      });
    }
  }

  scanAllTraces(visit: (spans: readonly SpanRecord[]) => void): void {
    try {
      for (const entry of this.traces.values()) {
        if (entry.spans.length > 0) visit(entry.spans);
      }
    } catch (error) {
      this.diagnostics.countFailure("store.query", error);
    }
  }

  stats(): StoreStats {
    const dropped =
      this.queueDropped +
      this.redactDropped +
      this.redactFailed +
      this.invalid +
      this.oversize;
    return {
      traces: this.traces.size,
      listedTraces: this.listed.length - this.deadListed,
      spans: this.spanCount,
      errorItems: this.errors.length - this.deadErrors,
      bytes: this.bytes,
      maxTraces: this.limits.maxTraces,
      maxBytes: this.limits.maxBytes,
      evictedTraces: this.evictedTraces,
      droppedSpans: dropped,
      queueDroppedSpans: this.queueDropped,
      redactDroppedSpans: this.redactDropped,
      redactFailedSpans: this.redactFailed,
      invalidSpans: this.invalid,
      oversizeSpans: this.oversize,
      receivedSpans: this.received,
      processors: this.processors,
      attached: this.attachments.length,
      logs: this.logCount,
      droppedLogs: this.droppedLogs,
    };
  }

  /** Whether nothing was ever taken in, so limits can still change safely. */
  isPristine(): boolean {
    return this.received === 0 && this.traces.size === 0;
  }
}

let store: Store | undefined;

/**
 * The process's store, created on first call. `limits` given by the first caller that
 * passes them apply; a store created without them (by `nestrixSpanProcessor()`, which
 * takes no options) takes the defaults until a caller with limits arrives while it is
 * still empty. Later different limits are ignored with one log line. Never throws.
 */
export function getOrCreateStore(
  limits?: Partial<StoreLimits>,
  diagnostics: TelemetryDiagnostics = processDiagnostics,
): TraceStore {
  const wanted = limits === undefined ? undefined : normaliseLimits(limits);
  if (store === undefined) {
    store = new Store(
      wanted ?? DEFAULT_STORE_LIMITS,
      wanted !== undefined,
      diagnostics,
    );
    return store;
  }
  if (wanted !== undefined) {
    const current = store.limits;
    const same =
      current.maxTraces === wanted.maxTraces &&
      current.maxBytes === wanted.maxBytes;
    if (!store.limitsExplicit && store.isPristine()) {
      store.limits = wanted;
      store.limitsExplicit = true;
    } else if (!same) {
      diagnostics.logOnce(
        "store.limits-ignored",
        `The dashboard store already exists in this process with maxTraces ${current.maxTraces} and maxBytes ${current.maxBytes}; the store option of a later Nestrix app is ignored.`,
      );
    }
  }
  return store;
}

/** The process's store if one was created. */
export function getStore(): TraceStore | undefined {
  return store;
}

/** For tests only: forget the store. */
export function resetStoreForTests(): void {
  store = undefined;
  setTraceLogSink(undefined);
}
