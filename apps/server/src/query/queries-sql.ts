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

/** Of a span `s`: its statement, the system it ran on, and one number for the two. */
export const STATEMENT_SQL = "s.attributes->>'db.query.text'";
export const SYSTEM_SQL =
  "COALESCE(s.attributes->>'db.system.name', s.attributes->>'db.system')";
export const STATEMENT_KEY_SQL = `hashtextextended(${STATEMENT_SQL}, hashtext(${SYSTEM_SQL}))`;
/** The spans that are calls of a statement. */
export const IS_STATEMENT_SQL = `s.kind = 'client' AND ${STATEMENT_SQL} IS NOT NULL AND ${SYSTEM_SQL} IS NOT NULL`;

/** One statement as `queriesSql` and `statementRollups` read it. */
export interface StatementRow {
  stmt: string;
  sys: string;
  n: number;
  total_ns: number;
  max_ns: number;
  p95_ns: number;
  errors: number;
  traces: number;
  repeated: number;
  examples: string[];
  truncated: boolean;
  rep_trace: string | null;
  rep_times: number | null;
  rep_name: string | null;
  rep_method: string | null;
  rep_route: string | null;
}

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
  const where = [IS_STATEMENT_SQL, "s.start_time >= $1", "s.start_time <= $2"];
  where.push(...scopeSql(opts.scope, adder(values), "s"));
  values.push(opts.limit);
  const limit = `$${values.length}`;
  // Sorted and grouped by a number for (statement, system), and the texts read for the rows that
  // are shown: with 200,000 whole statements every step went through the disk.
  const text = `WITH q_all AS MATERIALIZED (
  SELECT s.start_time, s.trace_id, s.span_id, s.duration_ns,
         s.status_code = 'error' AS failed, ${STATEMENT_KEY_SQL} AS k
    FROM spans s
   WHERE ${where.join(" AND ")}
   ORDER BY s.start_time DESC
   LIMIT ${MAX_QUERY_SPANS + 1}
),
q AS (
  SELECT * FROM q_all ORDER BY start_time DESC LIMIT ${MAX_QUERY_SPANS}
),
agg AS (
  SELECT k, count(*)::int AS n, sum(duration_ns)::float8 AS total_ns,
         max(duration_ns)::float8 AS max_ns,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ns)::float8 AS p95_ns,
         count(*) FILTER (WHERE failed)::int AS errors,
         -- The first row of the group, for its text: none of the three is ever null.
         any_value(start_time) AS at, any_value(trace_id) AS trace_id, any_value(span_id) AS span_id
    FROM q GROUP BY k ORDER BY ${ORDER[opts.sort]} DESC, k LIMIT ${limit}
),
per_trace AS MATERIALIZED (
  SELECT k, trace_id, count(*) AS c, max(duration_ns) AS mx, min(start_time) AS first_at
    FROM q WHERE k IN (SELECT k FROM agg) GROUP BY k, trace_id
),
-- When the calls before each one ended, where there are enough calls to be a loop.
calls AS (
  SELECT k, trace_id, start_time,
         max(start_time + duration_ns / 1000.0 * interval '1 microsecond') OVER (
           PARTITION BY k, trace_id ORDER BY start_time
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_end
    FROM q JOIN per_trace USING (k, trace_id)
   WHERE c >= ${REPEAT_THRESHOLD}
),
runs AS (
  SELECT k, trace_id,
         count(*) FILTER (WHERE start_time >= prev_end + interval '${RUN_PAUSE_MS} milliseconds')
           OVER (PARTITION BY k, trace_id ORDER BY start_time
                 ROWS UNBOUNDED PRECEDING) AS run
    FROM calls
),
-- The most calls in a row, per trace.
loops AS (
  SELECT k, trace_id, max(n)::int AS times
    FROM (SELECT k, trace_id, count(*) AS n FROM runs GROUP BY k, trace_id, run) r
   GROUP BY k, trace_id
  HAVING max(n) >= ${REPEAT_THRESHOLD}
),
tr AS MATERIALIZED (
  SELECT k, count(*)::int AS traces,
         (array_agg(trace_id ORDER BY mx DESC, trace_id))[1:${MAX_EXAMPLES}] AS examples
    FROM per_trace GROUP BY k
),
-- The trace that repeated each statement the most; of equals, the one that ran it last.
rep AS MATERIALIZED (
  SELECT DISTINCT ON (k) k, trace_id, times, count(*) OVER (PARTITION BY k)::int AS repeated
    FROM loops JOIN per_trace USING (k, trace_id)
   ORDER BY k, times DESC, first_at DESC, trace_id
)
SELECT ${STATEMENT_SQL} AS stmt, ${SYSTEM_SQL} AS sys, agg.n, agg.total_ns, agg.max_ns, agg.p95_ns, agg.errors,
       tr.traces, coalesce(rep.repeated, 0) AS repeated, tr.examples,
       (SELECT count(*) FROM q_all) > ${MAX_QUERY_SPANS} AS truncated,
       rep.trace_id AS rep_trace, rep.times AS rep_times,
       t.name AS rep_name, t.http_method AS rep_method, t.http_route AS rep_route
  FROM agg JOIN tr USING (k)
  JOIN spans s ON s.start_time = agg.at AND s.trace_id = agg.trace_id AND s.span_id = agg.span_id
  LEFT JOIN rep USING (k)
  LEFT JOIN traces t ON t.trace_id = rep.trace_id
 ORDER BY agg.${ORDER[opts.sort]} DESC, stmt, sys`;
  return { text, values };
}
