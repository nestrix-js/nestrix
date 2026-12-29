/**
 * Reads of the minute rollups (`route_minutes`, `class_minutes`) summed in SQL (issue #29, D-107).
 *
 * A 30 day range holds 43,200 minute rows per route and service: shipping them to the process to
 * add up there is the cost of a long range, so the rows are summed per bucket (and route) by
 * PostgreSQL and only those sums come back. The latency histogram is summed with one `sum(hist[i])`
 * per bucket, which is an order of magnitude cheaper than unnesting every row's array (measured
 * in D-107). Every view that reads the rollups goes through here.
 */
import type { OverviewStatusMix, QuerySort } from "@nestrix-js/protocol";
import type pg from "pg";
import { estimateQuantile, HISTOGRAM_BUCKETS } from "../storage/histogram.js";
import { type MinuteTable, minuteRows } from "../storage/hours.js";
import { ROLLUP_KINDS } from "../storage/span-rollups.js";
import type { KindRow, RouteKinds, SpanFacts } from "./overview-compute.js";
import { MAX_EXAMPLES, type StatementRow } from "./queries-sql.js";
import { type Scope, scopeSql } from "./scope.js";
import { routeSql } from "./trace-filters.js";

/** `sum(hist[1]) AS h0, ...`: the histogram summed element by element ({@link histOf} reads it). */
const HIST_SUMS = Array.from(
  { length: HISTOGRAM_BUCKETS },
  (_, i) => `sum(hist[${i + 1}])::float8 AS h${i}`,
).join(", ");

function histOf(row: Record<string, unknown>): number[] {
  return Array.from({ length: HISTOGRAM_BUCKETS }, (_, i) =>
    Number(row[`h${i}`]),
  );
}

export interface RouteRollupRow {
  /** Start of the bucket, Unix ms. */
  bucketMs: number;
  method: string;
  route: string;
  count: number;
  errors: number;
  maxMs: number;
  hist: number[];
}

export interface RouteRollupQuery {
  /** Minutes with `fromMs <= minute <= toMs` are summed. */
  fromMs: number;
  toMs: number;
  /**
   * Width of a bucket in ms, counted from `originMs`; `0` puts the whole range in one bucket
   * (`bucketMs` of every row is then `fromMs`).
   */
  bucketMs: number;
  originMs?: number;
  /** Service and environment (issue #28, D-101); absent is every one. */
  scope?: Scope | undefined;
  method?: string | undefined;
  route?: string | undefined;
}

/** Placeholders for one statement. */
class Params {
  readonly values: unknown[] = [];
  /** An arrow function, so `params.add` can be passed on (`scopeSql`). */
  readonly add = (value: unknown): string => {
    this.values.push(value);
    return `$${this.values.length}`;
  };
}

/** `fromMs <= minute <= toMs`, and the scope. */
function rangeSql(
  q: { fromMs: number; toMs: number; scope?: Scope | undefined },
  p: Params,
): string[] {
  return [
    `minute >= ${p.add(new Date(q.fromMs))}`,
    `minute <= ${p.add(new Date(q.toMs))}`,
    ...scopeSql(q.scope ?? {}, p.add),
  ];
}

/** A `FROM` item with the rows of `table` in the range, whole hours as one row each (D-147). */
function rowsSql(
  table: MinuteTable,
  q: { fromMs: number; toMs: number; scope?: Scope | undefined },
  p: Params,
): string {
  return minuteRows(
    table,
    { fromMs: q.fromMs, toMs: q.toMs + 1 },
    scopeSql(q.scope ?? {}, p.add),
    p.add,
  );
}

/** The start of a row's bucket, Unix ms (see `RouteRollupQuery.bucketMs`). */
function bucketSql(
  q: { fromMs: number; bucketMs: number; originMs?: number },
  p: Params,
): string {
  if (q.bucketMs <= 0) return `${p.add(q.fromMs)}::float8`;
  const origin = `${p.add(q.originMs ?? 0)}::float8`;
  const width = `${p.add(q.bucketMs)}::float8`;
  // `date_part`, not `extract`: that one computes in `numeric`, a third of the time of a long range.
  return `(${origin} + floor((date_part('epoch', minute) * 1000 - ${origin}) / ${width}) * ${width})`;
}

