/**
 * The rollups behind the Overview, Map, Dependencies and Classes pages (D-136, migration 0027),
 * kept from the stored spans beside ingest, by PostgreSQL: the writer's process does no work for
 * them.
 *
 * What a trace adds to them can change when more of its spans arrive: a child makes its parent's
 * own time smaller, a server span turns a call to a host into a call to a service, an earlier span
 * becomes the root. So the unit of work is a trace. When a stored trace gets spans, what it added
 * before is taken away and what it adds now is added, in one statement ({@link ROLL_UP}), from its
 * spans before and after.
 *
 * `rollup_state` says exactly what is in the tables: the spans with an `ingest_seq` up to `seq` of
 * the traces with a `traces.seq` from `from_trace`. A step changes the tables and that row in one
 * transaction, under `ROLLUP_LOCK`, so a crash repeats a step and counts nothing twice, and several
 * server instances take turns. Two kinds of step:
 *
 * - *New spans.* A trigger on `traces` queues every trace that got spans (`rollup_queue`), whatever
 *   release wrote them. `ingest_seq` is committed in order (D-114), so a queue row that is visible
 *   means all spans up to its `seq` are.
 * - *Older traces*, once, after an upgrade: from the newest to the oldest, `from_trace` going down
 *   to 0. Spans that such a trace gets meanwhile wait for it.
 *
 * A step runs every few seconds, and before a page is read ({@link SpanRollups.fresh}), so a page
 * shows what was just stored.
 *
 * A large trace that still grows long after it began (a timer started in a job adds to that job's
 * trace for as long as the app runs) would be read whole every few seconds. Its spans wait in the
 * queue instead, in a row at or below `rollup_state.seq`: the trace's spans up to the row's `seq` are
 * in, the later ones are not. Each run of the timer takes those that waited longest, a bounded number
 * of spans: they are up to a few minutes late, and no page waits for them (D-145).
 *
 * `error_occurrences` (D-138, migration 0029) is kept here too, in steps of its own: the error
 * occurrences with what the lists show of them, one narrow row each. A trace with an error that got
 * spans is queued by the same trigger, and its rows are replaced; those stored before are copied
 * once, from the newest to the oldest. A repeated step changes nothing.
 *
 * `statement_minutes` (D-144, migration 0030) works like the first four, with a queue, a state row
 * and a lock of its own ({@link TraceRollup}), so it can be filled on a database whose other
 * rollups are complete.
 *
 * The hours of the methods and the metrics (D-147, `hours.ts`) are added up here too, one a run, once
 * an hour is over.
 */
import type { Pool, PoolClient } from "pg";
import { occurrenceSql, occurrencesSql } from "../query/error-sql.js";
import {
  IS_STATEMENT_SQL,
  REPEAT_THRESHOLD,
  RUN_PAUSE_MS,
  STATEMENT_KEY_SQL,
  STATEMENT_SQL,
  SYSTEM_SQL,
} from "../query/queries-sql.js";
import { HISTOGRAM_BUCKETS, HISTOGRAM_UPPER_BOUNDS_MS } from "./histogram.js";
import { addUpHour, type MinuteTable } from "./hours.js";
import {
  ADVISORY_CLASS,
  FACTS_LOCK,
  HOURS_LOCK,
  OCCURRENCES_LOCK,
  ROLLUP_LOCK,
  STATEMENTS_LOCK,
  TRACES_LOCK,
} from "./locks.js";
import { DAY_MS, type PartitionManager, utcDay } from "./partitions.js";

/** What own time is spent on: a `<name>_ms` column each in `kind_minutes` and `trace_minutes`. */
export const ROLLUP_KINDS = [
  "db",
  "http",
  "redis",
  "messaging",
  "app",
  "other",
] as const;

/** Traces in one step, and about the most spans in one statement (a larger trace goes alone). */
const STEP_TRACES = 5_000;
const STATEMENT_SPANS = 60_000;
/** Traces, or errors, stored before an upgrade in one step: short, so pages get their turn. */
const OLDER_TRACES = 1_000;
/** A trace with more spans than this, this long after it began, waits its turn ({@link SpanRollups.growing}). */
export const GROWN_SPANS = 500;
const GROWN_AGE_MS = 10 * 60_000;
/** About the most spans of such traces in one run (a larger trace goes alone). */
const GROWN_RUN_SPANS = 5_000;
/** Targets per minute, service and environment; the calls to others are counted under `{}`. */
export const MAX_MINUTE_TARGETS = 200;
/** Statements per minute, service and environment; the calls of others are counted under key 0. */
export const MAX_MINUTE_STATEMENTS = 500;
/** The longest attribute value kept in a target. */
const MAX_VALUE = 256;
/** An hour is added up this long after it began: most of what comes late has come by then. */
const HOUR_OVER_MS = 70 * 60_000;
/** Pages poll every 2 to 15 s: this long after the last read nobody looks at them. */
const WATCHED_MS = 20_000;
/** `from_trace` before the first step: no trace is in the rollups. */
const NONE = "9223372036854775807";

/** The rule of `timeKeyOf` (query/overview-compute.ts) on a `spans` row `s`. */
const KIND = `CASE
        WHEN lower(coalesce(s.attributes->>'db.system.name', s.attributes->>'db.system')) IN ('redis', 'valkey', 'memcached') THEN 'redis'
        WHEN coalesce(s.attributes->>'db.system.name', s.attributes->>'db.system') <> '' THEN 'db'
        WHEN s.kind IN ('producer', 'consumer') OR s.attributes ? 'messaging.system' THEN 'messaging'
        WHEN s.kind = 'client' AND s.attributes ?| array['http.request.method', 'http.method', 'url.full'] THEN 'http'
        WHEN s.class_name IS NOT NULL OR s.attributes ? 'nestrix.component' THEN 'app'
        ELSE 'other' END`;

