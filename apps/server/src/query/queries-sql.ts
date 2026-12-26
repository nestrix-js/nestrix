/**
 * The SQL of `GET api/v1/queries` (P9-03): database and cache client spans grouped by sanitised
 * statement and system over a `start_time` window. Pure: returns text and parameters, so a unit
 * test can check it without a database. Only whitelisted names reach the text; values are
 * parameters.
 */
import type { QuerySort } from "@nestrix-js/protocol";
import { adder, type Scope, scopeSql } from "./scope.js";

/** A statement that ran this many times in a row in one trace is an N+1 candidate. */
export const REPEAT_THRESHOLD = 3;
/**
 * Calls with a longer pause between them are not one loop: a timer that fires every few seconds, or
 * a poll, stays in one trace (D-130).
 */
export const RUN_PAUSE_MS = 1000;
/** Example trace ids per statement. */
export const MAX_EXAMPLES = 3;
/** Client spans one query reads: the newest this many of the range (a longer range is `truncated`). */
export const MAX_QUERY_SPANS = 200_000;

const ORDER: Record<QuerySort, string> = {
  total: "total_ns",
  count: "n",
  p95: "p95_ns",
  max: "max_ns",
};

export interface QueriesSql {
  text: string;
  values: unknown[];
}

export function queriesSql(opts: {
  from: Date;
  to: Date;
  /** Service and environment (D-101). */
  scope: Scope;
  sort: QuerySort;
  limit: number;
}): QueriesSql {
  const values: unknown[] = [opts.from, opts.to];
  const where = [
    "s.kind = 'client'",
    "s.start_time >= $1",
    "s.start_time <= $2",
    "s.attributes->>'db.query.text' IS NOT NULL",
    "COALESCE(s.attributes->>'db.system.name', s.attributes->>'db.system') IS NOT NULL",
  ];
  where.push(...scopeSql(opts.scope, adder(values), "s"));
  values.push(opts.limit);
  const limit = `$${values.length}`;
  const text = `WITH q_all AS MATERIALIZED (
  SELECT s.start_time, s.trace_id, s.attributes->>'db.query.text' AS stmt,
         COALESCE(s.attributes->>'db.system.name', s.attributes->>'db.system') AS sys,
         s.duration_ns, s.status_code
    FROM spans s
   WHERE ${where.join(" AND ")}
   ORDER BY s.start_time DESC
   LIMIT ${MAX_QUERY_SPANS + 1}
),
q AS (
  SELECT * FROM q_all ORDER BY start_time DESC LIMIT ${MAX_QUERY_SPANS}
),
agg AS (
  SELECT stmt, sys, count(*)::int AS n, sum(duration_ns)::float8 AS total_ns,
         max(duration_ns)::float8 AS max_ns,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ns)::float8 AS p95_ns,
         count(*) FILTER (WHERE status_code = 'error')::int AS errors
    FROM q GROUP BY stmt, sys
),
per_trace AS (
  SELECT stmt, sys, trace_id, count(*) AS c, max(duration_ns) AS mx,
         min(start_time) AS first_at
    FROM q GROUP BY stmt, sys, trace_id
),
-- When the calls before each one ended, where there are enough calls to be a loop.
calls AS (
  SELECT stmt, sys, trace_id, start_time,
         max(start_time + duration_ns / 1000.0 * interval '1 microsecond') OVER (
           PARTITION BY stmt, sys, trace_id ORDER BY start_time
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_end
    FROM q JOIN per_trace USING (stmt, sys, trace_id)
   WHERE c >= ${REPEAT_THRESHOLD}
),
runs AS (
  SELECT stmt, sys, trace_id,
         count(*) FILTER (WHERE start_time >= prev_end + interval '${RUN_PAUSE_MS} milliseconds')
           OVER (PARTITION BY stmt, sys, trace_id ORDER BY start_time
                 ROWS UNBOUNDED PRECEDING) AS run
    FROM calls
),
-- The most calls in a row, per trace.
loops AS (
  SELECT stmt, sys, trace_id, max(n)::int AS times
    FROM (SELECT stmt, sys, trace_id, count(*) AS n
            FROM runs GROUP BY stmt, sys, trace_id, run) r
   GROUP BY stmt, sys, trace_id
  HAVING max(n) >= ${REPEAT_THRESHOLD}
),
tr AS (
  SELECT stmt, sys, count(*)::int AS traces, count(times)::int AS repeated,
         (array_agg(trace_id ORDER BY mx DESC, trace_id))[1:${MAX_EXAMPLES}] AS examples
    FROM per_trace LEFT JOIN loops USING (stmt, sys, trace_id) GROUP BY stmt, sys
),
-- The trace that repeated each statement the most; of equals, the one that ran it last.
rep AS (
  SELECT DISTINCT ON (stmt, sys) stmt, sys, trace_id, times
    FROM loops JOIN per_trace USING (stmt, sys, trace_id)
   ORDER BY stmt, sys, times DESC, first_at DESC, trace_id
)
SELECT agg.stmt, agg.sys, agg.n, agg.total_ns, agg.max_ns, agg.p95_ns, agg.errors,
       tr.traces, tr.repeated, tr.examples,
       (SELECT count(*) FROM q_all) > ${MAX_QUERY_SPANS} AS truncated,
       rep.trace_id AS rep_trace, rep.times AS rep_times,
       t.name AS rep_name, t.http_method AS rep_method, t.http_route AS rep_route
  FROM agg JOIN tr ON tr.stmt = agg.stmt AND tr.sys = agg.sys
  LEFT JOIN rep ON rep.stmt = agg.stmt AND rep.sys = agg.sys
  LEFT JOIN traces t ON t.trace_id = rep.trace_id
 ORDER BY agg.${ORDER[opts.sort]} DESC, agg.stmt, agg.sys
 LIMIT ${limit}`;
  return { text, values };
}
