/**
 * `GET /api/v1/metrics/catalog` and `GET /api/v1/metrics/series` (issue #18, D-105): the historical
 * runtime metrics of `metric_minutes` (`storage/metrics.ts`). The arithmetic is described in
 * `@nestrix-js/protocol`'s `metrics.ts`. The whole hours of a range are read from `metric_hours`
 * (`storage/hours.ts`, D-147), except for histograms and for steps that are not whole hours.
 *
 * - counters and gauges are computed in SQL (what each minute adds is in `storage/hours.ts`, then
 *   grouped per bucket, per instance, and across instances), so a response never holds more than
 *   buckets x 20 rows;
 * - histograms are computed here from the rows (bucket increases need array arithmetic); at most
 *   `MAX_HISTOGRAM_ROWS` rows are read, more is a `400` asking for a narrower range.
 * - a counter or histogram row whose predecessor is more than `MAX_GAP_SECONDS` older is not used:
 *   a gap is `null`, never an average over the silence. A delta row counts as one minute.
 * - application metrics (issue #87, D-118, `NESTRIX_METRICS=all`): rows with a `unit` (the catalog's
 *   have none). A name is served with the type and unit of its newest row in the scope; rows of that
 *   name stored with another type or unit are left out. The series of one instance are added.
 * - grouping: every statement carries a group column `g` (`''`, the instance, or an attribute's
 *   value), so `by=instance` and `by=attr.<key>` are the same arithmetic per group.
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import type {
  MetricAggregation,
  MetricCatalogResponse,
  MetricDefinition,
  MetricInstance,
  MetricSeries,
  MetricSeriesResponse,
} from "@nestrix-js/protocol";
import type pg from "pg";
import type { ServerConfig } from "../config.js";
import { SERVER_CONFIG } from "../config.module.js";
import {
  type CatalogEntry,
  type CatalogKind,
  catalogEntry,
  METRIC_CATALOG,
} from "../metrics/catalog.js";
import { MAX_GAP_SECONDS, minuteRows } from "../storage/hours.js";
import { STORAGE_READ_POOL } from "../storage/storage.module.js";
import { PostgresIngestSink } from "../storage/writer.js";
import { adder, type Scope, scopeSql } from "./scope.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
export const MAX_BUCKETS = 1_440;
const TARGET_BUCKETS = 360;
/** The longest automatic step in minutes; above it whole hours, which are read from the hours. */
const MAX_MINUTE_STEP = 15;
const MAX_INSTANCE_SERIES = 20;
const MAX_INSTANCES_LISTED = 200;
const MAX_HISTOGRAM_ROWS = 300_000;

/** A request the service refuses; the controller makes it a `400`. */
export class MetricsParamError extends Error {}

export interface SeriesQuery {
  metric: string;
  service?: string;
  /** Issue #28 (D-101): absent every environment, `unset` the rows without one. */
  environment?: string;
  instance?: string;
  fromUnixMs?: number;
  toUnixMs?: number;
  stepMs?: number;
  aggregation?: MetricAggregation;
  /** `instance`, or (D-118) `attr.<key>`. */
  by?: string;
  /** D-118: `attr.<key>=<value>` filters, every one must match. */
  attributes?: ReadonlyArray<readonly [string, string]>;
}

export interface CatalogQuery {
  service?: string;
  /** Issue #28 (D-101): as `SeriesQuery.environment`. */
  environment?: string;
  fromUnixMs?: number;
  toUnixMs?: number;
}

function definition(e: CatalogEntry): MetricDefinition {
  return {
    name: e.name,
    kind: e.kind,
    unit: e.unit,
    valueUnit: e.kind === "counter" ? counterUnit(e.unit) : e.unit,
    description: e.description,
    defaultAggregation: e.kind === "counter" ? "sum" : "avg",
  };
}

/** At most this many application metrics are listed (D-118), most recently seen first. */
const MAX_APP_METRICS_LISTED = 1_000;
/** Attribute keys listed per application metric (D-118). */
const MAX_APP_ATTRIBUTE_KEYS_LISTED = 64;

