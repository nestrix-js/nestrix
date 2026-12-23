/**
 * The ingest writer: the receiver's `IngestSink`, storing batches in Postgres.
 *
 * Flow. `write()` queues the batch and returns a promise settled when the batch is durable (or
 * failed). One worker loop takes queued batches, up to `maxSpansPerTransaction` spans together
 * (group commit: several small exports share one transaction), and writes them:
 *
 * 1. resources: deduplicated by hash, with an in-process cache of hash → id; unknown hashes are
 *    inserted (`ON CONFLICT DO NOTHING`) and read back, outside the transaction (idempotent);
 * 2. partitions: spans for a day with no partition but within retention get one created; spans
 *    older than retention or more than two days ahead are dropped and counted (`outOfRange`);
 * 3. one transaction: spans (one multi-row `INSERT … SELECT FROM unnest(…)`, `ON CONFLICT DO
 *    NOTHING` on the primary key, so a retried export does not duplicate; each row's `ingest_seq`
 *    comes from the column default, under `TRACES_LOCK`, D-114), then the rollups and
 *    trace summaries computed from the spans that were actually inserted (`RETURNING`), then
 *    `services`.
 *
 * Capacity. The queue holds at most `maxQueueSpans` spans (waiting plus in flight). A batch that
 * does not fit is rejected at once with `IngestBusyError(retryAfterSeconds)` (the receiver answers
 * 503 with `Retry-After`); a batch larger than the whole queue is still accepted when the queue is
 * empty, so it is never refused forever.
 *
 * Per-trace cap (D-78). Inside the transaction, under the traces advisory lock, one query reads the
 * stored `traces.span_count` of the batch's trace ids (the summary row already counts the spans
 * stored, so there is no scan of `spans`). A trace with `span_count + batch spans > maxSpansPerTrace`
 * keeps the room left, earliest-starting spans first (spans with no parent, and spans carrying
 * `nestrix.trace.spans_dropped*`, are exempt: see `isCapExempt`); the rest are not inserted, and their count
 * is added to `traces.dropped_spans` in the same transaction. `write()` resolves with the number
 * dropped for that batch (the receiver reports it as OTLP partial success). Cost per transaction:
 * one indexed SELECT, plus one UPDATE only when something was dropped.
 *
 * Failures. A transient database failure (connection loss, too many connections, shutdown,
 * deadlock or serialisation failure after one retry, lock timeout) rejects the group's batches
 * with `IngestBusyError`, so OTLP exporters retry them. Any other failure of a group of several
 * batches is retried batch by batch, so one bad batch fails alone. Nothing here throws to a caller
 * or leaves a promise rejection unhandled.
 */
import type { Pool, PoolClient } from "pg";
import {
  type IngestBatch,
  IngestBusyError,
  type IngestLogBatch,
  type IngestMetricBatch,
  type IngestMetricWriteResult,
  type IngestSink,
  type IngestWriteResult,
} from "../ingest/model.js";
import {
  deriveResource,
  deriveSpan,
  minuteDay,
  type ResourceRow,
  type SpanRow,
  UNMATCHED_ROUTE,
} from "./derive.js";
import { EnvironmentTracker } from "./environments.js";
import { bucketIndex, emptyHistogram } from "./histogram.js";
import { ADVISORY_CLASS, TRACES_LOCK } from "./locks.js";
import { type LogWriterOptions, PostgresLogWriter } from "./logs.js";
import { type MetricWriterOptions, PostgresMetricWriter } from "./metrics.js";
import type { PartitionManager } from "./partitions.js";
import { upsertTraces } from "./traces.js";

export interface WriterOptions {
  /** Spans waiting or in flight before `write` answers busy. Default 50 000. */
  maxQueueSpans?: number;
  /** Spans per transaction (group commit). Default 5 000. */
  maxSpansPerTransaction?: number;
  /** `Retry-After` given with `IngestBusyError`. Default 5. */
  retryAfterSeconds?: number;
  /** Resource hash → id entries cached. Default 10 000. */
  resourceCacheSize?: number;
  /** Called with failures worth a log line (never with a busy rejection). */
  onError?: (error: unknown, context: string) => void;
  /** The log writer behind `writeLogs` (P9-07, `logs.ts`). */
  logs?: LogWriterOptions;
  /** The metric writer behind `writeMetrics` (issue #18, `metrics.ts`). */
  metrics?: MetricWriterOptions;
  /** Spans stored per trace; later ones are counted, not stored (D-78). Default 50 000. */
  maxSpansPerTrace?: number;
  /** `NESTRIX_INDEXED_ATTRIBUTES` (D-102): attribute keys stored per trace for filtering. Default none. */
  indexedAttributes?: readonly string[];
}

