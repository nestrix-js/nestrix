/**
 * Reads of the minute rollups (`route_minutes`, `class_minutes`) summed in SQL (issue #29, D-107).
 *
 * A 30 day range holds 43,200 minute rows per route and service: shipping them to the process to
 * add up there is the cost of a long range, so the rows are summed per bucket (and route) by
 * PostgreSQL and only those sums come back. The latency histogram is summed with one `sum(hist[i])`
 * per bucket, which is an order of magnitude cheaper than unnesting every row's array (measured
 * in D-107). Every view that reads the rollups goes through here.
 */
import type { OverviewStatusMix } from "@nestrix-js/protocol";
import type pg from "pg";
import { HISTOGRAM_BUCKETS } from "../storage/histogram.js";
import { ROLLUP_KINDS } from "../storage/span-rollups.js";
import type { KindRow, RouteKinds, SpanFacts } from "./overview-compute.js";
import { type Scope, scopeSql } from "./scope.js";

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

/** Sums of `class_minutes` per (class, method, kind) over `fromMs <= minute <= toMs`. */
export async function classRollups(
  db: pg.Pool | pg.PoolClient,
  q: { fromMs: number; toMs: number; scope?: Scope | undefined },
): Promise<ClassRollupRow[]> {
  const p = new Params();
  const where = rangeSql(q, p);
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT class_name, method_name, class_kind, sum(count)::float8 AS count,
            sum(errors)::float8 AS errors, sum(total_ms) AS total_ms, max(max_ms) AS max_ms
       FROM class_minutes WHERE ${where.join(" AND ")}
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
       FROM class_own_minutes WHERE ${rangeSql(q, p).join(" AND ")}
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
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT ${bucketSql(q, p)} AS b, service_name, to_service, target, sum(calls)::float8 AS calls,
            sum(errors)::float8 AS errors, sum(total_ms) AS total_ms, max(max_ms) AS max_ms,
            (array_agg(example ORDER BY max_ms DESC))[1] AS example, ${HIST_SUMS}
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
  const route = (column: string) =>
    q.route === undefined ? "" : `AND ${column} = ${p.add(q.route)}`;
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
                        coalesce(sum(traces) FILTER (WHERE method IS NOT NULL ${route("route")}), 0)::int AS n
                   FROM trace_minutes
                  WHERE traces > 0 AND minute >= date_trunc('minute', ${from}) AND minute <= ${to} ${scope}
                  GROUP BY release) r`
      : `SELECT release, (extract(epoch FROM min(start_time)) * 1000)::bigint::text AS first_ms,
                count(*) FILTER (WHERE trace_type = 'http' ${route("http_route")})::int AS n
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