/** Between the values of {@link TARGET}. A value that has it (none should) ends there. */
const SEPARATOR = "E'\\x1f'";
const value = (key: string) =>
  `split_part(left(s.attributes->>'${key}', ${MAX_VALUE}), ${SEPARATOR}, 1)`;
const joined = (values: readonly string[]) =>
  `concat(${values.join(`, ${SEPARATOR}, `)})`;
const DATABASE_KEYS = ["db.namespace", "db.name"];
const MESSAGING_KEYS = ["messaging.system", "messaging.destination.name"];
/** The attributes `targetOf` (query/targets.ts) reads, in the order {@link TARGET} joins them. */
const TARGET_KEYS = [
  "db.system.name",
  "db.system",
  "server.address",
  "server.port",
  ...DATABASE_KEYS,
  ...MESSAGING_KEYS,
  "http.request.method",
  "url.full",
];
/**
 * What `targetOf` needs of a call, as one text to group by (a `jsonb` costs several times more to
 * make and to compare): of a URL its host, of an HTTP method that it is there, of a database call
 * nothing more.
 */
const TARGET = joined([
  ...TARGET_KEYS.slice(0, 4).map(value),
  `CASE WHEN concat(s.attributes->>'db.system.name', s.attributes->>'db.system') <> ''
              THEN ${joined([...DATABASE_KEYS.map(value), "''", "''", "''", "''"])}
              ELSE ${joined([
                "''",
                "''",
                ...MESSAGING_KEYS.map(value),
                "CASE WHEN s.attributes->>'http.request.method' <> '' OR s.attributes->>'http.method' <> '' THEN '*' END",
                `left(substring(s.attributes->>'url.full' from '^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*'), ${MAX_VALUE})`,
              ])} END`,
]);
/** {@link TARGET} as the attributes it was made of. */
const TARGET_JSON = `jsonb_strip_nulls(jsonb_build_object(${TARGET_KEYS.map(
  (key, i) =>
    `'${key}', nullif(split_part(target, ${SEPARATOR}, ${i + 1}), '')`,
).join(", ")}))`;

const buckets = (f: (i: number) => string) =>
  Array.from({ length: HISTOGRAM_BUCKETS }, (_, i) => f(i)).join(", ");
/** `ms` is in bucket `i` of the latency histogram (`bucketIndex`). */
const inBucket = (i: number) =>
  [
    ...(i === 0 ? [] : [`p.ms > ${HISTOGRAM_UPPER_BOUNDS_MS[i - 1]}`]),
    ...(i === HISTOGRAM_BUCKETS - 1
      ? []
      : [`p.ms <= ${HISTOGRAM_UPPER_BOUNDS_MS[i]}`]),
  ].join(" AND ");
const kinds = (f: (column: string, kind: string) => string) =>
  ROLLUP_KINDS.map((k) => f(`${k}_ms`, k)).join(", ");
const added = (table: string, columns: readonly string[]) =>
  columns.map((c) => `${c} = ${table}.${c} + EXCLUDED.${c}`).join(", ");
const KIND_COLUMNS = ROLLUP_KINDS.map((k) => `${k}_ms`);
const CALL_KEY = (row: string) =>
  `hashtextextended(jsonb_build_array(${["service_name", "environment", "to_service", "to_environment", "target"].map((c) => row + c).join(", ")})::text, 0)`;
const OUTCOMES = ["traces", "server_errors", "client_errors", "redirects"];

/**
 * Replaces what the traces `$1` (created at `$2`) added from their spans up to `ingest_seq` `$3` (one
 * per trace) by what they add from those up to `$4`. `$5`: the start of the oldest day kept.
 *
 * `state` has the spans of both, the first with sign -1 (only of a trace that had spans). A trace's
 * spans are looked for from a day before it was created, a bound that never changes, so what is
 * taken away is what was added.
 *
 * Only what new spans can change goes through it: they, their parents and children, and the calls
 * between services. The others would be taken away and added again unchanged, and a timer started in
 * a job adds to that job's trace for as long as the app runs (D-145).
 */
