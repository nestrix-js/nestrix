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
 * A `FROM` item with the rows of `table` between `fromMs` and `toMs` (not included) that match
 * `where`. The rows of an hour that is up to date come as one, with the hour as its `minute`; not
 * without `wholeHours`, for a chart whose points are not whole hours. `increases`: with the
 * `increase` and `seconds` of counters.
 */
export function minuteRows(
  table: MinuteTable,
  q: {
    fromMs: number;
    toMs: number;
    wholeHours?: boolean;
    increases?: boolean;
  },
  where: readonly string[],
  add: (value: unknown) => string,
): string {
  const { hours, keys, sums, rows }: Table = TABLES[table];
  const minutes = (from: string, to: string) =>
    rows(from, to, filter, q.increases === true);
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
  const columns = [...keys, ...Object.keys(sums)].join(", ");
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
  await client.query(
    `INSERT INTO ${hours} (hour, ${keys.join(", ")}, ${Object.keys(sums).join(", ")})
     SELECT $1::timestamptz, ${keys.join(", ")}, ${Object.entries(sums)
       .map(([column, f]) => `${f}(${column})`)
       .join(", ")}
       FROM (${rows("$1::timestamptz", "$1::timestamptz + interval '1 hour'", "true", true)}) m
      GROUP BY ${keys.join(", ")}`,
    [hour],
  );
}
