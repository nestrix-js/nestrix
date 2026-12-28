/**
 * The minutes of the methods and the metrics by the hour (D-147, migration 0031), so that a day or
 * more is read in a sixtieth of the rows.
 *
 * `hour_queue` has the hours whose minutes changed since they were added up: a trigger on each table
 * of minutes names them, in the writer's transaction. So an hour that is not in the queue equals its
 * minutes, whatever came late, and {@link minuteRows} reads both tables and the queue in one
 * statement: the hours that are up to date, and the minutes of the others and of the two ends.
 *
 * {@link addUpHour} takes an hour out of the queue and adds its minutes up again. It waits for the
 * writers that found the hour queued and have not committed; later ones queue it again.
 */
import type { PoolClient } from "pg";

const HOUR_MS = 3_600_000;
/** A counter's minute counts since the one before when that is at most this much older (D-105). */
export const MAX_GAP_SECONDS = 600;

interface Table {
  hours: string;
  /** What names a row of an hour. */
  keys: readonly string[];
  /** The other columns, and how those of its minutes make them. */
  sums: Readonly<Record<string, string>>;
  /**
   * The minutes from `from` up to `to`, with `minute` and the columns above. `increase` and
   * `seconds` of a counter need the row before each, so they are null without `increases`.
   */
  rows(from: string, to: string, where: string, increases: boolean): string;
}

const plain =
  (table: string, columns: string) =>
  (from: string, to: string, where: string): string =>
    `SELECT minute, ${columns} FROM ${table} WHERE minute >= ${from} AND minute < ${to} AND ${where}`;

const METHOD = ["service_name", "environment", "class_name", "method_name"];
const SERIES = [
  "service_name",
  "environment",
  "instance_id",
  "metric_name",
  "series_key",
];

const TABLES = {
  class_minutes: {
    hours: "class_hours",
    keys: [...METHOD, "class_kind"],
    sums: { count: "sum", errors: "sum", total_ms: "sum", max_ms: "max" },
    rows: plain(
      "class_minutes",
      `${METHOD.join(", ")}, class_kind, count, errors, total_ms, max_ms`,
    ),
  },
  class_own_minutes: {
    hours: "class_own_hours",
    keys: METHOD,
    sums: { calls: "sum", own_ms: "sum" },
    rows: plain("class_own_minutes", `${METHOD.join(", ")}, calls, own_ms`),
  },
  metric_minutes: {
    hours: "metric_hours",
    keys: [...SERIES, "kind", "unit"],
    sums: {
      attributes: "any_value",
      minutes: "sum",
      first_ns: "min",
      last_ns: "max",
      increase: "sum",
      seconds: "sum",
      sum_value: "sum",
      count_value: "sum",
      min_value: "min",
      max_value: "max",
    },
    // A counter's minute counts what it added since the series' minute before: all of it after a
    // restart (another start, or a lower value), nothing after a gap. A delta row is its minute.
    rows: (from, to, where, increases) =>
      !increases
        ? plain(
            "metric_minutes",
            `${SERIES.join(", ")}, kind, unit, attributes, 1 AS minutes, time_ns AS first_ns, time_ns AS last_ns,
              NULL::float8 AS increase, NULL::float8 AS seconds, sum_value, count_value, min_value, max_value`,
          )(from, to, where)
        : `SELECT minute, ${SERIES.join(", ")}, kind, unit, attributes, 1 AS minutes, time_ns AS first_ns, time_ns AS last_ns,
              CASE WHEN seconds > 0 AND seconds <= ${MAX_GAP_SECONDS} THEN increase END AS increase,
              CASE WHEN seconds > 0 AND seconds <= ${MAX_GAP_SECONDS} AND increase IS NOT NULL THEN seconds END AS seconds,
              sum_value, count_value, min_value, max_value
         FROM (SELECT *,
                      CASE WHEN kind <> 'counter' THEN NULL
                           WHEN temporality = 'delta' THEN sum_value
                           WHEN before_value IS NULL THEN NULL
                           WHEN last_value < before_value OR start_ns <> before_start THEN last_value
                           ELSE last_value - before_value END AS increase,
                      CASE WHEN temporality = 'delta' THEN 60::float8 ELSE (time_ns - before_ns)::float8 / 1e9 END AS seconds
                 FROM (SELECT *, lag(last_value) OVER w AS before_value, lag(start_ns) OVER w AS before_start, lag(time_ns) OVER w AS before_ns
                         FROM metric_minutes
                        WHERE minute >= ${from} - interval '${MAX_GAP_SECONDS} seconds' AND minute < ${to} AND ${where}
                       WINDOW w AS (PARTITION BY ${SERIES.join(", ")} ORDER BY minute)) a) b
        WHERE minute >= ${from}`,
  },
} satisfies Record<string, Table>;