/** Sums of `route_minutes` per (bucket, method, route). */
export async function routeRollups(
  db: pg.Pool | pg.PoolClient,
  q: RouteRollupQuery,
): Promise<RouteRollupRow[]> {
  const p = new Params();
  const where = rangeSql(q, p);
  if (q.method !== undefined) where.push(`method = ${p.add(q.method)}`);
  if (q.route !== undefined) where.push(`route = ${p.add(q.route)}`);
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${bucketSql(q, p)} AS b, method, route, sum(count)::float8 AS count, sum(errors)::float8 AS errors,
            max(max_ms) AS max_ms, ${HIST_SUMS}
       FROM route_minutes WHERE ${where.join(" AND ")}
      GROUP BY 1, 2, 3`,
    p.values,
  );
  return rows.map((r) => ({
    bucketMs: Number(r.b),
    method: String(r.method),
    route: String(r.route),
    count: Number(r.count),
    errors: Number(r.errors),
    maxMs: Number(r.max_ms),
    hist: histOf(r),
  }));
}

export interface ClassRollupRow {
  className: string;
  methodName: string;
  classKind: string;
  count: number;
  errors: number;
  totalMs: number;
  maxMs: number;
}

/** Sums of the methods' calls per (class, method, kind) over `fromMs <= minute <= toMs`. */
export async function classRollups(
  db: pg.Pool | pg.PoolClient,
  q: { fromMs: number; toMs: number; scope?: Scope | undefined },
): Promise<ClassRollupRow[]> {
  const p = new Params();
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT class_name, method_name, class_kind, sum(count)::float8 AS count,
            sum(errors)::float8 AS errors, sum(total_ms) AS total_ms, max(max_ms) AS max_ms
       FROM ${rowsSql("class_minutes", q, p)}
      GROUP BY 1, 2, 3`,
    p.values,
  );
  return rows.map((r) => ({
    className: String(r.class_name),
    methodName: String(r.method_name),
    classKind: String(r.class_kind),
    count: Number(r.count),
    errors: Number(r.errors),
    totalMs: Number(r.total_ms),
    maxMs: Number(r.max_ms),
  }));
}

// ---- rollups of the stored spans (D-136, src/storage/span-rollups.ts) ---------------------------

/** Minutes with `fromMs <= minute <= toMs`, of the scope. */
export interface RollupRange {
  fromMs: number;
  toMs: number;
  scope?: Scope | undefined;
}

/** Own time per call of the method spans, ms, by class and method (`class_own_minutes`). */
export async function classOwnTimes(
  db: pg.Pool,
  q: RollupRange,
): Promise<Map<string, Map<string, number>>> {
  const p = new Params();
  const { rows } = await db.query<{
    class_name: string;
    method_name: string;
    own_avg_ms: number;
  }>(
    `SELECT class_name, method_name, sum(own_ms) / sum(calls) AS own_avg_ms
       FROM ${rowsSql("class_own_minutes", q, p)}
      GROUP BY 1, 2 HAVING sum(calls) > 0`,
    p.values,
  );
  const out = new Map<string, Map<string, number>>();
  for (const r of rows) {
    let methods = out.get(r.class_name);
    if (methods === undefined) {
      methods = new Map();
      out.set(r.class_name, methods);
    }
    methods.set(r.method_name, r.own_avg_ms);
  }
  return out;
}

export interface CallRollupRow {
  bucketMs: number;
  service: string;
  /** The traced service called; `null` for a target. */
  toService: string | null;
  /** What `targetOf` (targets.ts) reads. */
  target: Record<string, unknown>;
  calls: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  /** The trace of the slowest call. */
  example: string;
  hist: number[];
}

/**
 * Sums of `call_minutes` per bucket, caller, and target or service called: the targets called from
 * the scope, and with `services` the calls between two services one of which is in the scope.
 */
