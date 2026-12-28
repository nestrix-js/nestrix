/**
 * The error-occurrence rules of `storage/error-facts.ts` (D-93, D-94) as SQL over a `spans` row,
 * for the error list, the error groups and the error insights.
 *
 * Rows stored since migration 0012 carry the rule's result, derived at ingest (`derive.ts`):
 * `is_occurrence` (status error, and no exception event or a primary one) and `error_key` (a hash
 * of the primary exception's type, message and stack trace). The legacy parent rule then only
 * compares keys: with a window start (`from`, the aggregates) as one hashed anti-join over the
 * window's error children; without one (the paged list) as an index probe on `spans_parent_idx`
 * bounded by `c.start_time >= s.start_time`, so Postgres prunes older partitions at run time. A
 * child starts after its parent; one whose clock runs ahead of the parent's across services is
 * simply not matched.
 *
 * Rows stored before 0012 (`is_occurrence IS NULL`) are read from their `events` JSON with
 * `jsonb_path_*` (the marks are booleans, or the string "true" when an exporter stringified them).
 * That is slower, and only until they age out of the retention window.
 */
import {
  ATTR_EXCEPTION_EXPECTED,
  ATTR_EXCEPTION_PROPAGATED,
} from "../storage/error-facts.js";

const marked = (key: string) =>
  `(@.attributes."${key}" == true || @.attributes."${key}" == "true")`;

/** Every exception event. */
const EXCEPTION_PATH = `$[*] ? (@.name == "exception")`;
/** Exception events neither propagated nor expected; the first one is the primary. */
const PRIMARY_PATH = `$[*] ? (@.name == "exception" && !${marked(ATTR_EXCEPTION_PROPAGATED)} && !${marked(ATTR_EXCEPTION_EXPECTED)})`;

const IDENTITY = [
  "exception.type",
  "exception.message",
  "exception.stacktrace",
] as const;

function primaryAttributes(s: string): string {
  return `(jsonb_path_query_first(${s}.events, '${PRIMARY_PATH}') -> 'attributes')`;
}

/** Before the legacy rule, from the events JSON (rows stored before migration 0012). */
function occurrenceFromEvents(s: string): string {
  return `(NOT jsonb_path_exists(${s}.events, '${EXCEPTION_PATH}') OR jsonb_path_exists(${s}.events, '${PRIMARY_PATH}'))`;
}

/** The legacy parent rule from the events JSON (rows stored before migration 0012). */
function legacyFromEvents(s: string): string {
  const same = IDENTITY.map(
    (k) =>
      `${primaryAttributes("c")} -> '${k}' IS NOT DISTINCT FROM ${primaryAttributes(s)} -> '${k}'`,
  ).join(" AND ");
  return `(NOT jsonb_path_exists(${s}.events, '${PRIMARY_PATH}') OR NOT EXISTS (
      SELECT 1 FROM spans c
       WHERE c.trace_id = ${s}.trace_id AND c.parent_span_id = ${s}.span_id
         AND c.start_time >= ${s}.start_time AND c.is_error
         AND jsonb_path_exists(c.events, '${PRIMARY_PATH}') AND ${same}))`;
}

/**
 * Span alias `s` is an error occurrence: status `error`, no exception event or a primary one, and
 * no direct child that is an error with the same primary exception. `from` (a SQL expression,
 * usually a bound parameter) is the start of the window the caller reads `s` from, when it has
 * one: children are looked for from there, which lets Postgres prune partitions and run the
 * legacy rule as one hash anti-join. The `NOT EXISTS` must stay a top-level conjunct of the
 * caller's `WHERE` for that, so this is a conjunction, not a `CASE`. The first line is the predicate
 * of the partial index `spans_occurrences_idx` (migration 0028), which the planner can't derive from
 * the `coalesce`.
 */
export function occurrenceSql(s: string, from?: string): string {
  const bound =
    from === undefined
      ? `c.start_time >= ${s}.start_time`
      : `c.start_time >= ${from} AND c.start_time >= ${s}.start_time`;
  return `${s}.is_error AND ${s}.is_occurrence IS NOT FALSE
    AND coalesce(${s}.is_occurrence, ${occurrenceFromEvents(s)})
    AND NOT EXISTS (
      SELECT 1 FROM spans c
       WHERE c.trace_id = ${s}.trace_id AND c.parent_span_id = ${s}.span_id AND ${bound}
         AND c.is_error AND c.error_key = ${s}.error_key)
    AND (${s}.is_occurrence IS NOT NULL OR ${legacyFromEvents(s)})`;
}

/**
 * The trace of `s`, a span or a `stored` occurrence, has these indexed attribute values (D-102):
 * `attributes` is the bind parameter of a JSON object. An occurrence has those of its trace beside it
 * (D-152), but for a row of a release before migration 0034.
 */