export type MinuteTable = keyof typeof TABLES;

/**
 * What the histogram rows between `from` and `to` added to each bucket: `buckets`, with their `bounds`,
 * the `minute`, and a hash of what names their `series`.
 *
 * A cumulative row adds what it has more than the one before. So what the rows of a run add in a step
 * of `stepMs` is the last one there less the last one of the step before, and only those are compared.
 * A run ends at a gap, whose next row adds nothing, and at a restart, whose rows count from 0. A
 * delta row adds what it has.
 */
function bucketRows(
  from: string,
  to: string,
  where: string,
  stepMs: number,
): string {
  const near = `time_ns - before_ns BETWEEN 1 AND ${MAX_GAP_SECONDS}000000000`;
  const w = "w AS (PARTITION BY series ORDER BY minute)";
  return `SELECT series, minute, bounds,
             CASE WHEN temporality = 'delta' OR before IS NULL
                    OR EXISTS (SELECT 1 FROM unnest(buckets, before) u (n, b) WHERE n < b) THEN buckets
                  ELSE ARRAY(SELECT n - coalesce(b, 0) FROM unnest(buckets, before) WITH ORDINALITY u (n, b, i) WHERE n IS NOT NULL ORDER BY i) END AS buckets
        FROM (SELECT *, lag(buckets) OVER (PARTITION BY series, run ORDER BY minute) AS before
                FROM (SELECT *, count(*) FILTER (WHERE apart) OVER w AS run,
                             lead(apart) OVER w AS next_apart, lead(step) OVER w AS next_step
                        FROM (SELECT *, (${near}) IS NOT TRUE AS begins,
                                     (${near} AND start_ns = before_start AND hist_count >= before_count) IS NOT TRUE AS apart
                                FROM (SELECT *, (extract(epoch FROM minute) * 1000)::bigint / ${stepMs} AS step,
                                             lag(time_ns) OVER w AS before_ns, lag(start_ns) OVER w AS before_start,
                                             lag(hist_count) OVER w AS before_count
                                        FROM (SELECT hash_record_extended((${SERIES.join(", ")}, unit), 0) AS series,
                                                     temporality, minute, start_ns, time_ns, bounds, buckets, hist_count
                                                FROM metric_minutes
                                               WHERE minute >= ${from} - interval '${MAX_GAP_SECONDS} seconds' AND minute < ${to}
                                                 AND kind = 'histogram' AND ${where}) m
                                      WINDOW ${w}) a) b
                      WINDOW ${w}) c
               WHERE temporality = 'delta' OR begins OR next_apart IS NOT FALSE OR next_step <> step) d
       WHERE minute >= ${from} AND (temporality = 'delta' OR NOT begins)`;
}

/**
 * A `FROM` item with the rows of `table` between `fromMs` and `toMs` (not included) that match
 * `where`. The rows of an hour that is up to date come as one, with the hour as its `minute`; not
 * without `wholeHours`, for a chart whose points are not whole hours. `increases`: with the
 * `increase` and `seconds` of counters. `bucketStepMs`: only the `bounds` and `buckets` of
 * histograms, for a chart with a point each so many milliseconds ({@link bucketRows}).
 */