const ROLL_UP = `
WITH span AS MATERIALIZED (
  SELECT i.position, x.* FROM unnest($1::text[], $2::timestamptz[], $3::bigint[]) WITH ORDINALITY AS i (trace_id, created, before, position)
   CROSS JOIN LATERAL (
     SELECT s.trace_id, s.span_id, s.parent_span_id, s.start_time, s.start_ns, date_trunc('minute', s.start_time) AS minute,
            s.service_name, s.environment, s.kind, s.is_error, s.duration_ns::float8 / 1e6 AS ms,
            s.class_name, s.method_name, s.http_method, s.http_route, s.http_status, s.resource_id,
            coalesce(s.ingest_seq, 0) <= i.before AS old,
            ${KIND} AS spent_on,
            -- Half of the time of reading a span: of the old ones only for those in \`touched\`.
            CASE WHEN s.kind IN ('client', 'producer') AND coalesce(s.ingest_seq, 0) > i.before THEN ${TARGET} END AS target
       FROM spans s
      WHERE s.trace_id = i.trace_id AND s.start_time >= i.created - interval '1 day'
        AND coalesce(s.ingest_seq, 0) <= $4::bigint
     OFFSET 0) x
), same_root AS (
  SELECT trace_id FROM span GROUP BY trace_id HAVING bool_and(old) FILTER (WHERE parent_span_id IS NULL)
), touched AS MATERIALIZED (
  SELECT span.*, CASE WHEN kind IN ('client', 'producer') THEN coalesce(target, (
           SELECT ${TARGET} FROM spans s
            WHERE s.trace_id = span.trace_id AND s.span_id = span.span_id AND s.start_time = span.start_time)) END AS called
    FROM span
   WHERE NOT old OR parent_span_id IS NULL OR kind IN ('server', 'consumer')
      OR trace_id NOT IN (SELECT trace_id FROM same_root)
      OR (trace_id, span_id) IN (SELECT trace_id, parent_span_id FROM span WHERE NOT old AND parent_span_id IS NOT NULL)
      OR (trace_id, parent_span_id) IN (SELECT trace_id, span_id FROM span WHERE NOT old)
), state AS (
  SELECT 1 AS sign, touched.* FROM touched
  UNION ALL
  SELECT -1, touched.* FROM touched WHERE old
), own AS (
  SELECT p.sign, p.trace_id, p.minute, p.service_name, p.environment, p.class_name, p.method_name, p.spent_on,
         p.sign * greatest(0, p.ms - coalesce(CASE p.sign WHEN 1 THEN c.ms ELSE c.old_ms END, 0)) AS ms
    FROM state p
    LEFT JOIN (SELECT trace_id, parent_span_id, sum(ms) AS ms, sum(ms) FILTER (WHERE old) AS old_ms FROM span
                WHERE (trace_id, parent_span_id) IN (SELECT trace_id, span_id FROM touched) GROUP BY 1, 2) c
      ON c.trace_id = p.trace_id AND c.parent_span_id = p.span_id
), kind_rows AS (
  INSERT INTO kind_minutes AS k (minute, service_name, environment, ${KIND_COLUMNS.join(", ")})
  SELECT minute, service_name, environment, ${kinds((_, k) => `coalesce(sum(ms) FILTER (WHERE spent_on = '${k}'), 0)`)}
    FROM own WHERE minute >= $5::timestamptz GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  ON CONFLICT (minute, service_name, environment) DO UPDATE SET ${added("k", KIND_COLUMNS)}
), class_rows AS (
  INSERT INTO class_own_minutes AS c (minute, service_name, environment, class_name, method_name, calls, own_ms)
  SELECT minute, service_name, environment, class_name, method_name, sum(sign), sum(ms)
    FROM own WHERE class_name IS NOT NULL AND method_name IS NOT NULL AND minute >= $5::timestamptz
   GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT (minute, service_name, environment, class_name, method_name)
    DO UPDATE SET ${added("c", ["calls", "own_ms"])}
), call AS (
  SELECT p.minute, p.service_name, p.environment, c.service_name AS to_service, c.environment AS to_environment,
         CASE WHEN c.trace_id IS NULL THEN p.called END AS target,
         sum(p.sign) AS calls, coalesce(sum(p.sign) FILTER (WHERE p.is_error), 0) AS errors, sum(p.sign * p.ms) AS total_ms,
         max(ARRAY[p.ms, p.position]) AS slowest,
         ${buckets((i) => `coalesce(sum(p.sign) FILTER (WHERE ${inBucket(i)}), 0) AS h${i}`)}
    FROM state p
    LEFT JOIN state c ON c.sign = p.sign AND c.trace_id = p.trace_id AND c.parent_span_id = p.span_id
     AND c.kind IN ('server', 'consumer') AND c.service_name <> p.service_name
   WHERE p.kind IN ('client', 'producer') AND p.minute >= $5::timestamptz
   GROUP BY 1, 2, 3, 4, 5, 6
), known AS (
  -- A target has its own row when it has one already, or while there is room: a row is never
  -- deleted, so a target is counted in the same row each time.
  SELECT call.*,
         to_service IS NOT NULL OR coalesce((SELECT true FROM call_minutes m
           WHERE m.minute = call.minute AND m.key = ${CALL_KEY("call.")}), false) AS stored,
         (SELECT count(*) FROM call_minutes m WHERE m.minute = call.minute
             AND m.service_name = call.service_name AND m.environment IS NOT DISTINCT FROM call.environment) AS row_count
    FROM call
), placed AS (
  SELECT minute, service_name, environment, to_service, to_environment,
         CASE WHEN stored OR row_count + row_number() OVER (
                PARTITION BY minute, service_name, environment, stored ORDER BY calls DESC, target) <= ${MAX_MINUTE_TARGETS}
              THEN target ELSE '' END AS target,
         calls, errors, total_ms, slowest, ${buckets((i) => `h${i}`)}
    FROM known
), call_rows AS (
  INSERT INTO call_minutes AS m (minute, key, service_name, environment, to_service, to_environment, target,
         calls, errors, total_ms, max_ms, example, hist)
  SELECT minute, ${CALL_KEY("")},
         service_name, environment, to_service, to_environment, CASE WHEN to_service IS NULL THEN ${TARGET_JSON} END,
         sum(calls), sum(errors), sum(total_ms), (max(slowest))[1], ($1::text[])[(max(slowest))[2]],
         ARRAY[${buckets((i) => `sum(h${i})::int`)}]
    FROM placed GROUP BY minute, service_name, environment, to_service, to_environment, target ORDER BY 1, 2
  ON CONFLICT (minute, key) DO UPDATE SET ${added("m", ["calls", "errors", "total_ms"])},
    max_ms = greatest(m.max_ms, EXCLUDED.max_ms),
    example = CASE WHEN EXCLUDED.max_ms > m.max_ms THEN EXCLUDED.example ELSE m.example END,
    hist = nestrix_hist_add(m.hist, EXCLUDED.hist)
), root AS (
  -- The rule of src/storage/traces.ts: of the spans whose parent is not stored the earliest, one
  -- with no parent before the others.
  SELECT DISTINCT ON (c.sign, c.trace_id) c.sign, c.trace_id, c.minute, c.service_name, c.environment,
         CASE WHEN c.kind = 'server' THEN c.http_method END AS method,
         CASE WHEN c.kind = 'server' AND c.http_method IS NOT NULL THEN coalesce(c.http_route, '(unmatched)') END AS route,
         c.http_status, c.is_error, c.resource_id
    FROM state c
    LEFT JOIN state p ON p.sign = c.sign AND p.trace_id = c.trace_id AND p.span_id = c.parent_span_id
   WHERE p.span_id IS NULL
   ORDER BY c.sign, c.trace_id, c.parent_span_id IS NOT NULL, c.start_ns, c.span_id
)
INSERT INTO trace_minutes AS t (minute, key, service_name, environment, method, route, release,
       ${OUTCOMES.join(", ")}, ${KIND_COLUMNS.join(", ")})
SELECT minute, hashtextextended(jsonb_build_array(service_name, environment, method, route, release)::text, 0),
       service_name, environment, method, route, release, sum(r.sign),
       coalesce(sum(r.sign) FILTER (WHERE is_error OR http_status >= 500), 0),
       coalesce(sum(r.sign) FILTER (WHERE NOT is_error AND http_status BETWEEN 400 AND 499), 0),
       coalesce(sum(r.sign) FILTER (WHERE NOT is_error AND http_status BETWEEN 300 AND 399), 0),
       ${kinds((c) => `coalesce(sum(${c}), 0)`)}
  FROM (SELECT root.*, (SELECT r.service_version FROM resources r WHERE r.id = root.resource_id) AS release FROM root) r
  LEFT JOIN (SELECT sign, trace_id, ${kinds((c, k) => `sum(ms) FILTER (WHERE spent_on = '${k}') AS ${c}`)}
               FROM own GROUP BY 1, 2) o ON o.sign = r.sign AND o.trace_id = r.trace_id AND r.method IS NOT NULL
 WHERE minute >= $5::timestamptz
 GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY 1, 2
ON CONFLICT (minute, key) DO UPDATE SET ${added("t", [...OUTCOMES, ...KIND_COLUMNS])}`;