/** D-118: an application metric as stored. Its series of one instance add up (`merge: "sum"`). */
function appEntry(name: string, kind: CatalogKind, unit: string): CatalogEntry {
  return {
    name,
    kind,
    unit,
    description: "",
    attributes: [],
    merge: "sum",
  };
}

/** D-118: per second of a counter; a dimensionless count (`""`, `1`) is `1/s`. */
function counterUnit(unit: string): string {
  return unit === "" || unit === "1" ? "1/s" : `${unit}/s`;
}

/** Quantile `q` of per-bucket counts by linear interpolation inside the bucket. */
export function histogramQuantile(
  bounds: readonly number[],
  counts: readonly number[],
  q: number,
): number | null {
  let total = 0;
  for (const c of counts) total += c;
  if (!(total > 0)) return null;
  const rank = q * total;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i] ?? 0;
    if (c > 0 && seen + c >= rank) {
      // The overflow bucket has no upper bound: the largest bound is the best estimate.
      if (i >= bounds.length) return bounds[bounds.length - 1] ?? null;
      const upper = bounds[i] as number;
      const lower = i === 0 ? Math.min(0, upper) : (bounds[i - 1] as number);
      return lower + ((upper - lower) * (rank - seen)) / c;
    }
    seen += c;
  }
  return bounds[bounds.length - 1] ?? null;
}

interface Window {
  fromMs: number;
  toMs: number;
  stepMs: number;
  timestamps: number[];
}

@Injectable()
export class MetricsService {
  constructor(
    @Inject(STORAGE_READ_POOL) private readonly pool: pg.Pool,
    @Inject(SERVER_CONFIG) private readonly config: ServerConfig,
    @Optional()
    @Inject(PostgresIngestSink)
    private readonly sink?: PostgresIngestSink,
  ) {}

  get enabled(): boolean {
    return this.config.metrics.enabled;
  }

  private range(q: CatalogQuery): { from: number; to: number } {
    const to = q.toUnixMs ?? Date.now();
    const from = q.fromUnixMs ?? to - HOUR_MS;
    if (to <= from) {
      throw new MetricsParamError(
        'Query parameter "toUnixMs" must be after "fromUnixMs".',
      );
    }
    return { from, to };
  }

  async catalog(q: CatalogQuery): Promise<MetricCatalogResponse> {
    const { from, to } = this.range(q);
    const params: unknown[] = [];
    const scope: Scope = { service: q.service, environment: q.environment };
    const add = adder(params);
    const metrics = minuteRows(
      "metric_minutes",
      { fromMs: from, toMs: to },
      scopeSql(scope, add),
      add,
    );
    // Every row of the range once, for both lists.
    const { rows } = await this.pool.query<{
      services: string[] | null;
      service_name: string | null;
      environment: string | null;
      instance_id: string;
      first_ns: string;
      last_ns: string;
    }>(
      `WITH i AS MATERIALIZED (
         SELECT service_name, environment, instance_id, min(first_ns) AS first_ns, max(last_ns) AS last_ns
           FROM ${metrics}
          GROUP BY service_name, environment, instance_id)
       SELECT s.services, l.service_name, l.environment, l.instance_id, l.first_ns::text AS first_ns, l.last_ns::text AS last_ns
         FROM (SELECT array_agg(service_name) AS services
                 FROM (SELECT DISTINCT service_name FROM i ORDER BY service_name LIMIT 500) d) s
         LEFT JOIN (SELECT * FROM i
                     ORDER BY last_ns DESC, service_name, environment NULLS FIRST, instance_id
                     LIMIT ${MAX_INSTANCES_LISTED + 1}) l ON true
        ORDER BY l.last_ns DESC, l.service_name, l.environment NULLS FIRST, l.instance_id`,
      params,
    );
    const instances = rows.filter((r) => r.service_name !== null);
    const listed: MetricInstance[] = instances
      .slice(0, MAX_INSTANCES_LISTED)
      .map((r) => ({
        service: String(r.service_name),
        ...(r.environment === null ? {} : { environment: r.environment }),
        instanceId: r.instance_id,
        firstSeenUnixMs: Number(BigInt(r.first_ns) / 1_000_000n),
        lastSeenUnixMs: Number(BigInt(r.last_ns) / 1_000_000n),
      }));
    const stats = this.sink?.metrics.stats();
    const app = this.config.metrics.all
      ? await this.appMetrics(params, metrics)
      : undefined;
    return {
      retentionDays: this.config.retentionDays,
      minStepMs: MINUTE_MS,
      metrics: [...METRIC_CATALOG.map(definition), ...(app?.metrics ?? [])],
      services: rows[0]?.services ?? [],
      instances: listed,
      instancesTruncated: instances.length > MAX_INSTANCES_LISTED,
      ingest: {
        storedPoints: stats?.storedPoints ?? 0,
        overSeriesCap: stats?.overSeriesCap ?? 0,
        outOfRange: stats?.outOfRange ?? 0,
        rejectedPoints: stats?.rejectedPoints ?? 0,
        dropped: stats?.dropped ?? {
          unsupportedType: 0,
          notStored: 0,
          typeMismatch: 0,
          noRecordedValue: 0,
        },
        activeSeries: stats?.activeSeries ?? 0,
        maxSeriesPerService: this.config.metrics.maxSeriesPerService,
        maxSeries: this.config.metrics.maxSeries,
        ...(app === undefined
          ? {}
          : {
              overNameCap: stats?.overNameCap ?? 0,
              droppedAttributes: stats?.droppedAttributes ?? 0,
              maxNamesPerService: this.config.metrics.maxNamesPerService,
            }),
      },
      ...(app === undefined ? {} : { appMetricsTruncated: app.truncated }),
    };
  }

