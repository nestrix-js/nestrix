/**
 * The hours of D-147 (`src/storage/hours.ts`) change no answer: what the pages read equals the
 * statements they used before, which read minutes only, while hours are being added up, after late
 * minutes, for ranges that start and end inside an hour, and after retention.
 */
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MetricSeriesResponse } from "@nestrix-js/protocol";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServerConfig } from "../../src/config.js";
import {
  histogramQuantile,
  MetricsService,
} from "../../src/query/metrics.service.js";
import { classOwnTimes, classRollups } from "../../src/query/rollup-sql.js";
import { adder, type Scope, scopeSql } from "../../src/query/scope.js";
import {
  DEFAULT_MIGRATIONS_DIR,
  runMigrations,
} from "../../src/storage/migrate.js";
import {
  dropExpiredPartitions,
  ensurePartitions,
  PartitionManager,
  utcDay,
} from "../../src/storage/partitions.js";
import { SpanRollups } from "../../src/storage/span-rollups.js";
import {
  createTestDb,
  noDatabase,
  random,
  skipReason,
  type TestDb,
} from "../storage/helpers.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.now();
const SEED = Number(process.env.ROLLUP_SEED ?? NOW % 1e9);
const rnd = random(SEED);
const int = (n: number) => Math.floor(rnd() * n);
const pick = <T>(of: readonly T[]) => of[int(of.length)] as T;

const SCOPES: Scope[] = [
  {},
  { service: "a" },
  { environment: "prod" },
  { service: "b", environment: "unset" },
];
const METRICS = ["jobs", "sent", "level"];
const oldest = (days: number) => (utcDay(NOW) - days) * DAY;

/** Sums that were added in another order differ in the last digits. */
const digits = (v: unknown): unknown =>
  typeof v === "number" ? Number(v.toPrecision(10)) : v;
const rounded = <T>(v: T): T =>
  JSON.parse(JSON.stringify(v, (_, x) => digits(x))) as T;

/** Adds calls of some methods to one minute, as the writer and the rollups do. */
async function addCalls(db: pg.Pool, minuteMs: number): Promise<void> {
  const minute = new Date(minuteMs);
  const method = [pick(["a", "b"]), pick(["prod", null]), `C${int(2)}`, "m"];
  await db.query(
    `INSERT INTO class_minutes AS c (minute, service_name, environment, class_name, method_name, class_kind, count, errors, total_ms, max_ms, hist)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '{}')
     ON CONFLICT (minute, service_name, environment, class_name, method_name) DO UPDATE SET
       class_kind = EXCLUDED.class_kind, count = c.count + EXCLUDED.count, errors = c.errors + EXCLUDED.errors,
       total_ms = c.total_ms + EXCLUDED.total_ms, max_ms = greatest(c.max_ms, EXCLUDED.max_ms)`,
    [
      minute,
      ...method,
      pick(["controller", "provider"]),
      1 + int(9),
      int(2),
      rnd() * 90,
      rnd() * 90,
    ],
  );
  await db.query(
    `INSERT INTO class_own_minutes AS c (minute, service_name, environment, class_name, method_name, calls, own_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (minute, service_name, environment, class_name, method_name) DO UPDATE SET
       calls = c.calls + EXCLUDED.calls, own_ms = c.own_ms + EXCLUDED.own_ms`,
    [minute, ...method, int(4) - 1, rnd() * 50 - 5],
  );
}

/** One export of one series: cumulative or delta counters that restart now and then, and a gauge. */
async function addPoint(db: pg.Pool, atMs: number): Promise<void> {
  const metric = pick(METRICS);
  const gauge = metric === "level";
  const delta = metric === "sent";
  const [service, environment] = [pick(["a", "b"]), pick(["prod", null])];
  const queue = pick(["x", "y"]);
  const value = int(1_000);
  await db.query(
    `INSERT INTO metric_minutes AS m (minute, service_name, environment, instance_id, metric_name, series_key, attributes, kind, unit,
            temporality, time_ns, start_ns, last_value, sum_value, count_value, min_value, max_value)
     VALUES (date_trunc('minute', $1::timestamptz), $2, $3, $4, $5, $6, jsonb_build_object('queue', $6::text), $7, '1', $8,
             (extract(epoch FROM $1::timestamptz) * 1000)::bigint * 1000000, $9, $10, $11, $12, $13, $13)
     ON CONFLICT (service_name, environment, metric_name, instance_id, series_key, minute) DO UPDATE SET
       last_value = EXCLUDED.last_value, sum_value = m.sum_value + EXCLUDED.sum_value, count_value = m.count_value + EXCLUDED.count_value,
       min_value = least(m.min_value, EXCLUDED.min_value), max_value = greatest(m.max_value, EXCLUDED.max_value),
       time_ns = greatest(m.time_ns, EXCLUDED.time_ns), start_ns = EXCLUDED.start_ns`,
    [
      new Date(atMs),
      service,
      environment,
      `i-${service}`,
      metric,
      queue,
      gauge ? "gauge" : "counter",
      delta ? "delta" : "cumulative",
      int(8) === 0 ? 2 : 1,
      delta ? null : value,
      gauge || delta ? value : null,
      gauge ? 1 : null,
      gauge ? value : null,
    ],
  );
}