const CALL_END = "start_time + duration_ns / 1000.0 * interval '1 microsecond'";

/**
 * The same as {@link ROLL_UP}, with the same parameters, for `statement_minutes`: what a trace
 * called of one statement is counted whole, in the minute of its first call. A run is what
 * `queriesSql` calls one: calls with no pause of a second between them.
 *
 * Only statements with a new call go through `state`. Where the new calls come after a pause and are
 * too few for a loop (`apart`), the calls before them change nothing and are left out too.
 */
const ROLL_UP_STATEMENTS = `
WITH span AS MATERIALIZED (
  SELECT i.position, x.* FROM unnest($1::text[], $2::timestamptz[], $3::bigint[]) WITH ORDINALITY AS i (trace_id, created, before, position)
   CROSS JOIN LATERAL (
     SELECT s.span_id, s.start_time, s.service_name, s.environment, ${STATEMENT_KEY_SQL} AS key,
            s.status_code = 'error' AS failed, s.duration_ns, s.duration_ns::float8 / 1e6 AS ms,
            coalesce(s.ingest_seq, 0) <= i.before AS old
       FROM spans s
      WHERE s.trace_id = i.trace_id AND s.start_time >= i.created - interval '1 day'
        AND coalesce(s.ingest_seq, 0) <= $4::bigint AND ${IS_STATEMENT_SQL}
     OFFSET 0) x
), same AS MATERIALIZED (
  SELECT position, service_name, environment, key, min(start_time) AS first_at, min(start_time) FILTER (WHERE old) AS old_first_at,
         coalesce(count(*) FILTER (WHERE NOT old) < ${REPEAT_THRESHOLD}
           AND max(${CALL_END}) FILTER (WHERE old) + interval '${RUN_PAUSE_MS} milliseconds'
               <= min(start_time) FILTER (WHERE NOT old), false) AS apart
    FROM span GROUP BY 1, 2, 3, 4 HAVING NOT bool_and(old)
), state AS (
  SELECT v.sign, span.*, v.first_at, same.apart
    FROM span JOIN same ON same.position = span.position AND same.key = span.key AND same.service_name = span.service_name
     AND same.environment IS NOT DISTINCT FROM span.environment
   CROSS JOIN LATERAL (VALUES (1, same.first_at), (-1, same.old_first_at)) v (sign, first_at)
   WHERE NOT old OR NOT apart
), started AS (
  SELECT state.*, date_trunc('minute', first_at) AS minute,
         max(${CALL_END}) OVER (PARTITION BY sign, position, service_name, environment, key ORDER BY start_time
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_end
    FROM state
   WHERE sign = 1 OR old
), p AS MATERIALIZED (
  SELECT started.*, count(*) FILTER (WHERE start_time >= prev_end + interval '${RUN_PAUSE_MS} milliseconds') OVER (
           PARTITION BY sign, position, service_name, environment, key ORDER BY start_time ROWS UNBOUNDED PRECEDING) AS run
    FROM started
), call AS (
  SELECT minute, service_name, environment, key, sum(sign) AS calls,
         coalesce(sum(sign) FILTER (WHERE failed), 0) AS errors, sum(sign * ms) AS total_ms,
         max(ARRAY[ms, position]) AS slowest,
         ${buckets((i) => `coalesce(sum(sign) FILTER (WHERE ${inBucket(i)}), 0) AS h${i}`)}
    FROM p WHERE minute >= $5::timestamptz GROUP BY 1, 2, 3, 4
), trace AS (
  SELECT minute, service_name, environment, key, coalesce(sum(sign) FILTER (WHERE NOT apart), 0) AS traces,
         coalesce(sum(sign) FILTER (WHERE times >= ${REPEAT_THRESHOLD}), 0) AS repeated,
         max(ARRAY[times, extract(epoch FROM first_at)::float8, position]) FILTER (WHERE times >= ${REPEAT_THRESHOLD}) AS most
    FROM (SELECT sign, position, minute, first_at, service_name, environment, key, apart, max(n) AS times
            FROM (SELECT sign, position, minute, first_at, service_name, environment, key, apart, run, count(*) AS n
                    FROM p GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9) runs
           GROUP BY 1, 2, 3, 4, 5, 6, 7, 8) t
   WHERE minute >= $5::timestamptz GROUP BY 1, 2, 3, 4
), known AS (
  -- As the targets of ROLL_UP: a row is never deleted, so a statement stays in its row.
  SELECT call.*, trace.traces, trace.repeated, trace.most,
         EXISTS (SELECT 1 FROM statement_minutes m WHERE m.minute = call.minute AND m.service_name = call.service_name
                    AND m.environment IS NOT DISTINCT FROM call.environment AND m.key = call.key) AS stored,
         (SELECT count(*) FROM statement_minutes m WHERE m.minute = call.minute
             AND m.service_name = call.service_name AND m.environment IS NOT DISTINCT FROM call.environment) AS row_count
    FROM call JOIN trace ON trace.minute = call.minute AND trace.service_name = call.service_name
     AND trace.environment IS NOT DISTINCT FROM call.environment AND trace.key = call.key
), placed AS MATERIALIZED (
  SELECT known.*, CASE WHEN stored OR row_count + row_number() OVER (
           PARTITION BY minute, service_name, environment, stored ORDER BY calls DESC, key) <= ${MAX_MINUTE_STATEMENTS}
         THEN key ELSE 0 END AS place
    FROM known
), texts AS (
  INSERT INTO statement_texts (day, key, system, statement)
  SELECT n.day, n.key, ${SYSTEM_SQL}, ${STATEMENT_SQL}
    FROM (SELECT DISTINCT ON (day, key) day, key, position, span_id, start_time
            FROM (SELECT date_trunc('day', minute, 'UTC') AS day, key, position, span_id, start_time FROM p
                   WHERE minute >= $5::timestamptz AND key IN (SELECT place FROM placed)) c
           WHERE NOT EXISTS (SELECT 1 FROM statement_texts t WHERE t.day = c.day AND t.key = c.key)
           ORDER BY day, key) n
   CROSS JOIN LATERAL (SELECT attributes FROM spans s WHERE s.trace_id = ($1::text[])[n.position]
                          AND s.span_id = n.span_id AND s.start_time = n.start_time OFFSET 0) s
  ON CONFLICT DO NOTHING
)
INSERT INTO statement_minutes AS m (minute, service_name, environment, key, calls, errors, total_ms, max_ms, example,
       traces, repeated, repeated_times, repeated_in, hist)
SELECT minute, service_name, environment, place, sum(calls), sum(errors), sum(total_ms),
       (max(slowest))[1], ($1::text[])[(max(slowest))[2]], sum(traces), sum(repeated),
       coalesce((max(most))[1], 0), ($1::text[])[(max(most))[3]], ARRAY[${buckets((i) => `sum(h${i})::int`)}]
  FROM placed GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4
ON CONFLICT (minute, service_name, environment, key) DO UPDATE SET
  ${added("m", ["calls", "errors", "total_ms", "traces", "repeated"])},
  max_ms = greatest(m.max_ms, EXCLUDED.max_ms),
  example = CASE WHEN EXCLUDED.max_ms > m.max_ms THEN EXCLUDED.example ELSE m.example END,
  repeated_times = greatest(m.repeated_times, EXCLUDED.repeated_times),
  repeated_in = CASE WHEN EXCLUDED.repeated_times >= m.repeated_times THEN EXCLUDED.repeated_in ELSE m.repeated_in END,
  hist = nestrix_hist_add(m.hist, EXCLUDED.hist)`;