export async function callRollups(
  db: pg.Pool,
  q: RollupRange & { bucketMs: number; services?: boolean },
): Promise<CallRollupRow[]> {
  const p = new Params();
  const range = rangeSql({ fromMs: q.fromMs, toMs: q.toMs }, p);
  const caller = scopeSql(q.scope ?? {}, p.add).join(" AND ") || "true";
  const callee = () =>
    scopeSql(q.scope ?? {}, p.add, "", {
      service: "to_service",
      environment: "to_environment",
    }).join(" AND ") || "true";
  // The example of the slowest call: as the largest text of its time (16 characters) and its trace,
  // because an ordered aggregate sorts all rows, through the disk.
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${bucketSql(q, p)} AS b, service_name, to_service, target, sum(calls)::float8 AS calls,
            sum(errors)::float8 AS errors, sum(total_ms) AS total_ms, max(max_ms) AS max_ms,
            substr(max(to_char(max_ms, 'FM000000000000.000') || example COLLATE "C"), 17) AS example, ${HIST_SUMS}
       FROM call_minutes
      WHERE ${range.join(" AND ")}
        AND CASE WHEN to_service IS NULL THEN ${caller} ELSE ${q.services === true ? `(${caller} OR ${callee()})` : "false"} END
      GROUP BY 1, 2, 3, 4 HAVING sum(calls) > 0`,
    p.values,
  );
  return rows.map((r) => ({
    bucketMs: Number(r.b),
    service: String(r.service_name),
    toService: r.to_service as string | null,
    target: (r.target ?? {}) as Record<string, unknown>,
    calls: Number(r.calls),
    errors: Number(r.errors),
    totalMs: Number(r.total_ms),
    maxMs: Number(r.max_ms),
    example: String(r.example),
    hist: histOf(r),
  }));
}

const KIND_SUMS = ROLLUP_KINDS.map((k) => `sum(${k}_ms) AS ${k}_ms`).join(", ");
/** Facts that `timeKeyOf` counts under each kind. */
const KIND_FACTS: Record<(typeof ROLLUP_KINDS)[number], Partial<SpanFacts>> = {
  db: { dbSystem: "sql" },
  http: { kind: "client", http: true },
  redis: { dbSystem: "redis" },
  messaging: { messaging: true },
  app: { nest: true },
  other: {},
};
const kindRowsOf = (row: Record<string, unknown>): KindRow[] =>
  ROLLUP_KINDS.map((k) => ({
    facts: {
      kind: "internal",
      dbSystem: undefined,
      messaging: false,
      http: false,
      nest: false,
      ...KIND_FACTS[k],
    },
    ms: Number(row[`${k}_ms`]),
  })).filter((r) => r.ms > 0);

/** Own time of the spans by what it was spent on (`kind_minutes`). */
export async function kindRollups(
  db: pg.Pool,
  q: RollupRange,
): Promise<KindRow[]> {
  const p = new Params();
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${KIND_SUMS} FROM kind_minutes WHERE ${rangeSql(q, p).join(" AND ")}`,
    p.values,
  );
  return kindRowsOf(rows[0] ?? {});
}

export interface TraceRollups {
  /** The outcomes of all traces. */
  status: OverviewStatusMix;
  /** The HTTP requests, with the own time of all their spans. */
  routes: RouteKinds[];
}