/**
 * One export of a histogram's series: delta, or cumulative since a restart every 77 minutes. What it
 * has is made of its time, as the points are not stored in order.
 */
async function addTook(db: pg.Pool, atMs: number): Promise<void> {
  const [service, environment] = [pick(["a", "b"]), pick(["prod", null])];
  const queue = pick(["x", "y", "z"]);
  const start = Math.floor(atMs / (77 * MIN)) * 77 * MIN;
  const since = queue === "x" ? 3 : Math.floor((atMs - start) / 1000);
  // The bounds change with a restart now and then.
  const bounds = Math.floor(start / (77 * MIN)) % 9 === 0 ? [5, 50] : [1, 10];
  const buckets = [since, Math.floor(since / 7), Math.floor(since / 50)];
  await db.query(
    `INSERT INTO metric_minutes (minute, service_name, environment, instance_id, metric_name, series_key, attributes, kind, unit,
            temporality, time_ns, start_ns, bounds, buckets, hist_count, hist_sum)
     VALUES (date_trunc('minute', $1::timestamptz), $2, $3, $4, 'took', $5, jsonb_build_object('queue', $5::text), 'histogram', 's', $6,
             (extract(epoch FROM $1::timestamptz) * 1000)::bigint * 1000000, $7, $8, $9, $10, 1)
     ON CONFLICT (service_name, environment, metric_name, instance_id, series_key, minute) DO UPDATE SET
       time_ns = EXCLUDED.time_ns, start_ns = EXCLUDED.start_ns, bounds = EXCLUDED.bounds,
       buckets = EXCLUDED.buckets, hist_count = EXCLUDED.hist_count`,
    [
      new Date(atMs),
      service,
      environment,
      `i-${service}`,
      queue,
      queue === "x" ? "delta" : "cumulative",
      start,
      bounds,
      buckets,
      buckets.reduce((a, b) => a + b, 0),
    ],
  );
}

interface Range {
  fromMs: number;
  toMs: number;
  scope: Scope;
}