/** A rollup whose unit is a trace: what it added is taken away when it gets spans (`sql`). */
interface TraceRollup {
  lock: number;
  state: string;
  queue: string;
  sql: string;
}
const MINUTES: TraceRollup = {
  lock: ROLLUP_LOCK,
  state: "rollup_state",
  queue: "rollup_queue",
  sql: ROLL_UP,
};
const STATEMENTS: TraceRollup = {
  lock: STATEMENTS_LOCK,
  state: "statement_state",
  queue: "statement_queue",
  sql: ROLL_UP_STATEMENTS,
};

/** A column of `error_occurrences`, and what it is in a row of `occurrencesSql`. */
const OCCURRENCE_COLUMNS: Record<string, string> = {
  start_time: "start_text::timestamptz",
  trace_id: "trace_id",
  span_id: "span_id",
  name: "name",
  kind: "kind",
  status_message: "status_message",
  events: "events",
  start_ns: "start_ns::bigint",
  end_ns: "end_ns::bigint",
  http_route: "http_route",
  http_method: "http_method",
  http_status: "http_status",
  service_name: "service_name",
  environment: "environment",
  root_route: "root_route",
  root_method: "root_method",
  root_status: "root_status",
  root_release: "root_release",
  root_attributes: "coalesce(root_attributes, '{}')",
};
/** Copies the occurrences among the spans `where` that started on a day that is kept (`$1`). */
const copyOccurrences = (where: string) =>
  `INSERT INTO error_occurrences (${Object.keys(OCCURRENCE_COLUMNS).join(", ")})
   SELECT ${Object.values(OCCURRENCE_COLUMNS).join(", ")}
     FROM (${occurrencesSql(`WHERE ${occurrenceSql("s")} AND s.start_time >= $1::timestamptz AND ${where}`, "s.start_time", "ALL")}) o
   ON CONFLICT DO NOTHING`;

interface State {
  seq: string;
  from_trace: string;
  covered_from: Date | null;
}