/** Traces by the names and outcome of their root (`trace_minutes`). */
export async function traceRollups(
  db: pg.Pool,
  q: RollupRange,
): Promise<TraceRollups> {
  const p = new Params();
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT method, route, sum(traces)::float8 AS traces, sum(server_errors)::float8 AS server_errors,
            sum(client_errors)::float8 AS client_errors, sum(redirects)::float8 AS redirects, ${KIND_SUMS}
       FROM trace_minutes WHERE ${rangeSql(q, p).join(" AND ")}
      GROUP BY 1, 2 HAVING sum(traces) > 0`,
    p.values,
  );
  const sum = (column: string) =>
    rows.reduce((n, r) => n + Number(r[column]), 0);
  const [serverError, clientError, redirect] = [
    sum("server_errors"),
    sum("client_errors"),
    sum("redirects"),
  ];
  return {
    status: {
      ok: Math.max(0, sum("traces") - serverError - clientError - redirect),
      redirect,
      clientError,
      serverError,
    },
    routes: rows
      .filter((r) => r.method !== null)
      .map((r) => ({
        method: String(r.method),
        route: String(r.route),
        traces: Number(r.traces),
        kinds: kindRowsOf(r),
      })),
  };
}

export interface ReleaseRequests {
  /** `null`: the traces without a release. */
  release: string | null;
  /** HTTP requests (to `route`, when given). */
  requests: number;
  /** When the first trace of the range started, Unix ms. */
  firstMs: number;
}

/**
 * The requests of each release between `from` and `to`: from `trace_minutes` (in whole minutes)
 * with `stored`, else from every trace of the range.
 */
export async function releaseRequests(
  db: pg.Pool,
  q: {
    from: Date;
    to: Date;
    scope: Scope;
    route: string | undefined;
    stored: boolean;
  },
): Promise<ReleaseRequests[]> {
  const p = new Params();
  const from = `${p.add(q.from)}::timestamptz`;
  const to = p.add(q.to);
  const scope = scopeSql(q.scope, p.add)
    .map((c) => `AND ${c}`)
    .join(" ");
  const { rows } = await db.query<{
    release: string | null;
    n: number;
    first_ms: string;
  }>(
    q.stored
      ? `SELECT r.release, r.n, (extract(epoch FROM coalesce(
                (SELECT min(start_time) FROM traces
                  WHERE release IS NOT DISTINCT FROM r.release AND start_time >= greatest(r.minute, ${from})
                    AND start_time < r.minute + interval '1 minute' ${scope}),
                r.minute)) * 1000)::bigint::text AS first_ms
           FROM (SELECT release, min(minute) AS minute,
                        coalesce(sum(traces) FILTER (WHERE method IS NOT NULL ${q.route === undefined ? "" : `AND route = ${p.add(q.route)}`}), 0)::int AS n
                   FROM trace_minutes
                  WHERE traces > 0 AND minute >= date_trunc('minute', ${from}) AND minute <= ${to} ${scope}
                  GROUP BY release) r`
      : `SELECT release, (extract(epoch FROM min(start_time)) * 1000)::bigint::text AS first_ms,
                count(*) FILTER (WHERE trace_type = 'http' ${q.route === undefined ? "" : `AND ${routeSql(q.route, p.add)}`})::int AS n
           FROM traces
          WHERE start_time >= ${from} AND start_time <= ${to} ${scope}
          GROUP BY release`,
    p.values,
  );
  return rows.map((r) => ({
    release: r.release,
    requests: r.n,
    firstMs: Number(r.first_ms),
  }));
}

const STATEMENT_ORDER = {
  total: "total_ns",
  count: "n",
  p95: "p95_ns",
  max: "max_ns",
} as const satisfies Record<QuerySort, keyof StatementRow>;

/**
 * The first `limit` statements by `sort`, from `statement_minutes` (D-144): the same rows as
 * `queriesSql` reads from the spans, except that p95 is estimated from the histograms.
 * `truncated`: a minute had more statements than are kept, so some are missing.
 */
export async function statementRollups(
  db: pg.Pool,
  q: RollupRange & { sort: QuerySort; limit: number },
): Promise<StatementRow[]> {
  const p = new Params();
  const { rows: sums } = await db.query<Record<string, unknown>>(
    `SELECT key, sum(calls)::float8 AS n, sum(errors)::float8 AS errors, sum(total_ms) * 1e6 AS total_ns,
            max(max_ms) AS max_ms, sum(traces)::float8 AS traces, sum(repeated)::float8 AS repeated, ${HIST_SUMS}
       FROM statement_minutes WHERE ${rangeSql(q, p).join(" AND ")}
      GROUP BY key HAVING sum(calls) > 0`,
    p.values,
  );
  const truncated = sums.some((r) => r.key === "0");
  const by = STATEMENT_ORDER[q.sort];
  const top = sums
    .filter((r) => r.key !== "0")
    .map((r) => {
      const n = Number(r.n);
      const maxMs = Number(r.max_ms);
      return {
        key: String(r.key),
        n,
        errors: Number(r.errors),
        total_ns: Number(r.total_ns),
        max_ns: maxMs * 1e6,
        p95_ns: estimateQuantile(histOf(r), n, 0.95, maxMs) * 1e6,
        traces: Number(r.traces),
        repeated: Number(r.repeated),
      };
    })
    .sort((a, b) => b[by] - a[by] || (a.key < b.key ? -1 : 1))
    .slice(0, q.limit);
  const d = new Params();
  const where = rangeSql(q, d).join(" AND ");
  const { rows: details } = await db.query<
    Pick<
      StatementRow,
      | "stmt"
      | "sys"
      | "examples"
      | "rep_trace"
      | "rep_times"
      | "rep_name"
      | "rep_method"
      | "rep_route"
    > & { key: string }
  >(
    `WITH m AS MATERIALIZED (
       SELECT key, minute, max_ms, example, repeated_times, repeated_in
         FROM statement_minutes WHERE ${where} AND key = ANY(${d.add(top.map((t) => t.key))}::bigint[])
     ), slowest AS (
       SELECT key, (array_agg(example ORDER BY ms DESC, example))[1:${MAX_EXAMPLES}] AS examples
         FROM (SELECT key, example, max(max_ms) AS ms FROM m GROUP BY key, example) e GROUP BY key
     ), rep AS MATERIALIZED (
       SELECT DISTINCT ON (key) key, repeated_in, repeated_times FROM m WHERE repeated_in IS NOT NULL
        ORDER BY key, repeated_times DESC, minute DESC, repeated_in
     )
     SELECT key, x.statement AS stmt, x.system AS sys, examples, repeated_in AS rep_trace, repeated_times AS rep_times,
            t.name AS rep_name, t.http_method AS rep_method, t.http_route AS rep_route
       FROM slowest CROSS JOIN LATERAL (
              SELECT statement, system FROM statement_texts s WHERE s.key = slowest.key LIMIT 1) x
       LEFT JOIN rep USING (key) LEFT JOIN traces t ON t.trace_id = repeated_in`,
    d.values,
  );
  const detailOf = new Map(details.map((r) => [r.key, r]));
  return top.flatMap(({ key, ...sum }) => {
    const detail = detailOf.get(key);
    return detail === undefined ? [] : [{ ...sum, ...detail, truncated }];
  });
}