/** The statements of the pages before D-147. */
async function fromMinutes(db: pg.Pool, q: Range) {
  const values: unknown[] = [new Date(q.fromMs), new Date(q.toMs)];
  const where = [
    "minute >= $1 AND minute < $2",
    ...scopeSql(q.scope, adder(values)),
  ].join(" AND ");
  const rows = async (sql: string) =>
    (await db.query<Record<string, unknown>>(sql, values)).rows;
  return {
    classes: await rows(
      `SELECT class_name AS "className", method_name AS "methodName", class_kind AS "classKind", sum(count)::float8 AS count,
              sum(errors)::float8 AS errors, sum(total_ms) AS "totalMs", max(max_ms) AS "maxMs"
         FROM class_minutes WHERE ${where} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
    ),
    own: await rows(
      `SELECT class_name, method_name, sum(own_ms) / sum(calls) AS own FROM class_own_minutes
        WHERE ${where} GROUP BY 1, 2 HAVING sum(calls) > 0 ORDER BY 1, 2`,
    ),
    instances: await rows(
      `SELECT service_name AS service, environment, instance_id AS "instanceId", min(time_ns)::float8 / 1e6 AS "firstSeenUnixMs",
              max(time_ns)::float8 / 1e6 AS "lastSeenUnixMs"
         FROM metric_minutes WHERE ${where} GROUP BY 1, 2, 3 ORDER BY 1, 2 NULLS FIRST, 3`,
    ),
    names: await rows(
      `SELECT metric_name AS name, kind FROM metric_minutes WHERE ${where} GROUP BY 1, 2 ORDER BY 1`,
    ),
  };
}

async function asPages(db: pg.Pool, metrics: MetricsService, q: Range) {
  const last = { ...q, toMs: q.toMs - 1 };
  const byName = <T>(rows: T[], name: (row: T) => string) =>
    rows.sort((a, b) => (name(a) < name(b) ? -1 : 1));
  const own = await classOwnTimes(db, last);
  const catalog = await metrics.catalog({
    ...q.scope,
    fromUnixMs: q.fromMs,
    toUnixMs: q.toMs,
  });
  return {
    classes: byName(
      await classRollups(db, last),
      (r) => `${r.className} ${r.methodName} ${r.classKind}`,
    ),
    own: byName(
      [...own].flatMap(([class_name, methods]) =>
        [...methods].map(([method_name, ms]) => ({
          class_name,
          method_name,
          own: ms,
        })),
      ),
      (r) => r.class_name,
    ),
    instances: byName(
      catalog.instances.map((i) => ({
        ...i,
        environment: i.environment ?? null,
      })),
      (i) => `${i.service} ${i.environment ?? ""}`,
    ),
    names: catalog.metrics
      .filter((m) => m.app)
      .map((m) => ({ name: m.name, kind: m.kind })),
  };
}

/** A chart's points, with the statement of before D-147: `lag` over all minutes of the range. */
async function seriesFromMinutes(
  db: pg.Pool,
  metric: string,
  q: Range,
  stepMs: number,
): Promise<Map<string, number>> {
  const startMs = Math.floor(q.fromMs / stepMs) * stepMs;
  const values: unknown[] = [
    metric,
    new Date(startMs - stepMs - 10 * MIN),
    new Date(q.toMs),
    stepMs,
    new Date(startMs),
  ];
  const scope = scopeSql(q.scope, adder(values))
    .map((c) => `AND ${c}`)
    .join(" ");
  const series = "service_name, environment, instance_id, series_key";
  const bucket =
    "((extract(epoch FROM minute)::bigint * 1000) / $4::bigint) * $4::bigint";
  const { rows } = await db.query<{ b: string; g: string; v: number | null }>(
    metric === "level"
      ? `SELECT b, g, avg(v) AS v FROM (
           SELECT ${bucket} AS b, series_key AS g, service_name, environment, sum(sum_value) / sum(count_value) AS v
             FROM metric_minutes WHERE metric_name = $1 AND minute >= $2 AND minute < $3 AND minute >= $5 ${scope}
            GROUP BY 1, ${series}) s GROUP BY 1, 2`
      : `SELECT b, g, sum(v) AS v FROM (
           SELECT ${bucket} AS b, series_key AS g, sum(inc) / sum(dt) AS v FROM (
             SELECT *, CASE WHEN temporality = 'delta' THEN sum_value WHEN pl IS NULL THEN NULL
                            WHEN last_value < pl OR start_ns <> ps THEN last_value ELSE last_value - pl END AS inc,
                    CASE WHEN temporality = 'delta' THEN 60::float8 ELSE (time_ns - pt)::float8 / 1e9 END AS dt
               FROM (SELECT *, lag(last_value) OVER w AS pl, lag(start_ns) OVER w AS ps, lag(time_ns) OVER w AS pt
                       FROM metric_minutes WHERE metric_name = $1 AND minute >= $2 AND minute < $3 ${scope}
                     WINDOW w AS (PARTITION BY ${series} ORDER BY minute)) r
              WHERE minute >= $5) i
            WHERE inc IS NOT NULL AND dt > 0 AND dt <= 600 GROUP BY 1, ${series}) s GROUP BY 1, 2`,
    values,
  );
  return new Map(
    rows.flatMap((r) => (r.v === null ? [] : [[`${r.b} ${r.g}`, r.v]])),
  );
}

/** The chart of `took` as before D-151: every minute less the one before it. */
async function tookFromMinutes(db: pg.Pool, q: Range, stepMs: number) {
  const startMs = Math.floor(q.fromMs / stepMs) * stepMs;
  const values: unknown[] = [new Date(startMs - 10 * MIN), new Date(q.toMs)];
  const scope = scopeSql(q.scope, adder(values))
    .map((c) => `AND ${c}`)
    .join(" ");
  const { rows } = await db.query<{
    series: string;
    minute: Date;
    temporality: string;
    time: number;
    start_ns: string;
    bounds: number[];
    buckets: number[];
  }>(
    `SELECT concat_ws('|', service_name, coalesce(environment, '-'), series_key) AS series, minute, temporality,
            time_ns::float8 / 1e9 AS time, start_ns, bounds, buckets
       FROM metric_minutes WHERE metric_name = 'took' AND minute >= $1 AND minute < $2 ${scope} ORDER BY 1, 2`,
    values,
  );
  const sums = new Map<string, number[][]>();
  const steps = Math.ceil((q.toMs - startMs) / stepMs);
  rows.forEach((row, i) => {
    const last = rows[i - 1];
    if (row.minute.getTime() < startMs) return;
    let added = row.buckets;
    if (row.temporality === "cumulative") {
      if (last?.series !== row.series || row.time - last.time > 600) return;
      if (last.start_ns === row.start_ns)
        added = row.buckets.map((n, k) => n - (last.buckets[k] as number));
    }
    const key = row.bounds.join();
    const of = sums.get(key) ?? Array.from({ length: steps }, () => [0, 0, 0]);
    sums.set(key, of);
    const step = Math.floor((row.minute.getTime() - startMs) / stepMs);
    of[step] = (of[step] as number[]).map((n, k) => n + (added[k] as number));
  });
  const total = (of: number[][]) => of.flat().reduce((a, b) => a + b, 0);
  const [bounds, of] = [...sums].sort(
    ([x, a], [y, b]) => total(b) - total(a) || (x < y ? -1 : 1),
  )[0] ?? ["", []];
  return [0.5, 0.95, 0.99].map((p) =>
    Array.from({ length: steps }, (_, k) =>
      histogramQuantile(bounds.split(",").map(Number), of[k] ?? [], p),
    ),
  );
}

const pointsOf = (r: MetricSeriesResponse) =>
  new Map(
    r.series.flatMap((s) =>
      s.values.flatMap((v, k): [string, number][] =>
        v === null ? [] : [[`${r.timestamps[k]} ${s.group}`, v]],
      ),
    ),
  );
const sorted = (points: Map<string, number>) =>
  rounded([...points].sort(([a], [b]) => (a < b ? -1 : 1)));

describe.skipIf(noDatabase)(`hours ${skipReason}`, () => {
  let db: TestDb;
  let partitions: PartitionManager;
  let metrics: MetricsService;
  const errors: unknown[] = [];
  const rollups = () =>
    new SpanRollups(db.pool, partitions, {
      onError: (e) => errors.push(e),
    });
  /** One run: at most one hour is added up. */
  const run = async () => {
    const r = rollups();
    await r.start();
    await r.stop();
  };
  const waiting = async (): Promise<number> => {
    const { rows } = await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM hour_queue WHERE hour <= $1",
      [new Date(Date.now() - 70 * MIN)],
    );
    return rows[0]?.n ?? 0;
  };
  const addUpAll = async () => {
    for (let i = 0; (await waiting()) > 0; i++) {
      if (i > 2_000) throw new Error(`hours left: ${errors.join(", ")}`);
      await run();
    }
  };
  const compare = async (q: Range) => {
    expect(rounded(await asPages(db.pool, metrics, q))).toEqual(
      rounded(await fromMinutes(db.pool, q)),
    );
    const stepMs = pick([HOUR, 2 * HOUR, 7 * MIN, 30 * MIN]);
    for (const metric of METRICS) {
      const chart = await metrics.series({
        metric,
        ...q.scope,
        fromUnixMs: q.fromMs,
        toUnixMs: q.toMs,
        stepMs,
        by: "attr.queue",
      });
      expect(sorted(pointsOf(chart))).toEqual(
        sorted(await seriesFromMinutes(db.pool, metric, q, stepMs)),
      );
    }
    const took = await metrics.series({
      metric: "took",
      ...q.scope,
      fromUnixMs: q.fromMs,
      toUnixMs: q.toMs,
      stepMs,
    });
    expect(rounded(took.series.map((s) => s.values))).toEqual(
      rounded(await tookFromMinutes(db.pool, q, stepMs)),
    );
  };
  const anyRange = (): Range => {
    const fromMs = NOW - Math.floor(rnd() * 40 * HOUR);
    return {
      fromMs,
      toMs: Math.min(NOW, fromMs + MIN + Math.floor(rnd() * 30 * HOUR)),
      scope: pick(SCOPES),
    };
  };
  /** Minutes and points of the last 40 hours, a few of them close to each other. */
  const add = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const at = NOW - Math.floor(rnd() * 40 * HOUR);
      await addCalls(db.pool, Math.floor(at / MIN) * MIN);
      for (let k = int(6); k >= 0; k--) {
        await addPoint(db.pool, Math.min(NOW, at + k * pick([1, 4, 9]) * MIN));
        await addTook(db.pool, Math.min(NOW, at + k * pick([1, 4, 9]) * MIN));
      }
    }
  };

  beforeAll(async () => {
    db = await createTestDb("hours");
    // An upgrade: the first minutes are stored before the hours exist.
    const dir = await mkdtemp(join(tmpdir(), "nestrix-migrations-"));
    await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
    await rm(join(dir, "0031_hours.sql"));
    await rm(join(dir, "0033_histogram_hours.sql"));
    await runMigrations(db.pool, dir);
    await rm(dir, { recursive: true });
    for (const table of ["spans", "class_minutes", "class_own_minutes"].concat(
      "metric_minutes",
    )) {
      for (let day = utcDay(NOW) - 2; day <= utcDay(NOW); day++) {
        await db.pool.query(
          `CREATE TABLE ${table}_p${new Date(day * DAY).toISOString().slice(0, 10).replaceAll("-", "")} PARTITION OF ${table}
             FOR VALUES FROM ('${new Date(day * DAY).toISOString()}') TO ('${new Date((day + 1) * DAY).toISOString()}')`,
        );
      }
    }
    await add(150);
    await runMigrations(db.pool);
    await ensurePartitions(
      db.pool,
      Array.from({ length: 3 }, (_, i) => utcDay(NOW) - i),
    );
    partitions = new PartitionManager(db.pool, { retentionDays: 2 });
    await partitions.start();
    metrics = new MetricsService(db.pool, {
      retentionDays: 2,
      metrics: { enabled: true, all: true },
    } as unknown as ServerConfig);
  });
  afterAll(async () => {
    partitions?.stop();
    await db?.drop();
  });

  it(`equal the minutes at every moment (seed ${SEED})`, async () => {
    // Nothing is added up yet: every hour is read from its minutes.
    for (let i = 0; i < 5; i++) await compare(anyRange());
    for (let i = 0; i < 40; i++) {
      await add(int(4));
      if (i % 10 === 9) await addUpAll();
      else await Promise.all([run(), run()]);
      await compare(anyRange());
    }
    await addUpAll();
    for (let i = 0; i < 10; i++) await compare(anyRange());
    expect(errors).toEqual([]);
  }, 120_000);

  it("are read instead of their minutes once they are added up", async () => {
    const q = { fromMs: NOW - 2 * DAY, toMs: NOW, scope: {} };
    const before = await asPages(db.pool, metrics, q);
    // Nothing takes minutes away, so this is not noticed.
    const day = [new Date(NOW - 30 * HOUR), new Date(NOW - 10 * HOUR)];
    for (const table of ["class_minutes", "class_own_minutes"]) {
      await db.pool.query(
        `CREATE TABLE kept_${table} AS SELECT * FROM ${table} WHERE minute >= $1 AND minute < $2`.replace(
          /\$(\d)/g,
          (_, n) => `'${day[Number(n) - 1]?.toISOString()}'`,
        ),
      );
      await db.pool.query(
        `DELETE FROM ${table} WHERE minute >= $1 AND minute < $2`,
        day,
      );
    }
    expect((await asPages(db.pool, metrics, q)).classes).toEqual(
      before.classes,
    );
    for (const table of ["class_minutes", "class_own_minutes"]) {
      await db.pool.query(`INSERT INTO ${table} SELECT * FROM kept_${table}`);
    }
  });

  it("wait for a writer that found the hour queued, and never make a writer wait", async () => {
    await addUpAll();
    const minute = Math.floor((NOW - 5 * HOUR) / HOUR) * HOUR;
    const q = { fromMs: minute - HOUR, toMs: minute + 2 * HOUR, scope: {} };
    await addCalls(db.pool, minute);
    const writer = await db.pool.connect();
    await writer.query("BEGIN");
    await addCalls(writer as unknown as pg.Pool, minute + MIN);
    const adding = addUpAll();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await compare(q);
    await writer.query("COMMIT");
    writer.release();
    await adding;
    await compare(q);

    // The other way round: the hour is taken out of the queue while a writer comes.
    await addCalls(db.pool, minute);
    const adder = await db.pool.connect();
    await adder.query("BEGIN");
    await adder.query("DELETE FROM hour_queue WHERE hour = $1", [
      new Date(minute),
    ]);
    await addCalls(db.pool, minute + MIN);
    await adder.query("COMMIT");
    adder.release();
    const { rows } = await db.pool.query(
      "SELECT DISTINCT source FROM hour_queue WHERE hour = $1 ORDER BY 1",
      [new Date(minute)],
    );
    expect(rows).toEqual([
      { source: "class_minutes" },
      { source: "class_own_minutes" },
    ]);
    await addUpAll();
    await compare(q);
  });

  it("change with a late minute at the end of the hour before", async () => {
    const hour = Math.floor((NOW - 8 * HOUR) / HOUR) * HOUR;
    const jobs = (atMs: number, value: number) =>
      db.pool.query(
        `INSERT INTO metric_minutes (minute, service_name, instance_id, metric_name, series_key, attributes, kind, unit, temporality, time_ns, start_ns, last_value)
         VALUES ($1, 'late', 'i', 'jobs', 'k', '{"queue":"k"}', 'counter', '1', 'cumulative', $2, 1, $3)`,
        [new Date(atMs), BigInt(atMs) * 1_000_000n, value],
      );
    const rate = async () => {
      const chart = await metrics.series({
        metric: "jobs",
        service: "late",
        fromUnixMs: hour - HOUR,
        toUnixMs: hour + 2 * HOUR,
        stepMs: HOUR,
      });
      return chart.series[0]?.values;
    };
    await jobs(hour - 9 * MIN, 100);
    await jobs(hour, 640);
    await addUpAll();
    expect(await rate()).toEqual([null, 1, null]);
    await jobs(hour - MIN, 520);
    expect((await rate())?.[1]).toBe(2);
    await addUpAll();
    expect((await rate())?.[1]).toBe(2);
  });

  it("are dropped with their minutes", async () => {
    await addCalls(db.pool, oldest(2) + HOUR);
    // Counters that go on over the midnight between a dropped day and the first one kept.
    for (let i = 0; i < 60; i++)
      await addPoint(db.pool, oldest(1) + (i % 6) * MIN - 3 * MIN);
    await addUpAll();
    // One more in an hour that is dropped before it is added up.
    await addCalls(db.pool, oldest(2) + HOUR);
    await dropExpiredPartitions(db.pool, 1);
    await partitions.runOnce();
    await addUpAll();
    for (const table of ["class_hours", "class_own_hours", "metric_hours"]) {
      const { rows } = await db.pool.query<{ first: Date }>(
        `SELECT min(hour) AS first FROM ${table}`,
      );
      expect(rows[0]?.first.getTime(), table).toBeGreaterThanOrEqual(oldest(1));
    }
    // The first hour kept still has what a counter gained over that midnight; its minutes do not.
    // So from the second point of the widest step on.
    await compare({ fromMs: oldest(1) + 2 * HOUR, toMs: NOW, scope: {} });
    expect(errors).toEqual([]);
  });

  it("of two sets of bounds with as many values, the same one is shown whichever comes first", async () => {
    const at = NOW - 20 * MIN;
    for (const [service, sets] of [
      [
        "tie-1",
        [
          [1, 10],
          [5, 50],
        ],
      ],
      [
        "tie-2",
        [
          [5, 50],
          [1, 10],
        ],
      ],
    ] as const) {
      for (const [i, bounds] of sets.entries())
        await db.pool.query(
          `INSERT INTO metric_minutes (minute, service_name, instance_id, metric_name, series_key, attributes, kind, unit, temporality, time_ns, start_ns, bounds, buckets, hist_count, hist_sum)
           VALUES (date_trunc('minute', $1::timestamptz), $2, 'i', 'tied', $3, '{}', 'histogram', 's', 'delta', $4, 1, $5, '{3,0,0}', 3, 1)`,
          [new Date(at), service, `k${i}`, BigInt(at) * 1_000_000n, bounds],
        );
      const chart = await metrics.series({
        metric: "tied",
        service,
        fromUnixMs: at - HOUR,
        toUnixMs: NOW,
        stepMs: HOUR,
      });
      const median = chart.series[0]?.values.filter((v) => v !== null);
      expect(median, service).toEqual([0.5]);
    }
  });

  it("an automatic step above 15 minutes is whole hours", async () => {
    const step = async (days: number) =>
      (
        await metrics.series({
          metric: "jobs",
          fromUnixMs: NOW - days * DAY,
          toUnixMs: NOW,
        })
      ).stepMs / MIN;
    expect([
      await step(1),
      await step(3),
      await step(7),
      await step(30),
    ]).toEqual([4, 12, 60, 120]);
  });
});