export function minuteRows(
  table: MinuteTable,
  q: {
    fromMs: number;
    toMs: number;
    wholeHours?: boolean;
    increases?: boolean;
    bucketStepMs?: number;
  },
  where: readonly string[],
  add: (value: unknown) => string,
): string {
  const { hours, keys, sums, rows }: Table = TABLES[table];
  const { bucketStepMs } = q;
  const minutes = (from: string, to: string) =>
    bucketStepMs === undefined
      ? rows(from, to, filter, q.increases === true)
      : // Among whole hours a part begins at any of them, so within a longer step too.
        bucketRows(
          from,
          to,
          filter,
          q.wholeHours === false ? bucketStepMs : HOUR_MS,
        );
  const time = (ms: number) => `${add(new Date(ms))}::timestamptz`;
  const from = time(q.fromMs);
  const to = time(q.toMs);
  const filter = where.join(" AND ") || "true";
  const firstMs = Math.ceil(q.fromMs / HOUR_MS) * HOUR_MS;
  const lastMs = Math.floor(q.toMs / HOUR_MS) * HOUR_MS;
  if (q.wholeHours === false || firstMs >= lastMs) {
    return `(${minutes(from, to)}) ${table}`;
  }
  const first = time(firstMs);
  const last = time(lastMs);
  const within = `hour >= ${first} AND hour < ${last}`;
  const changed = `SELECT DISTINCT hour FROM hour_queue WHERE source = '${table}' AND ${within}`;
  // Changed hours in a row are one part: while the hours stored before an upgrade are added up, that
  // is most of the range.
  const parts = `SELECT min(hour) AS since, max(hour) + interval '1 hour' AS until
                   FROM (SELECT hour, hour - row_number() OVER (ORDER BY hour) * interval '1 hour' AS run FROM (${changed}) c) r GROUP BY run`;
  const columns =
    bucketStepMs === undefined
      ? [...keys, ...Object.keys(sums)].join(", ")
      : "bounds, buckets";
  return `(SELECT hour AS minute, ${columns} FROM ${hours}
            WHERE ${within} AND hour NOT IN (${changed}) AND ${filter}
           UNION ALL
           SELECT minute, ${columns} FROM (SELECT ${from} AS since, ${first} AS until UNION ALL SELECT ${last}, ${to}
                            UNION ALL ${parts}) part
            CROSS JOIN LATERAL (${minutes("part.since", "part.until")} OFFSET 0) m) ${table}`;
}

/** Adds the minutes of `hour` up again, in the caller's transaction. */
export async function addUpHour(
  client: PoolClient,
  source: MinuteTable,
  hour: Date,
): Promise<void> {
  const { hours, keys, sums, rows }: Table = TABLES[source];
  // First: the next statement then sees everything that was written while the hour was queued.
  await client.query("DELETE FROM hour_queue WHERE source = $1 AND hour = $2", [
    source,
    hour,
  ]);
  await client.query(`DELETE FROM ${hours} WHERE hour = $1`, [hour]);
  await client.query("SET LOCAL work_mem = '16MB'");
  const [from, to] = ["$1::timestamptz", "$1::timestamptz + interval '1 hour'"];
  const columns = [...keys, ...Object.keys(sums)].join(", ");
  const added = `SELECT ${keys.join(", ")}, ${Object.entries(sums)
    .map(([column, f]) => `${f}(${column}) AS ${column}`)
    .join(", ")}
       FROM (${rows(from, to, "true", true)}) m
      GROUP BY ${keys.join(", ")}`;
  await client.query(
    source !== "metric_minutes"
      ? `INSERT INTO ${hours} (hour, ${columns}) SELECT ${from}, ${columns} FROM (${added}) a`
      : `INSERT INTO ${hours} (hour, ${columns}, bounds, buckets)
         SELECT ${from}, ${columns}, bounds, buckets FROM (${added}) a
           LEFT JOIN (SELECT series, bounds, array_agg(n ORDER BY i) AS buckets
                        FROM (SELECT series, bounds, i, sum(n) AS n
                                FROM (${bucketRows(from, to, "true", HOUR_MS)}) r, unnest(buckets) WITH ORDINALITY u (n, i)
                               GROUP BY series, bounds, i) s
                       GROUP BY series, bounds) b
             ON kind = 'histogram' AND series = hash_record_extended((${SERIES.join(", ")}, unit), 0)`,
    [hour],
  );
}