export interface WriterStats {
  queuedSpans: number;
  queuedBatches: number;
  /** Spans inserted. */
  writtenSpans: number;
  /** Spans already stored (a retried export). */
  duplicateSpans: number;
  /** Spans outside the stored days (older than retention, or more than two days ahead). */
  outOfRangeSpans: number;
  /** Spans whose times could not be stored. */
  invalidSpans: number;
  /** Spans not stored because their trace was over `maxSpansPerTrace`. */
  cappedSpans: number;
  /** Batches rejected busy because the queue was full. */
  busyRejections: number;
  /** Batches that failed for another reason. */
  failedBatches: number;
  transactions: number;
}

interface Pending {
  batch: IngestBatch;
  spans: number;
  resolve: (result: IngestWriteResult | undefined) => void;
  reject: (error: unknown) => void;
}

const TRANSIENT_SQLSTATE_CLASSES = ["08", "53", "57"];
const TRANSIENT_SQLSTATES = new Set(["40001", "40P01", "55P03"]);
const TRANSIENT_NODE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/** A failure an exporter should retry later (the database is unavailable or contended). */
export function isTransient(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (TRANSIENT_SQLSTATES.has(code) || TRANSIENT_NODE_CODES.has(code)) {
    return true;
  }
  if (
    code.length === 5 &&
    TRANSIENT_SQLSTATE_CLASSES.includes(code.slice(0, 2))
  ) {
    return true;
  }
  const message = typeof e?.message === "string" ? e.message : "";
  return /Connection terminated|timeout exceeded when trying to connect|connection timeout|Client has encountered a connection error/i.test(
    message,
  );
}

function isRetryableOnce(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "40P01" || code === "40001";
}

interface Rollup {
  count: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  hist: number[];
}

/** A rollup key: minute, service, environment (`null` unset, D-101), then the two names. */
type RollupKey = [string, string, string | null, string, string];

/**
 * A weight as a whole number of requests, without bias: `floor(w)`, plus one with probability
 * `w - floor(w)`. An integral weight (1, or 10 for probability 0.1) is returned as is, so counts
 * stay exact where they can; the rollup's integer columns and its histogram then agree.
 */
export function wholeWeight(
  weight: number,
  random: () => number = Math.random,
): number {
  if (!Number.isFinite(weight) || weight <= 1) return 1;
  const whole = Math.floor(weight);
  const fraction = weight - whole;
  return fraction > 0 && random() < fraction ? whole + 1 : whole;
}

const INT4_MAX = 2_147_483_647;

/** SQL: element-wise histogram sum that saturates at 2^31-1 (nestrix_hist_add wraps to an overflow error). */
const saturatingHistAdd = (a: string, b: string) =>
  `ARRAY(SELECT LEAST(coalesce(x, 0)::bigint + coalesce(y, 0), ${INT4_MAX})::int
           FROM unnest(${a}, ${b}) WITH ORDINALITY AS t(x, y, i) ORDER BY i)`;

function addToRollup(
  map: Map<string, Rollup & { key: RollupKey }>,
  key: RollupKey,
  s: SpanRow,
  error: boolean,
  /** Requests the span stands for (issue #30); 1 for the class rollup. */
  weight = 1,
): void {
  const k = JSON.stringify(key);
  let r = map.get(k);
  if (r === undefined) {
    r = {
      key,
      count: 0,
      errors: 0,
      totalMs: 0,
      maxMs: 0,
      hist: emptyHistogram(),
    };
    map.set(k, r);
  }
  const ms =
    Number.isFinite(s.durationMs) && s.durationMs > 0 ? s.durationMs : 0;
  // The int columns hold at most 2^31-1: saturate rather than fail the insert (D-100).
  r.count = Math.min(r.count + weight, INT4_MAX);
  if (error) r.errors = Math.min(r.errors + weight, INT4_MAX);
  r.totalMs += ms * weight;
  if (ms > r.maxMs) r.maxMs = ms;
  const b = bucketIndex(ms);
  r.hist[b] = Math.min((r.hist[b] ?? 0) + weight, INT4_MAX);
}