interface Trace {
  trace_id: string;
  created: string;
  span_count: number;
  /** Its spans up to this `ingest_seq` are in the rollup; -1 for none. */
  before: string;
}

export interface SpanRollupsOptions {
  /** Pause between two runs. Default 5 000. */
  intervalMs?: number;
  /** The longest a page waits for {@link SpanRollups.fresh}. Default 1 000. */
  maxWaitMs?: number;
  onError?: (error: unknown) => void;
}

export class SpanRollups {
  private timer: NodeJS.Timeout | undefined;
  /** When a page was last read, Unix ms. */
  private readAt = 0;
  private stopped = false;
  private running: Promise<void> | undefined;
  private readonly draining = new Map<TraceRollup, Promise<void>>();
  private drainingErrors: Promise<void> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly partitions: PartitionManager,
    private readonly options: SpanRollupsOptions = {},
  ) {}

  /** The first run (the newest traces, after an upgrade), then the timer. Never rejects. */
  start(): Promise<void> {
    this.running = this.run();
    return this.running;
  }

  private async run(): Promise<void> {
    const startedAt = Date.now();
    let more = false;
    for (const run of [
      ...[MINUTES, STATEMENTS].map((rollup) => async () => {
        await this.addNew(rollup);
        await this.step(rollup.lock, async (c) =>
          this.growing(c, rollup, await this.state(c, rollup)),
        );
        return this.addOlder(rollup);
      }),
      async () => {
        await this.addNewErrors();
        return this.addOlderErrors();
      },
      () => this.addHour(),
      // Last: until the first run has made the rollups' state, a page on a new database is empty.
      () => this.addOlderFacts(),
    ]) {
      if (this.stopped) return;
      try {
        more = (await run()) || more;
      } catch (error) {
        this.options.onError?.(error);
      }
    }
    if (this.stopped) return;
    // At most half of the time, so the older traces don't starve ingest, and a fifth while someone
    // looks at the pages: on one CPU each of their queries would take twice as long.
    const watched = Date.now() - this.readAt < WATCHED_MS;
    const pause = Math.max(
      (Date.now() - startedAt) * (watched ? 4 : 1),
      more ? 0 : (this.options.intervalMs ?? 5_000),
    );
    this.timer = setTimeout(() => void this.start(), pause);
    this.timer.unref();
  }

  /** Waits for the step it is in: a later one would change tables behind the caller's back. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
    await Promise.allSettled(this.draining.values());
    await this.drainingErrors?.catch(() => undefined);
  }

  /**
   * Adds the spans stored until now, waiting for that at most `maxWaitMs`. Returns the time (Unix
   * ms) from which the rollups are complete: 0, except while older traces are still added.
   */
  fresh(): Promise<number> {
    return this.freshRollup(MINUTES);
  }

  /** The same for `statement_minutes`. */
  freshStatements(): Promise<number> {
    return this.freshRollup(STATEMENTS);
  }

  private async freshRollup(rollup: TraceRollup): Promise<number> {
    await this.soon(this.addNew(rollup));
    const { rows } = await this.pool.query<State>(
      `SELECT from_trace::text AS from_trace, covered_from FROM ${rollup.state}`,
    );
    const state = rows[0];
    if (state?.from_trace === "0") return 0;
    return state?.covered_from?.getTime() ?? Date.now();
  }

  /**
   * The same for `error_occurrences`: the start (Unix ms) from which it has every occurrence, 0 for
   * all of them.
   */
  async freshErrors(): Promise<number> {
    await this.soon(this.addNewErrors());
    const { rows } = await this.pool.query<{ ms: number }>(
      "SELECT extract(epoch FROM complete_from)::float8 * 1000 AS ms FROM error_occurrence_state",
    );
    return rows[0]?.ms ?? Number.POSITIVE_INFINITY;
  }

  /** Waits for `run`, at most `maxWaitMs`. */
  private async soon(run: Promise<void>): Promise<void> {
    this.readAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      run.catch((error) => this.options.onError?.(error)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, this.options.maxWaitMs ?? 1_000);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Steps over the queue until it is empty. Callers at the same time share one run. */
  private addNew(rollup: TraceRollup): Promise<void> {
    let draining = this.draining.get(rollup);
    if (draining === undefined) {
      draining = (async () => {
        try {
          while (
            !this.stopped &&
            (await this.step(rollup.lock, async (c) =>
              this.newSpans(c, rollup, await this.state(c, rollup)),
            ))
          );
        } finally {
          this.draining.delete(rollup);
        }
      })();
      this.draining.set(rollup, draining);
    }
    return draining;
  }

  /** One step over the traces stored before the rollup was. False when there are none left. */
  private addOlder(rollup: TraceRollup): Promise<boolean> {
    return this.step(rollup.lock, async (c) =>
      this.olderTraces(c, rollup, await this.state(c, rollup)),
    );
  }

  /** {@link addNew} for `error_occurrences`. */
  private addNewErrors(): Promise<void> {
    this.drainingErrors ??= (async () => {
      try {
        while (
          !this.stopped &&
          (await this.step(OCCURRENCES_LOCK, (c) => this.newErrors(c)))
        );
      } finally {
        this.drainingErrors = undefined;
      }
    })();
    return this.drainingErrors;
  }

  /** {@link addOlder} for `error_occurrences`. */
  private addOlderErrors(): Promise<boolean> {
    return this.step(OCCURRENCES_LOCK, (c) => this.olderErrors(c));
  }

  /**
   * The facts (D-150) of the newest traces that have none yet: those stored before the upgrade.
   * Later ones get theirs from the triggers on `traces`. False when none are left.
   */
  private async addOlderFacts(): Promise<boolean> {
    const next =
      "FROM traces WHERE seq < (SELECT from_trace FROM trace_facts_state) ORDER BY seq DESC";
    const { rows } = await this.pool.query<{ from: string; days: string[] }>(
      `SELECT from_trace::text AS from, ARRAY(
                SELECT DISTINCT extract(epoch FROM date_trunc('day', partition_time, 'UTC'))::text
                  FROM (SELECT partition_time ${next} LIMIT ${OLDER_TRACES}) t) AS days
         FROM trace_facts_state`,
    );
    const state = rows[0];
    if (state === undefined || state.from === "0") return false;
    // A previous release beside this one, or after a downgrade, makes days without these tables.
    await this.partitions.ensureDays(
      state.days.map((seconds) => utcDay(Number(seconds) * 1000)),
    );
    return this.step(FACTS_LOCK, async (client) => {
      // The triggers do the same for the traces of a writer, which has this lock.
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [
        ADVISORY_CLASS,
        TRACES_LOCK,
      ]);
      await client.query(
        `SELECT nestrix_add_trace_facts(ARRAY(SELECT traces ${next} LIMIT ${OLDER_TRACES}))`,
      );
      await client.query(
        `UPDATE trace_facts_state SET from_trace = coalesce((SELECT seq ${next} OFFSET ${OLDER_TRACES - 1} LIMIT 1), 0)`,
      );
      return true;
    });
  }

  /** The newest hour that is over and whose minutes changed. False when there is none. */
  private async addHour(): Promise<boolean> {
    const { rows } = await this.pool.query<{ source: MinuteTable; hour: Date }>(
      "SELECT source, hour FROM hour_queue WHERE hour <= $1 ORDER BY hour DESC LIMIT 1",
      [new Date(Date.now() - HOUR_OVER_MS)],
    );
    const next = rows[0];
    if (next === undefined) return false;
    // A previous release beside this one, or after a downgrade, makes days without these tables.
    await this.partitions.ensureDays([utcDay(next.hour.getTime())]);
    return this.step(HOURS_LOCK, async (client) => {
      await addUpHour(client, next.source, next.hour);
      return true;
    });
  }

  /** One transaction under `lock`; false when another instance has it. */
  private async step(
    lock: number,
    work: (client: PoolClient) => Promise<boolean>,
  ): Promise<boolean> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      // A step has a bounded size; cut off, it would only start again.
      await client.query("SET LOCAL statement_timeout = 0");
      const { rows: locks } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock($1, $2) AS locked",
        [ADVISORY_CLASS, lock],
      );
      const more = locks[0]?.locked === true && (await work(client));
      await client.query("COMMIT");
      return more;
    } catch (error) {
      await client.query("ROLLBACK").catch((e) => {
        broken = e as Error;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }

  private async state(client: PoolClient, rollup: TraceRollup): Promise<State> {
    const read = () =>
      client.query<State>(
        `SELECT seq::text AS seq, from_trace::text AS from_trace, covered_from FROM ${rollup.state}`,
      );
    const { rows } = await read();
    if (rows[0] !== undefined) return rows[0];
    // The first run ever. No writer is between its INSERT and its COMMIT while this has the lock,
    // so every span up to the sequence's value is visible to the next statement.
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [
      ADVISORY_CLASS,
      TRACES_LOCK,
    ]);
    await client.query(
      `INSERT INTO ${rollup.state} (id, seq, from_trace)
       SELECT 1, CASE WHEN is_called THEN last_value ELSE 0 END,
              CASE WHEN EXISTS (SELECT 1 FROM traces) THEN ${NONE} ELSE 0 END FROM spans_ingest_seq`,
    );
    const state = (await read()).rows[0] as State;
    // What was queued until now is among the older traces; a row left here would be one that waits.
    await client.query(`DELETE FROM ${rollup.queue} WHERE seq <= $1::bigint`, [
      state.seq,
    ]);
    return state;
  }

  private async newSpans(
    client: PoolClient,
    rollup: TraceRollup,
    state: State,
  ): Promise<boolean> {
    const { rows } = await client.query<{ seq: string | null; full: boolean }>(
      `SELECT max(seq)::text AS seq, count(*) = ${STEP_TRACES} AS full
         FROM (SELECT seq FROM ${rollup.queue} WHERE seq > $1::bigint ORDER BY seq LIMIT ${STEP_TRACES}) q`,
      [state.seq],
    );
    const upTo = rows[0]?.seq ?? null;
    if (upTo === null) return false;
    const { rows: traces } = await client.query<Trace & { grown: boolean }>(
      `SELECT trace_id, min(partition_time)::text AS created, max(span_count) AS span_count, $1::text AS before,
              (max(span_count) > ${GROWN_SPANS} AND min(partition_time) < $4::timestamptz)
                OR trace_id IN (SELECT trace_id FROM ${rollup.queue} WHERE seq <= $1::bigint) AS grown
         FROM traces
        WHERE trace_id IN (SELECT trace_id FROM ${rollup.queue} WHERE seq > $1::bigint AND seq <= $2::bigint)
          AND seq >= $3::bigint
        GROUP BY trace_id`,
      [state.seq, upTo, state.from_trace, new Date(Date.now() - GROWN_AGE_MS)],
    );
    await this.rollUp(
      client,
      rollup.sql,
      traces.filter((t) => !t.grown),
      upTo,
    );
    // One that waits already keeps its row: more of its spans are not in yet.
    await client.query(
      `INSERT INTO ${rollup.queue} (seq, trace_id) SELECT $1::bigint, t FROM unnest($2::text[]) t
        WHERE t NOT IN (SELECT trace_id FROM ${rollup.queue} WHERE seq <= $1::bigint)`,
      [state.seq, traces.filter((t) => t.grown).map((t) => t.trace_id)],
    );
    await client.query(
      `DELETE FROM ${rollup.queue} WHERE seq > $1::bigint AND seq <= $2::bigint`,
      [state.seq, upTo],
    );
    await client.query(`UPDATE ${rollup.state} SET seq = $1`, [upTo]);
    return rows[0]?.full === true;
  }

  /** The large traces that still grow and have waited longest, about `GROWN_RUN_SPANS` of their spans. */
  private async growing(
    client: PoolClient,
    rollup: TraceRollup,
    state: State,
  ): Promise<boolean> {
    const { rows: traces } = await client.query<Trace>(
      `DELETE FROM ${rollup.queue} q USING (
         SELECT w.seq, w.trace_id, t.created, t.span_count,
                sum(t.span_count) OVER (ORDER BY w.seq, w.trace_id) - t.span_count AS ahead
           FROM ${rollup.queue} w CROSS JOIN LATERAL (
                  SELECT min(partition_time)::text AS created, max(span_count) AS span_count
                    FROM traces WHERE trace_id = w.trace_id) t
          WHERE w.seq <= $1::bigint) w
        WHERE q.seq = w.seq AND q.trace_id = w.trace_id AND (w.ahead < ${GROWN_RUN_SPANS} OR w.created IS NULL)
        RETURNING q.trace_id, w.created, w.span_count, q.seq::text AS before`,
      [state.seq],
    );
    // One whose day was dropped meanwhile has no row in `traces`.
    await this.rollUp(
      client,
      rollup.sql,
      traces.filter((t) => t.created !== null),
      state.seq,
    );
    return false;
  }

  private async olderTraces(
    client: PoolClient,
    rollup: TraceRollup,
    state: State,
  ): Promise<boolean> {
    if (state.from_trace === "0") return false;
    const { rows: traces } = await client.query<Trace & { trace_seq: string }>(
      `SELECT trace_id, partition_time::text AS created, span_count, seq::text AS trace_seq, '-1' AS before
         FROM traces WHERE seq < $1::bigint ORDER BY seq DESC LIMIT ${OLDER_TRACES}`,
      [state.from_trace],
    );
    await this.rollUp(client, rollup.sql, traces, state.seq);
    const last = traces.length === OLDER_TRACES ? traces.at(-1) : undefined;
    await client.query(
      `UPDATE ${rollup.state} SET from_trace = $1, covered_from = $2`,
      [last?.trace_seq ?? "0", last?.created ?? null],
    );
    return last !== undefined;
  }

  /**
   * Replaces the rows of the queued traces by the occurrences among their spans now. The queue rows
   * go first: spans stored after that statement queue their trace again.
   */
  private async newErrors(client: PoolClient): Promise<boolean> {
    const { rows } = await client.query<{ trace_id: string }>(
      `DELETE FROM error_occurrence_queue WHERE (seq, trace_id) IN (
         SELECT seq, trace_id FROM error_occurrence_queue ORDER BY seq, trace_id LIMIT ${STEP_TRACES})
       RETURNING trace_id`,
    );
    if (rows.length === 0) return false;
    const ids = [...new Set(rows.map((r) => r.trace_id))];
    await client.query(
      "DELETE FROM error_occurrences WHERE trace_id = ANY($1::text[])",
      [ids],
    );
    await client.query(
      copyOccurrences(`s.trace_id = ANY($2::text[]) AND s.start_time >= (
        SELECT min(partition_time) - interval '1 day' FROM traces WHERE trace_id = ANY($2::text[]))`),
      [this.oldestKept(), ids],
    );
    return rows.length === STEP_TRACES;
  }

  /** The newest occurrences not copied yet. False when none are left. */
  private async olderErrors(client: PoolClient): Promise<boolean> {
    const { rows } = await client.query<{ upto: string; since: string | null }>(
      `SELECT e.complete_from::text AS upto,
              (SELECT start_time::text FROM spans
                WHERE is_error AND is_occurrence IS NOT FALSE AND start_time < e.complete_from
                ORDER BY start_time DESC OFFSET ${OLDER_TRACES - 1} LIMIT 1) AS since
         FROM error_occurrence_state e WHERE e.complete_from > 'epoch'`,
    );
    const state = rows[0];
    if (state === undefined) return false;
    const since = state.since ?? "epoch";
    await client.query(
      copyOccurrences(
        "s.start_time >= $2::timestamptz AND s.start_time < $3::timestamptz",
      ),
      [this.oldestKept(), since, state.upto],
    );
    await client.query("UPDATE error_occurrence_state SET complete_from = $1", [
      since,
    ]);
    return state.since !== null;
  }

  /** The start of the oldest day kept. */
  private oldestKept(): Date {
    return new Date(this.partitions.acceptedDays().first * DAY_MS);
  }

  private async rollUp(
    client: PoolClient,
    sql: string,
    traces: readonly Trace[],
    upTo: string,
  ): Promise<void> {
    if (traces.length === 0) return;
    // The statement joins its own intermediate results, whose sizes the planner cannot know: a
    // nested loop over them would be quadratic. The one it needs (LATERAL) is still used.
    await client.query("SET LOCAL enable_nestloop = off");
    await client.query("SET LOCAL enable_mergejoin = off");
    await client.query("SET LOCAL work_mem = '16MB'");
    const oldest = this.oldestKept();
    let part: Trace[] = [];
    let spans = 0;
    const run = () =>
      client.query(sql, [
        part.map((t) => t.trace_id),
        part.map((t) => t.created),
        part.map((t) => t.before),
        upTo,
        oldest,
      ]);
    for (const trace of traces) {
      if (part.length > 0 && spans + trace.span_count > STATEMENT_SPANS) {
        await run();
        part = [];
        spans = 0;
      }
      part.push(trace);
      spans += trace.span_count;
    }
    await run();
  }
}