  /**
   * D-118: the application metrics with rows in the range and scope (`params`, `rows` as built by
   * `catalog`), each with the type and unit of its newest row and the attribute keys of its series.
   */
  private async appMetrics(
    params: unknown[],
    rows: string,
  ): Promise<{ metrics: MetricDefinition[]; truncated: boolean }> {
    const client = await this.pool.connect();
    let r: pg.QueryResult<{
      metric_name: string;
      kind: CatalogKind;
      unit: string;
      keys: string[];
    }>;
    try {
      // PostgreSQL expects far more series than there are, and with less memory it sorts every row
      // of a day on disk.
      await client.query("BEGIN; SET LOCAL work_mem = '16MB'");
      r = await client.query(
        `WITH s AS (
         -- One series has one set of attributes: its key is made of them.
         SELECT metric_name, kind, unit, any_value(attributes) AS attributes, max(last_ns) AS time_ns
           FROM ${rows}
          WHERE unit IS NOT NULL
          GROUP BY metric_name, kind, unit, series_key),
       m AS (SELECT metric_name, kind, unit, max(time_ns) AS t FROM s GROUP BY metric_name, kind, unit),
       k AS (SELECT DISTINCT metric_name, kind, unit, jsonb_object_keys(attributes) AS key FROM s)
       SELECT m.metric_name, m.kind, m.unit,
              coalesce((SELECT array_agg(k.key ORDER BY k.key) FROM k
                         WHERE k.metric_name = m.metric_name AND k.kind = m.kind AND k.unit = m.unit),
                       '{}') AS keys
         FROM m ORDER BY m.t DESC, m.metric_name, m.kind, m.unit
        LIMIT ${MAX_APP_METRICS_LISTED + 1}`,
        params,
      );
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    const seen = new Set<string>();
    const metrics: MetricDefinition[] = [];
    for (const row of r.rows.slice(0, MAX_APP_METRICS_LISTED)) {
      // The newest type and unit of a name, as `series` serves it.
      if (seen.has(row.metric_name)) continue;
      seen.add(row.metric_name);
      metrics.push({
        ...definition(appEntry(row.metric_name, row.kind, row.unit)),
        app: true,
        attributeKeys: row.keys.slice(0, MAX_APP_ATTRIBUTE_KEYS_LISTED),
      });
    }
    metrics.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { metrics, truncated: r.rows.length > MAX_APP_METRICS_LISTED };
  }

  /** D-118: the type and unit of an application metric's newest row in the scope, or `undefined`. */
  private async appMetric(q: SeriesQuery): Promise<CatalogEntry | undefined> {
    const params: unknown[] = [q.metric];
    const scope = scopeSql(
      { service: q.service, environment: q.environment },
      adder(params),
    )
      .map((c) => `AND ${c}`)
      .join(" ");
    const r = await this.pool.query<{ kind: CatalogKind; unit: string }>(
      `SELECT kind, unit FROM metric_minutes
        WHERE metric_name = $1 AND unit IS NOT NULL ${scope}
        ORDER BY minute DESC, time_ns DESC LIMIT 1`,
      params,
    );
    const row = r.rows[0];
    return row === undefined
      ? undefined
      : appEntry(q.metric, row.kind, row.unit);
  }

  private window(q: SeriesQuery): Window {
    const { from, to } = this.range(q);
    let step = q.stepMs;
    if (step === undefined) {
      step = Math.ceil((to - from) / TARGET_BUCKETS / MINUTE_MS) * MINUTE_MS;
      if (step > MAX_MINUTE_STEP * MINUTE_MS) {
        step = Math.ceil(step / HOUR_MS) * HOUR_MS;
      }
    } else if (step % MINUTE_MS !== 0) {
      throw new MetricsParamError(
        'Query parameter "stepMs" must be a whole number of minutes.',
      );
    }
    const start = Math.floor(from / step) * step;
    const count = Math.ceil((to - start) / step);
    if (count > MAX_BUCKETS) {
      throw new MetricsParamError(
        `The range holds ${count} buckets of ${step / MINUTE_MS} min; at most ${MAX_BUCKETS}. Use a larger "stepMs" or a shorter range.`,
      );
    }
    const timestamps: number[] = [];
    for (let i = 0; i < count; i++) timestamps.push(start + i * step);
    return { fromMs: start, toMs: to, stepMs: step, timestamps };
  }

  async series(q: SeriesQuery): Promise<MetricSeriesResponse> {
    const catalogued = catalogEntry(q.metric);
    const entry =
      catalogued ??
      (this.config.metrics.all ? await this.appMetric(q) : undefined);
    if (entry === undefined) {
      throw new MetricsParamError(
        'Query parameter "metric" is not a stored metric; see api/v1/metrics/catalog.',
      );
    }
    if (entry.kind === "histogram" && q.by !== undefined) {
      throw new MetricsParamError(
        'Query parameter "by" is not supported for a histogram metric.',
      );
    }
    const win = this.window(q);
    const def = definition(entry);
    const aggregation = q.aggregation ?? def.defaultAggregation;
    const base = {
      metric: entry.name,
      kind: entry.kind,
      unit: def.unit,
      valueUnit: def.valueUnit,
      aggregation,
      stepMs: win.stepMs,
      fromUnixMs: win.fromMs,
      toUnixMs: win.toMs,
      timestamps: win.timestamps,
    };
    const filter = new Filter(
      entry.name,
      q,
      win,
      catalogued === undefined ? entry : undefined,
    );
    const instances = await this.contributingInstances(filter);
    let series: MetricSeries[];
    let groupInfo: { by: string; groupCount: number } | undefined;
    if (entry.kind === "histogram") {
      series = await this.histogramSeries(filter, win);
    } else if (q.by === undefined) {
      series = await this.scalarSeries(entry, filter, win, aggregation);
    } else {
      const top = await this.topGroups(filter, q.by);
      series = await this.scalarSeries(entry, filter, win, aggregation, {
        by: q.by,
        values: top.values,
      });
      if (q.by !== "instance") {
        groupInfo = { by: q.by, groupCount: top.total };
      }
    }
    return { ...base, series, instances, ...groupInfo };
  }

  private async contributingInstances(f: Filter): Promise<string[]> {
    const params: unknown[] = [];
    const r = await this.pool.query<{ instance_id: string }>(
      `SELECT DISTINCT instance_id FROM ${f.rows(params)} WHERE instance_id <> ''
        ORDER BY instance_id LIMIT ${MAX_INSTANCES_LISTED}`,
      params,
    );
    return r.rows.map((x) => x.instance_id);
  }

  /** The groups with the most rows (at most `MAX_INSTANCE_SERIES`), and how many there are. */
  private async topGroups(
    f: Filter,
    by: string,
  ): Promise<{ values: string[]; total: number }> {
    const params: unknown[] = [];
    const rows = f.rows(params);
    const g = groupExpr(by, params);
    const r = await this.pool.query<{ g: string; total: string }>(
      `SELECT g, count(*) OVER () AS total FROM (
         SELECT ${g} AS g, sum(minutes) AS c FROM ${rows} GROUP BY 1) x
        ORDER BY c DESC, g LIMIT ${MAX_INSTANCE_SERIES}`,
      params,
    );
    return {
      values: r.rows.map((x) => x.g),
      total: Number(r.rows[0]?.total ?? 0),
    };
  }

  /** Counters and gauges: one SQL statement per request. */
  private async scalarSeries(
    entry: CatalogEntry,
    f: Filter,
    win: Window,
    aggregation: MetricAggregation,
    groups?: { by: string; values: string[] },
  ): Promise<MetricSeries[]> {
    const params: unknown[] = [];
    const rows = f.rows(params, {
      wholeHours: win.stepMs % HOUR_MS === 0,
      increases: entry.kind === "counter",
    });
    let groupFilter = "";
    let g = "''::text";
    if (groups !== undefined) {
      g = groupExpr(groups.by, params);
      params.push(groups.values);
      groupFilter = `WHERE ${g} = ANY($${params.length}::text[])`;
    }
    params.push(win.stepMs);
    const step = `$${params.length}::bigint`;
    const bucket = `((extract(epoch FROM minute)::bigint * 1000) / ${step}) * ${step}`;
    // `aggregation` and `merge` come from fixed enums, never from the request text.
    const across = { sum: "sum", avg: "avg", max: "max", min: "min" }[
      aggregation
    ];
    const perSeries =
      entry.kind === "counter"
        ? `
      s AS (
        SELECT ${bucket} AS bucket, service_name, environment, instance_id, series_key, ${g} AS g,
               sum(increase) / sum(seconds) AS v
          FROM ${rows} ${groupFilter}
         GROUP BY bucket, service_name, environment, instance_id, series_key, g),
      i AS (
        SELECT bucket, service_name, environment, instance_id, g, sum(v) AS v FROM s
         GROUP BY bucket, service_name, environment, instance_id, g)`
        : `
      r AS (
        SELECT ${bucket} AS bucket, service_name, environment, instance_id, series_key, ${g} AS g,
               CASE WHEN '${aggregation}' = 'max' THEN max(max_value)
                    WHEN '${aggregation}' = 'min' THEN min(min_value)
                    ELSE sum(sum_value) / NULLIF(sum(count_value), 0) END AS v
          FROM ${rows} ${groupFilter}
         GROUP BY bucket, service_name, environment, instance_id, series_key, g),
      i AS (
        SELECT bucket, service_name, environment, instance_id, g, ${entry.merge === "max" ? "max" : "sum"}(v) AS v
          FROM r GROUP BY bucket, service_name, environment, instance_id, g)`;
    const result = await this.pool.query<{
      bucket: string;
      g: string;
      v: number | null;
    }>(
      `WITH${perSeries}
       SELECT bucket, g, ${across}(v) AS v FROM i GROUP BY bucket, g`,
      params,
    );
    const index = new Map(win.timestamps.map((t, k) => [t, k]));
    const fresh = (): (number | null)[] =>
      new Array<number | null>(win.timestamps.length).fill(null);
    if (groups === undefined) {
      const values = fresh();
      for (const row of result.rows) {
        const k = index.get(Number(row.bucket));
        if (k !== undefined && row.v !== null) values[k] = row.v;
      }
      return [{ label: "all instances", values }];
    }
    const per = new Map<string, (number | null)[]>(
      groups.values.map((id) => [id, fresh()]),
    );
    for (const row of result.rows) {
      const k = index.get(Number(row.bucket));
      const values = per.get(row.g);
      if (k !== undefined && values !== undefined && row.v !== null)
        values[k] = row.v;
    }
    if (groups.by === "instance") {
      return groups.values.map((id) => ({
        label: id === "" ? "(no instance id)" : id,
        instanceId: id,
        values: per.get(id) as (number | null)[],
      }));
    }
    return groups.values.map((value) => ({
      label: value === "" ? "(none)" : value,
      group: value,
      values: per.get(value) as (number | null)[],
    }));
  }

  private async histogramSeries(
    f: Filter,
    win: Window,
  ): Promise<MetricSeries[]> {
    // From before the range, so that its first bucket has a predecessor.
    const params: unknown[] = [
      new Date(win.fromMs - win.stepMs - MAX_GAP_SECONDS * 1000),
      new Date(win.toMs),
      win.stepMs,
    ];
    // A cumulative row counts what it has more than the one before, so what the rows of a run add in a
    // step is its last row there less the last one of the step before: the others are not sent. A run
    // ends at a gap (the next one `begins` with a row that only the later ones are compared with) and
    // at a restart (whose rows count from 0). A delta row is its own increase.
    const near = `time_ns - before_ns BETWEEN 1 AND ${MAX_GAP_SECONDS * 1_000_000_000}`;
    const sql = `SELECT series::text AS series, run::text AS run, begins, temporality, minute,
              bounds::text AS bounds, buckets::text AS buckets
         FROM (SELECT *, count(*) FILTER (WHERE apart) OVER w AS run,
                      lead(apart) OVER w AS next_apart, lead(step) OVER w AS next_step
                 FROM (SELECT *, (${near}) IS NOT TRUE AS begins,
                              (${near} AND start_ns = before_start AND hist_count >= before_count) IS NOT TRUE AS apart
                         FROM (SELECT *, (extract(epoch FROM minute) * 1000)::bigint / $3::bigint AS step,
                                      lag(time_ns) OVER w AS before_ns, lag(start_ns) OVER w AS before_start,
                                      lag(hist_count) OVER w AS before_count
                                 FROM (SELECT hash_record_extended((service_name, environment, instance_id, series_key), 0) AS series,
                                              temporality, minute, start_ns, time_ns, bounds, buckets, hist_count
                                         FROM metric_minutes
                                        WHERE minute >= $1 AND minute < $2 AND ${f.conditions(params).join(" AND ")}) m
                               WINDOW w AS (PARTITION BY series ORDER BY minute)) a) b
               WINDOW w AS (PARTITION BY series ORDER BY minute)) c
        WHERE temporality = 'delta' OR begins OR next_apart IS NOT FALSE OR next_step <> step
        ORDER BY c.series, c.minute
        LIMIT ${MAX_HISTOGRAM_ROWS + 1}`;
    const client = await this.pool.connect();
    let result: pg.QueryResult<{
      series: string;
      run: string;
      begins: boolean;
      temporality: string;
      minute: Date;
      // The arrays as text: the driver's array parser is most of the time of a long range.
      bounds: string | null;
      buckets: string | null;
    }>;
    try {
      // The rows of a week are sorted with their arrays: on disk that is half of the time.
      await client.query("BEGIN; SET LOCAL work_mem = '32MB'");
      result = await client.query(sql, params);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
    if (result.rows.length > MAX_HISTOGRAM_ROWS) {
      throw new MetricsParamError(
        "The range holds too many histogram rows. Filter by service or instance, or use a shorter range.",
      );
    }
    // Increases per bucket, grouped by bounds (series with different bounds are not mixed).
    const byBounds = new Map<
      string,
      { bounds: number[]; total: number; sums: (number[] | undefined)[] }
    >();
    const index = new Map(win.timestamps.map((t, k) => [t, k]));
    type Row = (typeof result.rows)[number];
    let prev: (Omit<Row, "buckets"> & { buckets: number[] }) | undefined;
    for (const { buckets, ...rest } of result.rows) {
      const row = { ...rest, buckets: numbersOf(buckets) };
      const last = prev;
      prev = row;
      if (row.minute.getTime() < win.fromMs) continue;
      let inc: number[] | null = row.buckets;
      if (row.temporality !== "delta") {
        if (row.begins) inc = null;
        else if (last?.series === row.series && last.run === row.run) {
          const before = last.buckets;
          // A bucket that went down is a restart the other columns do not show.
          if (row.buckets.every((c, i) => c >= (before[i] ?? 0)))
            inc = row.buckets.map((c, i) => c - (before[i] ?? 0));
        }
      }
      if (inc === null || row.bounds === null) continue;
      const k = index.get(
        Math.floor(row.minute.getTime() / win.stepMs) * win.stepMs,
      );
      if (k === undefined) continue;
      let group = byBounds.get(row.bounds);
      if (group === undefined) {
        group = {
          bounds: numbersOf(row.bounds),
          total: 0,
          sums: new Array(win.timestamps.length),
        };
        byBounds.set(row.bounds, group);
      }
      let acc = group.sums[k];
      if (acc === undefined) {
        acc = new Array<number>(inc.length).fill(0);
        group.sums[k] = acc;
      }
      for (let i = 0; i < inc.length; i++) {
        acc[i] = (acc[i] ?? 0) + (inc[i] ?? 0);
        group.total += inc[i] ?? 0;
      }
    }
    let chosen:
      | { bounds: number[]; sums: (number[] | undefined)[] }
      | undefined;
    let best = -1;
    for (const g of byBounds.values()) {
      if (g.total > best) {
        best = g.total;
        chosen = g;
      }
    }
    return [
      { label: "p50", q: 0.5 },
      { label: "p95", q: 0.95 },
      { label: "p99", q: 0.99 },
    ].map(({ label, q }) => ({
      label,
      values: win.timestamps.map((_, k) => {
        const counts = chosen?.sums[k];
        return chosen === undefined || counts === undefined
          ? null
          : histogramQuantile(chosen.bounds, counts, q);
      }),
    }));
  }
}

/** The text of a `double precision[]` without nulls: `{1,2.5}`. A row of another kind has none. */
function numbersOf(array: string | null): number[] {
  return array === null || array === "{}"
    ? []
    : array.slice(1, -1).split(",").map(Number);
}

/** The rows of one series request: metric, service, environment, instance, attributes and the time range. */
class Filter {
  constructor(
    private readonly metric: string,
    private readonly q: SeriesQuery,
    private readonly win: Window,
    /** D-118: an application metric's served type and unit; other rows of the name are left out. */
    private readonly app?: CatalogEntry,
  ) {}

  /** A `FROM` item with the rows of the range, its parameters appended to `params` (`minuteRows`). */
  rows(
    params: unknown[],
    how: { wholeHours?: boolean; increases?: boolean } = {},
  ): string {
    return minuteRows(
      "metric_minutes",
      { fromMs: this.win.fromMs, toMs: this.win.toMs, ...how },
      this.conditions(params),
      adder(params),
    );
  }

  /** The conditions without the time range, their parameters appended to `params`. */
  conditions(params: unknown[]): string[] {
    const add = adder(params);
    const { service, environment, instance, attributes = [] } = this.q;
    const out = [
      `metric_name = ${add(this.metric)}`,
      // Service and environment through `scopeSql` (issue #28, D-101).
      ...scopeSql({ service, environment }, add),
    ];
    if (instance !== undefined) out.push(`instance_id = ${add(instance)}`);
    if (this.app !== undefined) {
      out.push(`kind = ${add(this.app.kind)}`, `unit = ${add(this.app.unit)}`);
    }
    for (const [key, value] of attributes) {
      out.push(`attributes ->> ${add(key)}::text = ${add(value)}`);
    }
    return out;
  }
}

/**
 * The group column of `by` (D-118): the instance, or the value of attribute `attr.<key>` (`''` when a
 * row has none), the key passed as a parameter appended to `params`.
 */
function groupExpr(by: string, params: unknown[]): string {
  if (by === "instance") return "instance_id";
  params.push(by.slice("attr.".length));
  return `coalesce(attributes ->> $${params.length}::text, '')`;
}