/**
 * Spans the per-trace cap never drops: a span with no parent, and a span carrying the app's own
 * drop counts (`nestrix.trace.spans_dropped*`, set on a local root, which may have a remote
 * parent, or on any span after a full export queue, D-126). A local root ends last, so it arrives after the trace is at the cap; dropping it would
 * lose the trace's root and the counts. Exempt spans count in `span_count` but not against others.
 */
function isCapExempt(r: SpanRow): boolean {
  if (r.parentSpanId === null || r.parentSpanId === "") return true;
  if (!r.attributesJson.includes("nestrix.trace.spans_dropped")) return false;
  try {
    const attributes = JSON.parse(r.attributesJson) as Record<string, unknown>;
    return Object.keys(attributes).some((k) =>
      k.startsWith("nestrix.trace.spans_dropped"),
    );
  } catch {
    return false;
  }
}

/** What `write` resolves with: nothing, unless the per-trace cap dropped spans of the batch. */
function resultOf(dropped: number | undefined): IngestWriteResult | undefined {
  return dropped !== undefined && dropped > 0
    ? { droppedSpans: dropped }
    : undefined;
}

const SERVICES_REFRESH_MS = 60_000;

export class PostgresIngestSink implements IngestSink {
  private readonly maxQueueSpans: number;
  private readonly maxSpansPerTransaction: number;
  private readonly retryAfterSeconds: number;
  private readonly resourceCacheSize: number;
  private readonly maxSpansPerTrace: number;
  private readonly indexedKeys: ReadonlySet<string>;
  private readonly queue: Pending[] = [];
  private queuedSpans = 0;
  private working = false;
  private closed = false;
  private idleWaiters: (() => void)[] = [];
  /** `writeLogs` (P9-07): log records next to their traces, written outside the span queue. */
  readonly logs: PostgresLogWriter;
  /** `writeMetrics` (issue #18, D-105): metric points per minute, written outside the span queue. */
  readonly metrics: PostgresMetricWriter;
  private readonly resourceIds = new Map<string, number>();
  private readonly servicesWritten = new Map<string, number>();
  /** Shared with the log and metric writers: `service_environments` (D-101). */
  private readonly environments = new EnvironmentTracker();
  private readonly counters = {
    writtenSpans: 0,
    duplicateSpans: 0,
    outOfRangeSpans: 0,
    invalidSpans: 0,
    cappedSpans: 0,
    busyRejections: 0,
    failedBatches: 0,
    transactions: 0,
  };

  constructor(
    private readonly pool: Pool,
    private readonly partitions: PartitionManager,
    private readonly options: WriterOptions = {},
  ) {
    this.maxQueueSpans = options.maxQueueSpans ?? 50_000;
    this.maxSpansPerTransaction = options.maxSpansPerTransaction ?? 5_000;
    this.retryAfterSeconds = options.retryAfterSeconds ?? 5;
    this.resourceCacheSize = options.resourceCacheSize ?? 10_000;
    this.maxSpansPerTrace = options.maxSpansPerTrace ?? 50_000;
    this.indexedKeys = new Set(options.indexedAttributes ?? []);
    this.logs = new PostgresLogWriter(
      pool,
      partitions,
      { retryAfterSeconds: this.retryAfterSeconds, ...options.logs },
      this.environments,
    );
    this.metrics = new PostgresMetricWriter(
      pool,
      partitions,
      { retryAfterSeconds: this.retryAfterSeconds, ...options.metrics },
      this.environments,
    );
  }

  /** Stores metric points per minute (`metrics.ts`). Same contract as `write`. */
  async writeMetrics(
    batch: IngestMetricBatch,
  ): Promise<IngestMetricWriteResult | undefined> {
    try {
      return await this.metrics.write(batch);
    } catch (error) {
      if (!(error instanceof IngestBusyError))
        this.report(error, "writer.metrics");
      throw error;
    }
  }