export function attributesSql(attributes: string, stored: boolean): string {
  const ofTrace = `EXISTS (SELECT 1 FROM traces t WHERE t.trace_id = s.trace_id AND t.indexed_attributes @> ${attributes}::jsonb)`;
  return stored
    ? `(s.root_attributes @> ${attributes}::jsonb OR (s.root_attributes IS NULL AND ${ofTrace}))`
    : ofTrace;
}

/**
 * `traces.has_errors` with the fallback for rows stored before migration 0012 (`NULL`: any error
 * span), or the root's own error (D-94). Written exactly as the predicate of the partial index
 * `traces_has_errors_seq_idx` (migration 0013), so the planner can use it.
 */
export const TRACE_HAS_ERRORS_SQL =
  "(coalesce(has_errors, error_count > 0) OR is_error)";

/**
 * The first `limit` error spans (`spans s`, then `rest`) in `order`, with their traces' roots. The
 * traces are looked up once the page is known: joined first, every stored trace was read and
 * hashed for it. The stack traces stay in the database: nothing that reads occurrences uses them.
 */
export function occurrencesSql(
  rest: string,
  order: string,
  limit: number | "ALL",
): string {
  return `WITH page AS MATERIALIZED (
         SELECT s.trace_id, s.span_id, s.name, s.kind, s.status_message, s.events, s.start_ns, s.end_ns,
                s.start_time, s.http_route, s.http_method, s.http_status, s.service_name, s.environment, s.ingest_seq
           FROM spans s ${rest}
          ORDER BY ${order} LIMIT ${limit}
       )
       SELECT s.trace_id, s.span_id, s.name, s.kind, s.status_message,
              (SELECT coalesce(jsonb_agg(e #- '{attributes,exception.stacktrace}' ORDER BY i), '[]')
                 FROM jsonb_array_elements(s.events) WITH ORDINALITY AS x (e, i)) AS events,
              s.start_ns::text AS start_ns, s.end_ns::text AS end_ns, s.start_time::text AS start_text,
              s.http_route, s.http_method, s.http_status, s.service_name, s.environment,
              s.ingest_seq::text AS ingest_seq,
              t.http_route AS root_route, t.http_method AS root_method, t.http_status AS root_status,
              t.release AS root_release, t.indexed_attributes AS root_attributes
         FROM page s
         LEFT JOIN (SELECT trace_id, http_route, http_method, http_status, release, indexed_attributes FROM traces
                     WHERE trace_id = ANY (ARRAY(SELECT DISTINCT trace_id FROM page))) t ON t.trace_id = s.trace_id
        ORDER BY ${order}`;
}

/**
 * The occurrences of {@link storedOccurrencesSql} counted: a row per exception, route, place and
 * release (and per `bucketMs`, when given) with the first and the last. The texts are those of
 * `occurrenceOf` (query.service.ts), so grouping these rows gives what grouping each occurrence does.
 */
export function countedOccurrencesSql(
  rest: string,
  order: string,
  limit: number,
  bucketMs: number | undefined,
): string {
  const text = (key: string) =>
    `CASE WHEN jsonb_typeof(a -> '${key}') = 'string' THEN a ->> '${key}' ELSE status_message END`;
  return `SELECT ${text("exception.type")} AS error_type, ${text("exception.message")} AS message,
              CASE WHEN num_nonnulls(root_route, root_method, root_status) > 0 THEN root_route ELSE http_route END AS route,
              service_name, environment, root_release, count(*)::int AS n,
              min(start_ns)::text AS first_start, max(start_ns)::text AS last_start,
              min(time_ns)::text AS first_time, max(time_ns)::text AS last_time
         FROM (SELECT s.*, e -> 'attributes' AS a, coalesce((e ->> 'timeUnixNano')::bigint, end_ns) AS time_ns
                 FROM (SELECT s.*, jsonb_path_query_first(s.events, '${PRIMARY_PATH}') AS e
                         FROM error_occurrences s ${rest} ORDER BY ${order} LIMIT ${limit}) s
               OFFSET 0) s
        GROUP BY 1, 2, 3, 4, 5, 6${bucketMs === undefined ? "" : `, start_ns / ${bucketMs * 1e6}`}`;
}

/** {@link occurrencesSql} from `error_occurrences` (alias `s`; D-138), which has all of it. */
export function storedOccurrencesSql(
  rest: string,
  order: string,
  limit: number,
): string {
  return `SELECT s.trace_id, s.span_id, s.name, s.kind, s.status_message, s.events,
              s.start_ns::text AS start_ns, s.end_ns::text AS end_ns, s.start_time::text AS start_text,
              s.http_route, s.http_method, s.http_status, s.service_name, s.environment,
              s.root_route, s.root_method, s.root_status, s.root_release
         FROM error_occurrences s ${rest}
        ORDER BY ${order} LIMIT ${limit}`;
}