  /** Stores log records next to their traces (`logs.ts`). Same contract as `write`. */
  async writeLogs(batch: IngestLogBatch): Promise<void> {
    try {
      await this.logs.write(batch);
    } catch (error) {
      if (!(error instanceof IngestBusyError))
        this.report(error, "writer.logs");
      throw error;
    }
  }

  write(batch: IngestBatch): Promise<IngestWriteResult | undefined> {
    try {
      if (this.closed) {
        return Promise.reject(new IngestBusyError(this.retryAfterSeconds));
      }
      let spans = 0;
      for (const rs of batch.resourceSpans) spans += rs.spans.length;
      if (spans === 0) return Promise.resolve(undefined);
      if (this.queue.length > 0 || this.working) {
        if (this.queuedSpans + spans > this.maxQueueSpans) {
          this.counters.busyRejections++;
          return Promise.reject(new IngestBusyError(this.retryAfterSeconds));
        }
      }
      return new Promise<IngestWriteResult | undefined>((resolve, reject) => {
        this.queue.push({ batch, spans, resolve, reject });
        this.queuedSpans += spans;
        this.kick();
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  stats(): WriterStats {
    return {
      queuedSpans: this.queuedSpans,
      queuedBatches: this.queue.length,
      ...this.counters,
    };
  }

  /** Resolves when the queue is empty and nothing is in flight. */
  whenIdle(): Promise<void> {
    if (!this.working && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /**
   * Stops accepting batches, waits up to `timeoutMs` for the queue to drain, then rejects what is
   * still waiting with `IngestBusyError`.
   */
  async close(timeoutMs = 10_000): Promise<void> {
    this.closed = true;
    this.logs.close();
    this.metrics.close();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.whenIdle(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    for (const p of this.queue.splice(0)) {
      this.queuedSpans -= p.spans;
      p.reject(new IngestBusyError(this.retryAfterSeconds));
    }
  }

  private kick(): void {
    if (this.working) return;
    this.working = true;
    this.loop()
      .catch((error) => this.report(error, "writer.loop"))
      .finally(() => {
        this.working = false;
        if (this.queue.length > 0) {
          this.kick();
          return;
        }
        for (const w of this.idleWaiters.splice(0)) w();
      });
  }

  private async loop(): Promise<void> {
    while (this.queue.length > 0) {
      const group: Pending[] = [];
      let spans = 0;
      while (this.queue.length > 0) {
        const next = this.queue[0] as Pending;
        if (
          group.length > 0 &&
          spans + next.spans > this.maxSpansPerTransaction
        )
          break;
        this.queue.shift();
        group.push(next);
        spans += next.spans;
      }
      try {
        await this.writeGroup(group);
      } finally {
        this.queuedSpans -= spans;
      }
    }
  }

  /** Writes a group and settles each of its promises. Never throws. */
  private async writeGroup(group: Pending[]): Promise<void> {
    try {
      const dropped = await this.writeBatches(group.map((p) => p.batch));
      for (const [i, p] of group.entries()) {
        p.resolve(resultOf(dropped[i]));
      }
      return;
    } catch (error) {
      if (isTransient(error)) {
        this.report(error, "writer.transient");
        for (const p of group)
          p.reject(new IngestBusyError(this.retryAfterSeconds));
        return;
      }
      if (group.length === 1) {
        this.counters.failedBatches++;
        this.report(error, "writer.batch");
        (group[0] as Pending).reject(error);
        return;
      }
    }
    // A non-transient failure of a group: one batch at a time, so a bad one fails alone.
    for (const p of group) {
      try {
        const dropped = await this.writeBatches([p.batch]);
        p.resolve(resultOf(dropped[0]));
      } catch (error) {
        if (isTransient(error)) {
          p.reject(new IngestBusyError(this.retryAfterSeconds));
        } else {
          this.counters.failedBatches++;
          this.report(error, "writer.batch");
          p.reject(error);
        }
      }
    }
  }

  private report(error: unknown, context: string): void {
    try {
      this.options.onError?.(error, context);
    } catch {
      // A throwing logger must not break the writer.
    }
  }

  /** Returns, per batch, the spans dropped by the per-trace cap. */
  private async writeBatches(batches: IngestBatch[]): Promise<number[]> {
    // Derive rows and the distinct resources.
    const resources = new Map<string, ResourceRow>();
    const rows: SpanRow[] = [];
    const batchOf = new Map<SpanRow, number>();
    let invalid = 0;
    for (const [batchIndex, batch] of batches.entries()) {
      for (const rs of batch.resourceSpans) {
        const resource = deriveResource(rs.resource);
        resources.set(resource.hash, resource);
        for (const span of rs.spans) {
          const row = deriveSpan(span, resource, this.indexedKeys);
          if (row === null) invalid++;
          else {
            rows.push(row);
            batchOf.set(row, batchIndex);
          }
        }
      }
    }

    // Days: drop what is outside the stored range, create missing partitions inside it.
    const { first, last } = this.partitions.acceptedDays();
    const inRange = rows.filter(
      (r) => r.startDay >= first && r.startDay <= last,
    );
    const outOfRange = rows.length - inRange.length;
    const days = new Set<number>();
    for (const r of inRange) {
      days.add(r.startDay);
      if (r.isRouteSpan || r.className !== null)
        days.add(minuteDay(r.endMinuteMs));
    }
    await this.partitions.ensureDays(days);
    const storable = inRange.filter((r) => this.partitions.hasDay(r.startDay));
    const unstorable = inRange.length - storable.length;

    const used = new Set(storable.map((s) => s.resourceHash));
    const resourceIds = await this.resolveResources(
      [...resources.values()].filter((r) => used.has(r.hash)),
    );

    // Deterministic order (primary key) so concurrent transactions lock rows in the same order.
    storable.sort((a, b) =>
      a.traceId < b.traceId
        ? -1
        : a.traceId > b.traceId
          ? 1
          : a.spanId < b.spanId
            ? -1
            : a.spanId > b.spanId
              ? 1
              : 0,
    );

    let attempt = 0;
    for (;;) {
      const client = await this.pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const capped = await this.applyTraceCap(client, storable);
        const inserted = await this.insertSpans(
          client,
          capped.kept,
          resourceIds,
        );
        await this.upsertRollups(client, inserted);
        await upsertTraces(client, inserted, resourceIds);
        await this.recordDropped(client, capped.droppedByTrace);
        const services = this.servicesDue(inserted);
        if (services.length > 0) {
          await client.query(
            `INSERT INTO services (name, last_seen)
               SELECT unnest($1::text[]), now()
             ON CONFLICT (name) DO UPDATE SET last_seen = EXCLUDED.last_seen`,
            [services],
          );
        }
        const pairs = this.environments.due(
          inserted.map((s) => ({
            service: s.serviceName,
            environment: s.environment,
          })),
        );
        await this.environments.insert(client, pairs);
        await client.query("COMMIT");
        this.counters.transactions++;
        this.counters.writtenSpans += inserted.length;
        this.counters.duplicateSpans += capped.kept.length - inserted.length;
        this.counters.cappedSpans += capped.dropped.length;
        this.counters.outOfRangeSpans += outOfRange + unstorable;
        this.counters.invalidSpans += invalid;
        const now = Date.now();
        for (const name of services) this.servicesWritten.set(name, now);
        this.environments.markWritten(pairs);
        const droppedByBatch = batches.map(() => 0);
        for (const r of capped.dropped) {
          const i = batchOf.get(r);
          if (i !== undefined) droppedByBatch[i] = (droppedByBatch[i] ?? 0) + 1;
        }
        return droppedByBatch;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          broken = rollbackError as Error;
        }
        if (attempt === 0 && isRetryableOnce(error)) {
          attempt++;
          continue;
        }
        throw error;
      } finally {
        client.release(broken);
      }
    }
  }

  /**
   * Applies the per-trace cap inside the transaction. Takes the traces advisory lock first (the
   * summary upsert takes it too, so every writer orders lock then insert; the span INSERT's
   * `ingest_seq` relies on it, D-114), reads the stored span
   * count of the batch's traces, and splits `rows` into those that fit and those that do not.
   */
  private async applyTraceCap(
    client: PoolClient,
    rows: SpanRow[],
  ): Promise<{
    kept: SpanRow[];
    dropped: SpanRow[];
    droppedByTrace: Map<string, number>;
  }> {
    const droppedByTrace = new Map<string, number>();
    if (rows.length === 0) return { kept: rows, dropped: [], droppedByTrace };
    const byTrace = new Map<string, SpanRow[]>();
    for (const r of rows) {
      const list = byTrace.get(r.traceId);
      if (list) list.push(r);
      else byTrace.set(r.traceId, [r]);
    }
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [
      ADVISORY_CLASS,
      TRACES_LOCK,
    ]);
    const { rows: stored } = await client.query<{
      trace_id: string;
      span_count: number;
    }>(
      `SELECT trace_id, max(span_count) AS span_count
         FROM traces WHERE trace_id = ANY($1::text[]) GROUP BY trace_id`,
      [[...byTrace.keys()]],
    );
    const have = new Map(stored.map((r) => [r.trace_id, Number(r.span_count)]));
    // Exempt spans are always stored and never push others out (see `isCapExempt`); the cap
    // applies to the rest.
    const dropped = new Set<SpanRow>();
    for (const [traceId, all] of byTrace) {
      const list = all.filter((r) => !isCapExempt(r));
      const room = Math.max(
        0,
        this.maxSpansPerTrace - (have.get(traceId) ?? 0),
      );
      if (list.length <= room) continue;
      list.sort((a, b) =>
        a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : 0,
      );
      for (const r of list.slice(room)) dropped.add(r);
      droppedByTrace.set(traceId, list.length - room);
    }
    if (dropped.size === 0) return { kept: rows, dropped: [], droppedByTrace };
    return {
      kept: rows.filter((r) => !dropped.has(r)),
      dropped: [...dropped],
      droppedByTrace,
    };
  }

  /** Adds the dropped counts to the traces' summary rows (they exist: room was 0 only for stored traces). */
  private async recordDropped(
    client: PoolClient,
    droppedByTrace: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (droppedByTrace.size === 0) return;
    const ids = [...droppedByTrace.keys()].sort();
    await client.query(
      `UPDATE traces t SET dropped_spans = t.dropped_spans + u.n, updated_at = now()
         FROM unnest($1::text[], $2::bigint[]) AS u(trace_id, n)
        WHERE t.trace_id = u.trace_id`,
      [ids, ids.map((id) => droppedByTrace.get(id) as number)],
    );
  }

  private servicesDue(inserted: readonly SpanRow[]): string[] {
    const now = Date.now();
    const names = new Set<string>();
    for (const s of inserted) {
      const at = this.servicesWritten.get(s.serviceName);
      if (at === undefined || now - at >= SERVICES_REFRESH_MS)
        names.add(s.serviceName);
    }
    return [...names].sort();
  }

  /** Hash → id for every given resource, inserting unknown ones. */
  private async resolveResources(
    resources: ResourceRow[],
  ): Promise<Map<string, number>> {
    const ids = new Map<string, number>();
    const missing: ResourceRow[] = [];
    for (const r of resources) {
      const id = this.resourceIds.get(r.hash);
      if (id !== undefined) ids.set(r.hash, id);
      else missing.push(r);
    }
    if (missing.length === 0) return ids;
    missing.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
    await this.pool.query(
      `INSERT INTO resources (hash, service_name, service_version, attributes)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[])
       ON CONFLICT (hash) DO NOTHING`,
      [
        missing.map((r) => r.hash),
        missing.map((r) => r.serviceName),
        missing.map((r) => r.serviceVersion),
        missing.map((r) => JSON.stringify(r.attributes)),
      ],
    );
    const { rows } = await this.pool.query<{ id: string; hash: string }>(
      "SELECT id::text AS id, hash FROM resources WHERE hash = ANY($1::text[])",
      [missing.map((r) => r.hash)],
    );
    if (this.resourceIds.size + rows.length > this.resourceCacheSize) {
      this.resourceIds.clear();
    }
    for (const r of rows) {
      const id = Number(r.id);
      ids.set(r.hash, id);
      this.resourceIds.set(r.hash, id);
    }
    for (const r of missing) {
      if (!ids.has(r.hash))
        throw new Error(`resource ${r.hash} was not stored`);
    }
    return ids;
  }

  /**
   * Inserts the rows; returns those actually inserted (not already stored).
   *
   * Ingest order (D-114): the statement does not name `ingest_seq`; its default
   * (`nextval('spans_ingest_seq')`, migration 0023) gives each row its value while the INSERT
   * runs. The caller holds `TRACES_LOCK` from `applyTraceCap` until COMMIT, so values are taken
   * and committed in one order across writers and server instances, which is what lets the
   * error-group sync and the live `GET errors` cursor read by `ingest_seq` without skipping a row.
   * Any new path that inserts spans must take that lock before its INSERT.
   */
  private async insertSpans(
    client: PoolClient,
    rows: SpanRow[],
    resourceIds: ReadonlyMap<string, number>,
  ): Promise<SpanRow[]> {
    if (rows.length === 0) return [];
    const col = <T>(f: (r: SpanRow) => T): T[] => rows.map(f);
    const result = await client.query<{
      trace_id: string;
      span_id: string;
      start_ns: string;
    }>(
      `INSERT INTO spans (
         trace_id, span_id, parent_span_id, resource_id, service_name, name, kind, start_time,
         start_ns, end_ns, duration_ns, status_code, status_message, scope, attributes, events,
         links, http_route, http_method, http_status, is_root, is_error, trace_type, user_id,
         class_name, method_name, is_occurrence, error_key, environment)
       SELECT * FROM unnest(
         $1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[],
         $8::timestamptz[], $9::bigint[], $10::bigint[], $11::bigint[], $12::text[], $13::text[],
         $14::text[], $15::jsonb[], $16::jsonb[], $17::jsonb[], $18::text[], $19::text[],
         $20::int[], $21::boolean[], $22::boolean[], $23::text[], $24::text[], $25::text[],
         $26::text[], $27::boolean[], $28::text[], $29::text[])
       ON CONFLICT DO NOTHING
       RETURNING trace_id, span_id, start_ns::text AS start_ns`,
      [
        col((r) => r.traceId),
        col((r) => r.spanId),
        col((r) => r.parentSpanId),
        col((r) => resourceIds.get(r.resourceHash) ?? null),
        col((r) => r.serviceName),
        col((r) => r.name),
        col((r) => r.kind),
        col((r) => r.startTime),
        col((r) => r.startNs.toString()),
        col((r) => r.endNs.toString()),
        col((r) => r.durationNs.toString()),
        col((r) => r.statusCode),
        col((r) => r.statusMessage),
        col((r) => r.scope),
        col((r) => r.attributesJson),
        col((r) => r.eventsJson),
        col((r) => r.linksJson),
        col((r) => r.httpRoute),
        col((r) => r.httpMethod),
        col((r) => r.httpStatus),
        col((r) => r.isRoot),
        col((r) => r.isError),
        col((r) => r.traceType),
        col((r) => r.userId),
        col((r) => r.className),
        col((r) => r.methodName),
        col((r) => r.isOccurrence),
        col((r) => r.errorKey),
        col((r) => r.environment),
      ],
    );
    if (result.rows.length === rows.length) return rows;
    const keys = new Set(
      result.rows.map((r) => `${r.trace_id}/${r.span_id}/${r.start_ns}`),
    );
    // A duplicate within this insert is inserted once: keep the first row with each key.
    const out: SpanRow[] = [];
    for (const r of rows) {
      const k = `${r.traceId}/${r.spanId}/${r.startNs}`;
      if (keys.delete(k)) out.push(r);
    }
    return out;
  }

  private async upsertRollups(
    client: PoolClient,
    inserted: readonly SpanRow[],
  ): Promise<void> {
    const routes = new Map<string, Rollup & { key: RollupKey }>();
    const classes = new Map<string, Rollup & { key: RollupKey }>();
    const kinds = new Map<string, string>();
    for (const s of inserted) {
      if (!this.partitions.hasDay(minuteDay(s.endMinuteMs))) continue;
      const minute = new Date(s.endMinuteMs).toISOString();
      if (s.isRouteSpan) {
        addToRollup(
          routes,
          [
            minute,
            s.serviceName,
            s.environment,
            s.httpMethod as string,
            s.httpRoute ?? UNMATCHED_ROUTE,
          ],
          s,
          s.isRouteError,
          // Issue #30: a sampled request stands for 1 / p requests. Class rollups are not
          // weighted: the probability is on the local root only.
          wholeWeight(s.routeWeight),
        );
      }
      if (s.className !== null && s.methodName !== null) {
        const key: RollupKey = [
          minute,
          s.serviceName,
          s.environment,
          s.className,
          s.methodName,
        ];
        addToRollup(classes, key, s, s.isError);
        kinds.set(JSON.stringify(key), s.classKind);
      }
    }
    const sorted = (m: Map<string, Rollup & { key: RollupKey }>) =>
      [...m.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, v]) => v);
    if (routes.size > 0) {
      const list = sorted(routes);
      await client.query(
        `INSERT INTO route_minutes AS r
           (minute, service_name, environment, method, route, count, errors, total_ms, max_ms,
            hist)
         SELECT u.minute, u.service_name, u.environment, u.method, u.route, u.count, u.errors,
                u.total_ms, u.max_ms, u.hist::int[]
           FROM unnest($1::timestamptz[], $2::text[], $3::text[], $4::text[], $5::text[],
                       $6::int[], $7::int[], $8::float8[], $9::float8[], $10::text[])
                AS u(minute, service_name, environment, method, route, count, errors, total_ms,
                     max_ms, hist)
         ON CONFLICT (minute, service_name, environment, method, route) DO UPDATE SET
           count = LEAST(r.count::bigint + EXCLUDED.count, ${INT4_MAX})::int,
           errors = LEAST(r.errors::bigint + EXCLUDED.errors, ${INT4_MAX})::int,
           total_ms = r.total_ms + EXCLUDED.total_ms,
           max_ms = greatest(r.max_ms, EXCLUDED.max_ms),
           hist = ${saturatingHistAdd("r.hist", "EXCLUDED.hist")}`,
        [
          list.map((r) => r.key[0]),
          list.map((r) => r.key[1]),
          list.map((r) => r.key[2]),
          list.map((r) => r.key[3]),
          list.map((r) => r.key[4]),
          list.map((r) => r.count),
          list.map((r) => r.errors),
          list.map((r) => r.totalMs),
          list.map((r) => r.maxMs),
          list.map((r) => `{${r.hist.join(",")}}`),
        ],
      );
    }
    if (classes.size > 0) {
      const list = sorted(classes);
      await client.query(
        `INSERT INTO class_minutes AS c
           (minute, service_name, environment, class_name, method_name, class_kind, count,
            errors, total_ms, max_ms, hist)
         SELECT u.minute, u.service_name, u.environment, u.class_name, u.method_name,
                u.class_kind, u.count, u.errors, u.total_ms, u.max_ms, u.hist::int[]
           FROM unnest($1::timestamptz[], $2::text[], $3::text[], $4::text[], $5::text[],
                       $6::text[], $7::int[], $8::int[], $9::float8[], $10::float8[],
                       $11::text[])
                AS u(minute, service_name, environment, class_name, method_name, class_kind,
                     count, errors, total_ms, max_ms, hist)
         ON CONFLICT (minute, service_name, environment, class_name, method_name) DO UPDATE SET
           class_kind = EXCLUDED.class_kind,
           count = LEAST(c.count::bigint + EXCLUDED.count, ${INT4_MAX})::int,
           errors = LEAST(c.errors::bigint + EXCLUDED.errors, ${INT4_MAX})::int,
           total_ms = c.total_ms + EXCLUDED.total_ms,
           max_ms = greatest(c.max_ms, EXCLUDED.max_ms),
           hist = ${saturatingHistAdd("c.hist", "EXCLUDED.hist")}`,
        [
          list.map((r) => r.key[0]),
          list.map((r) => r.key[1]),
          list.map((r) => r.key[2]),
          list.map((r) => r.key[3]),
          list.map((r) => r.key[4]),
          list.map((r) => kinds.get(JSON.stringify(r.key)) ?? "provider"),
          list.map((r) => r.count),
          list.map((r) => r.errors),
          list.map((r) => r.totalMs),
          list.map((r) => r.maxMs),
          list.map((r) => `{${r.hist.join(",")}}`),
        ],
      );
    }
  }
}
