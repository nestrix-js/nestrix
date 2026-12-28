/**
 * The rollups of D-136 hold exactly what a read of all stored spans gives, whatever the order the
 * spans came in, how often the work was cut off, and how many instances did it.
 */
import type {
  AppMapResponse,
  ClassStatsResponse,
  DependenciesResponse,
  ErrorGroupsResponse,
  ErrorInsightsResponse,
  OverviewResponse,
  TraceTimelineResponse,
} from "@nestrix-js/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IngestBatch, IngestSpan } from "../../src/ingest/model.js";
import {
  occurrenceSql,
  occurrencesSql,
  storedOccurrencesSql,
} from "../../src/query/error-sql.js";
import { queriesSql, type StatementRow } from "../../src/query/queries-sql.js";
import { statementRollups } from "../../src/query/rollup-sql.js";
import type { Scope } from "../../src/query/scope.js";
import { runMigrations } from "../../src/storage/migrate.js";
import { PartitionManager } from "../../src/storage/partitions.js";
import {
  GROWN_SPANS,
  MAX_MINUTE_STATEMENTS,
  MAX_MINUTE_TARGETS,
  SpanRollups,
} from "../../src/storage/span-rollups.js";
import { PostgresIngestSink } from "../../src/storage/writer.js";
import {
  batch,
  createTestDb,
  hex,
  noDatabase,
  random,
  type SpanInit,
  skipReason,
  span,
  type TestDb,
} from "../storage/helpers.js";
import { startQueryServer } from "./helpers.js";
import { differences, rawAnswers, rolledUpAnswers } from "./raw-spans.js";

const MIN = 60_000;
const NOW = Math.floor(Date.now() / MIN) * MIN;
const FROM = new Date(NOW - 60 * MIN);
const TO = new Date(NOW + 60 * MIN);
const SEED = Number(process.env.ROLLUP_SEED ?? Date.now() % 1e9);

const rnd = random(SEED);
const int = (n: number) => Math.floor(rnd() * n);
const pick = <T>(of: readonly T[]) => of[int(of.length)] as T;

const SERVICES = ["web", "api", "jobs"];
const OUTBOUND: IngestSpan["attributes"][] = [
  {
    "db.system.name": "postgresql",
    "server.address": "db",
    "server.port": 5432,
    "db.namespace": "shop",
  },
  {
    "db.system": "postgresql",
    "db.query.text": "SELECT 1",
    "db.namespace": "shop",
  },
  { "db.system": "mysql", "db.name": "old", "db.query.text": "SELECT 1" },
  { "db.system.name": "redis", "server.address": "cache" },
  { "messaging.system": "bullmq", "messaging.destination.name": "mail" },
  {
    "http.request.method": "POST",
    "url.full": "https://pay.example.com:8443/v1/charge?id=1",
  },
  {
    "http.method": "GET",
    "server.address": "mail.example.com",
    "server.port": 443,
  },
  { "http.request.method": "GET" },
  {},
];

interface Sent {
  service: string;
  resource: Record<string, string>;
  span: IngestSpan;
}

/** A request through up to three services, with its spans in random order. */
function trace(): Sent[] {
  const traceId = hex(16);
  const out: Sent[] = [];
  // One environment per trace: `traces` keeps the first one it saw, whatever comes later (D-101).
  const environment = pick<Record<string, string>>([
    {},
    { "deployment.environment.name": "prod" },
  ]);
  const add = (service: string, init: Partial<SpanInit>) => {
    const s = span({ traceId, startMs: 0, durationMs: rnd() * 40, ...init });
    if (rnd() < 0.15) {
      s.status = { code: "error" };
      // Few messages, so that a parent and its child often failed with the same exception.
      if (rnd() < 0.8)
        s.events = [
          {
            name: "exception",
            timeUnixNano: s.endTimeUnixNano,
            attributes: {
              "exception.type": "Error",
              "exception.message": pick(["no stock", "no route"]),
              "exception.stacktrace": "Error: at a.ts:1",
              ...(rnd() < 0.3 && { "nestrix.exception.propagated": true }),
            },
          },
        ];
    }
    out.push({
      service,
      resource: { ...environment, "service.version": `${service}-${int(2)}` },
      span: s,
    });
    return s;
  };
  const inside = (service: string, parent: IngestSpan, depth: number) => {
    // A loop, often with a pause in it: one run of calls or two (D-130).
    const pause = pick([0, 900, 1_100]);
    for (let i = pick([0, 0, 0, 3, 6]); i > 0; i--) {
      add(service, {
        parentSpanId: parent.spanId,
        startMs:
          Number(parent.startTimeUnixNano / 1_000_000n) +
          (i > 3 ? pause : 0) +
          i * 2,
        durationMs: rnd() * 40,
        kind: "client",
        attributes: {
          "db.system.name": "postgresql",
          "db.query.text": pick(["SELECT 1", "SELECT 2"]),
        },
      });
    }
    for (let i = int(4); i > 0; i--) {
      const at = {
        parentSpanId: parent.spanId,
        // A child of another host may start before its parent, or in the next minute.
        startMs: Number(parent.startTimeUnixNano / 1_000_000n) + int(20) - 3,
      };
      const what = int(3);
      if (what === 0) {
        const s = add(service, {
          ...at,
          attributes: {
            "nestrix.component": "provider",
            "nestrix.class": pick(["Orders", "Bills"]),
            "nestrix.method": pick(["list", "one"]),
          },
        });
        if (depth < 4) inside(service, s, depth + 1);
      } else if (what === 1) {
        add(service, {
          ...at,
          kind: pick(["client", "client", "producer"]),
          attributes: pick(OUTBOUND),
        });
      } else {
        const call = add(service, {
          ...at,
          kind: pick(["client", "producer"]),
          attributes: pick(OUTBOUND),
        });
        const other = pick(SERVICES);
        for (let n = pick([0, 1, 1, 2]); n > 0; n--) {
          const s = add(other, {
            ...at,
            parentSpanId: call.spanId,
            kind: pick(["server", "consumer"]),
            attributes: {
              "http.request.method": "POST",
              "http.route": "/in",
              "http.response.status_code": 200,
            },
          });
          if (depth < 4) inside(other, s, depth + 1);
        }
      }
    }
  };
  const service = pick(SERVICES);
  const root = add(service, {
    startMs: NOW - int(4) * MIN + pick([0, 0, 59_990]) + int(9),
    durationMs: 5 + rnd() * 300,
    ...pick<Partial<SpanInit>>([
      {
        kind: "server" as const,
        attributes: {
          "http.request.method": "GET",
          "http.route": pick(["/a", "/b/:id"]),
          "http.response.status_code": pick([200, 302, 404, 500]),
        },
      },
      {
        kind: "server" as const,
        attributes: {
          "http.request.method": "GET",
          "http.response.status_code": 404,
        },
      },
      {
        kind: "consumer" as const,
        attributes: { "messaging.system": "bullmq" },
      },
      { kind: "internal" as const, attributes: {} },
    ]),
  });
  inside(service, root, 0);
  // Some spans never arrive.
  return out.filter((s) => s.span === root || rnd() > 0.05);
}

const shuffle = <T>(of: T[]) =>
  of
    .map((v) => [rnd(), v] as const)
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

/** Spans in batches of one service each, spans of one trace often far apart; some come twice. */
function batchesOf(traces: Sent[][]): IngestBatch[] {
  const groups = new Map<string, { of: Sent; spans: IngestSpan[] }>();
  for (const sent of traces) {
    for (const s of sent) {
      const key = `${s.service} ${JSON.stringify(s.resource)} ${int(6)}`;
      const group = groups.get(key) ?? { of: s, spans: [] };
      group.spans.push(s.span);
      groups.set(key, group);
    }
  }
  const all = [...groups.values()].map((g) =>
    batch(g.of.service, g.spans, g.of.resource),
  );
  return shuffle([...all, ...all.filter(() => rnd() < 0.2)]);
}

describe.skipIf(noDatabase)(`span rollups ${skipReason}`, () => {
  let db: TestDb;
  let partitions: PartitionManager;
  let sink: PostgresIngestSink;
  const errors: unknown[] = [];
  const rollups = (pool: pg.Pool = db.pool) =>
    new SpanRollups(pool, partitions, {
      maxWaitMs: 30_000,
      onError: (e) => errors.push(e),
    });
  const compare = async (slowest: boolean) =>
    differences(
      await rawAnswers(db.pool, FROM, TO),
      await rolledUpAnswers(db.pool, FROM, TO),
      slowest,
    );
  /** `error_occurrences` has the rows a read of the spans gives (D-138). */
  const compareErrors = async () => {
    const order = "s.start_time, s.trace_id, s.span_id";
    const { rows: raw } = await db.pool.query(
      occurrencesSql(`WHERE ${occurrenceSql("s")}`, order, "ALL"),
    );
    const { rows: stored } = await db.pool.query(
      storedOccurrencesSql("", order, 1e6),
    );
    expect(stored.length).toBeGreaterThan(50);
    expect(stored).toEqual(
      raw.map(({ ingest_seq: _, root_attributes: __, ...row }) => row),
    );
  };
  /** `statement_minutes` gives the Queries page what a read of the spans gives (D-144). */
  const compareStatements = async () => {
    for (const scope of [
      {},
      { environment: "prod" },
      { service: "api" },
      { service: "web", environment: "unset" },
    ] as Scope[]) {
      const range = { scope, sort: "count", limit: 50 } as const;
      const { text, values } = queriesSql({ ...range, from: FROM, to: TO });
      const { rows: raw } = await db.pool.query<StatementRow>(text, values);
      const stored = await statementRollups(db.pool, {
        ...range,
        fromMs: FROM.getTime(),
        toMs: TO.getTime(),
      });
      // p95 is an estimate; the examples are the slowest of a minute, so only the first is sure;
      // of traces that repeated it as often either may be named; a minute has no order in it.
      const sure = (r: StatementRow) => ({
        of: `${r.sys} ${r.stmt}`,
        n: r.n,
        errors: r.errors,
        // The minutes count a trace, and a loop, in each service that ran the statement.
        ...(scope.service !== undefined && {
          traces: r.traces,
          repeated: r.repeated,
          times: r.rep_times ?? 0,
        }),
        slowest: r.examples[0],
        max: Math.round(r.max_ns),
        total: Math.round(r.total_ns / 1e3),
      });
      const byName = (rows: StatementRow[]) =>
        rows.map(sure).sort((a, b) => (a.of < b.of ? -1 : 1));
      expect(raw.length).toBe(3);
      expect(byName(stored)).toEqual(byName(raw));
      for (const r of stored) {
        const exact = raw.find((o) => o.stmt === r.stmt && o.sys === r.sys);
        expect(r.p95_ns).toBeGreaterThan((exact?.p95_ns ?? 0) / 2.6);
        expect(r.p95_ns).toBeLessThan((exact?.p95_ns ?? 0) * 2.6);
      }
    }
  };
  /** Runs from the oldest state until everything is in. */
  const fill = async (r: SpanRollups) => {
    for (
      let i = 0;
      (await r.fresh()) !== 0 ||
      (await r.freshStatements()) !== 0 ||
      (await r.freshErrors()) !== 0;
      i++
    ) {
      if (i > 50) throw new Error(`not filled: ${errors.join(", ")}`);
      await r.start();
      await r.stop();
      r = rollups();
    }
  };

  beforeAll(async () => {
    db = await createTestDb("spanrollups");
    await runMigrations(db.pool);
    partitions = new PartitionManager(db.pool, { retentionDays: 7 });
    await partitions.start();
    sink = new PostgresIngestSink(db.pool, partitions);
  });
  afterAll(async () => {
    partitions?.stop();
    await db?.drop();
  });

  it(`equals the raw read after late spans, repeats, two instances and a crash (seed ${SEED})`, async () => {
    await fill(rollups());
    const both = (r: SpanRollups) =>
      Promise.all([r.fresh(), r.freshStatements(), r.freshErrors()]);
    const dying = new pg.Pool({ connectionString: db.url });
    dying.on("connect", (client) => {
      const query = client.query.bind(client) as (...a: unknown[]) => unknown;
      client.query = ((...a: unknown[]) => {
        if (
          /^(UPDATE (rollup|statement)_state|INSERT INTO error_occ)/.test(
            String(a[0]),
          )
        )
          throw new Error("crash");
        return query(...a);
      }) as typeof client.query;
    });
    for (const b of batchesOf(Array.from({ length: 150 }, trace))) {
      await sink.write(b);
      const what = int(6);
      if (what === 0) await both(rollups());
      if (what === 1) await Promise.all([both(rollups()), both(rollups())]);
      if (what === 2) await both(rollups(dying));
    }
    expect(errors.map(String).filter((e) => e !== "Error: crash")).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
    await dying.end();
    await fill(rollups());
    expect(await compare(false)).toEqual([]);
    await compareErrors();
    await compareStatements();
  });

  it("takes the spans of a large trace that keeps growing in turn, not before a page", async () => {
    // A lock renewed by a timer that a job started 20 minutes ago: each renewal is in its trace.
    const traceId = hex(16);
    const start = NOW - 20 * MIN;
    const job = span({ traceId, startMs: start, durationMs: 900 });
    const renewal = (i: number) => {
      const renew = span({
        traceId,
        parentSpanId: job.spanId,
        startMs: start + i * 1_500,
        durationMs: 2,
        attributes: { "nestrix.class": "Locks", "nestrix.method": "renew" },
      });
      const update = span({
        traceId,
        parentSpanId: renew.spanId,
        startMs: start + i * 1_500,
        durationMs: 1,
        kind: "client",
        attributes: {
          "db.system.name": "postgresql",
          "db.query.text": "SELECT 2",
        },
      });
      return [renew, update];
    };
    const calls = async () => {
      const { rows } = await db.pool.query(
        `SELECT (SELECT sum(calls)::int FROM class_own_minutes WHERE class_name = 'Locks') AS renewals,
                (SELECT count(*)::int FROM rollup_queue) AS waiting, (SELECT count(*)::int FROM statement_queue) AS statements`,
      );
      return rows[0];
    };
    const page = async () => {
      await rollups().fresh();
      await rollups().freshStatements();
    };
    const run = async () => {
      const r = rollups();
      await r.start();
      await r.stop();
    };
    let n = 0;
    const renew = (times: number) => {
      const spans = Array.from({ length: times }, () => renewal(++n)).flat();
      return sink.write(batch("jobs", spans));
    };
    await sink.write(batch("jobs", [job]));
    await page();
    await renew(GROWN_SPANS / 2 + 1);
    for (let i = 0; i < 5; i++) {
      await page();
      expect(await calls()).toMatchObject({ waiting: 1, statements: 1 });
      const before = n;
      await renew(i === 3 ? 3 : 1);
      await page();
      // It waits in one row, however often it grew.
      expect(await calls()).toMatchObject({ waiting: 1, statements: 1 });
      if (i === 2) continue;
      await run();
      expect(await calls()).toEqual({ renewals: n, waiting: 0, statements: 0 });
      expect(n).toBeGreaterThan(before);
      expect(await compare(false)).toEqual([]);
      await compareStatements();
      await renew(1);
    }
    await page();
    await run();
    expect(await compare(false)).toEqual([]);
    await compareStatements();
  });

  it("fills from what was stored before it, while spans still come in", async () => {
    const more = batchesOf(Array.from({ length: 60 }, trace));
    for (const b of more.splice(0, more.length / 2)) await sink.write(b);
    // As right after the upgrade of a database with spans.
    await db.pool.query(
      "TRUNCATE rollup_state, rollup_queue, kind_minutes, class_own_minutes, call_minutes, trace_minutes",
    );
    await db.pool.query(
      "TRUNCATE statement_state, statement_queue, statement_minutes, statement_texts",
    );
    await db.pool.query("TRUNCATE error_occurrences, error_occurrence_queue");
    await db.pool.query(
      "UPDATE error_occurrence_state SET complete_from = 'infinity'",
    );
    await Promise.all([
      fill(rollups()),
      (async () => {
        for (const b of more) await sink.write(b);
      })(),
    ]);
    await fill(rollups());
    expect(await compare(false)).toEqual([]);
    await compareErrors();
    await compareStatements();
    const { rows } = await db.pool.query(
      "SELECT (SELECT count(*) FROM rollup_queue)::int AS n, (SELECT count(*) FROM statement_queue)::int AS s, (SELECT count(*) FROM error_occurrence_queue)::int AS e",
    );
    expect(rows[0]).toEqual({ n: 0, s: 0, e: 0 });
  });

  it("answers the error groups the same before and after the copy", async () => {
    const server = await startQueryServer(db.url);
    try {
      const groups = async () => {
        const { groups } = await server.json<ErrorGroupsResponse>(
          "/api/v1/errors/groups?windowMinutes=60",
        );
        // `series` moves with the clock.
        return groups.map(({ series: _, ...group }) => group);
      };
      await fill(rollups());
      const stored = await groups();
      expect(stored.length).toBeGreaterThan(1);
      await server.app.get(SpanRollups).stop();
      await db.pool.query("TRUNCATE error_occurrences");
      expect(await groups()).toEqual([]);
      await db.pool.query(
        "UPDATE error_occurrence_state SET complete_from = 'infinity'",
      );
      expect(await groups()).toEqual(stored);
      await fill(rollups());
      expect(await groups()).toEqual(stored);
    } finally {
      await server.close();
    }
  });

  it("answers the timeline and the error insights the same from the minutes and from the traces", async () => {
    const server = await startQueryServer(db.url);
    const range = `fromUnixMs=${NOW - 60 * MIN}&toUnixMs=${NOW + 4 * MIN}`;
    const answers = () =>
      Promise.all([
        ...[
          "",
          "&service=api",
          "&environment=unset",
          "&route=%2Fa",
          "&method=get",
          "&release=web-1",
          "&service=web&route=%2Fa&status=5xx",
        ].map(async (q) => {
          const { buckets } = await server.json<TraceTimelineResponse>(
            `/api/v1/traces/timeline?${range}${q}`,
          );
          return buckets;
        }),
        ...["", "?service=api", "?environment=prod", "?route=%2Fa"].map(
          async (q) => {
            const { heatmap, releases, total } =
              await server.json<ErrorInsightsResponse>(
                `/api/v1/errors/insights${q}`,
              );
            return { heatmap, releases, total };
          },
        ),
      ]);
    // The minutes are read whole: no trace starts later in the last one than the clock says.
    vi.useFakeTimers({ toFake: ["Date"], now: NOW + 5 * MIN });
    try {
      await fill(rollups());
      const minutes = await answers();
      await server.app.get(SpanRollups).stop();
      await db.pool.query(
        "UPDATE error_occurrence_state SET complete_from = 'infinity'",
      );
      await db.pool.query(
        `UPDATE rollup_state SET from_trace = ${2n ** 63n - 1n}, covered_from = NULL`,
      );
      await db.pool.query("TRUNCATE trace_minutes, error_occurrences");
      expect(await answers()).toEqual(minutes);
      // The minutes were read, not the traces, when they were there.
      await db.pool.query("UPDATE rollup_state SET from_trace = 0");
      expect(await answers()).not.toEqual(minutes);
    } finally {
      vi.useRealTimers();
      await db.pool.query(
        "TRUNCATE rollup_state, rollup_queue, kind_minutes, class_own_minutes, call_minutes",
      );
      await fill(rollups());
      await server.close();
    }
  });

  it("does nothing more once it is stopped, also in the middle of a run", async () => {
    const timer = rollups();
    let over = false;
    const run = timer.start().then(() => {
      over = true;
    });
    await timer.stop();
    expect(over).toBe(true);
    await run;
  });

  it("says so on the pages while a window is not filled", async () => {
    const server = await startQueryServer(db.url);
    // Some spans start later than now: with the clock running, the next minute's came in between.
    vi.useFakeTimers({ toFake: ["Date"], now: NOW + 5 * MIN });
    try {
      const pages = async () => {
        const [map, dependencies, classes, overview] = await Promise.all([
          server.json<AppMapResponse>("/api/v1/map?windowMinutes=60"),
          server.json<DependenciesResponse>(
            "/api/v1/dependencies?windowMinutes=60",
          ),
          server.json<ClassStatsResponse>("/api/v1/classes?windowMinutes=60"),
          server.json<OverviewResponse>("/api/v1/overview?windowMinutes=60"),
        ]);
        return { map, dependencies, classes, overview };
      };
      const full = await pages();
      expect(full.map.edges.length).toBeGreaterThan(0);
      expect(full.map.truncated).toBeUndefined();
      expect(full.classes.ownTimeTruncated).toBeUndefined();

      await server.app.get(SpanRollups).stop();
      await db.pool.query(
        "TRUNCATE rollup_state, rollup_queue, kind_minutes, class_own_minutes, call_minutes, trace_minutes",
      );
      const none = await pages();
      expect(none.map).toMatchObject({ truncated: true, edges: [] });
      expect(none.dependencies).toMatchObject({
        truncated: true,
        dependencies: [],
      });
      expect(none.classes.ownTimeTruncated).toBe(true);
      expect(none.classes.classes.map((c) => c.calls)).toEqual(
        full.classes.classes.map((c) => c.calls),
      );
      expect(none.overview.status).not.toEqual(full.overview.status);
      expect(none.overview.previousCovered).toBe(false);

      await fill(rollups());
      const again = await pages();
      const calls = (map: AppMapResponse) =>
        map.edges.map((e) => `${e.from} ${e.to} ${e.calls} ${e.errors}`).sort();
      expect(calls(again.map)).toEqual(calls(full.map));
      expect(again.map.truncated).toBeUndefined();
      expect(again.overview.status).toEqual(full.overview.status);
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it("keeps at most 200 targets a minute, and counts the others together", async () => {
    const startMs = NOW + MIN;
    const calls = (from: number, n: number) =>
      batch(
        "wide",
        Array.from({ length: n }, (_, i) =>
          span({
            traceId: hex(16),
            startMs,
            durationMs: 1,
            kind: "client",
            attributes: {
              "http.request.method": "GET",
              "server.address": `t${from + i}.example.com`,
            },
          }),
        ),
      );
    for (const [from, n] of [
      [0, 150],
      [100, 150],
      [240, 60],
    ] as const) {
      await sink.write(calls(from, n));
      await rollups().fresh();
    }
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n, sum(calls)::int AS calls, sum(calls) FILTER (WHERE target = '{}')::int AS rest
         FROM call_minutes WHERE service_name = 'wide'`,
    );
    expect(rows[0].calls).toBe(360);
    expect(rows[0].n).toBeLessThanOrEqual(MAX_MINUTE_TARGETS + 1);
    expect(rows[0].rest).toBeGreaterThanOrEqual(100);
  });

  it("keeps at most 500 statements a minute, and the page says some are missing", async () => {
    const startMs = NOW + MIN;
    const calls = (from: number, n: number) =>
      batch(
        "chatty",
        Array.from({ length: n }, (_, i) =>
          span({
            traceId: hex(16),
            startMs,
            durationMs: 1,
            kind: "client",
            attributes: {
              "db.system.name": "postgresql",
              "db.query.text": `SELECT ${from + i}`,
            },
          }),
        ),
      );
    for (const [from, n] of [
      [0, 400],
      [300, 300],
      [590, 60],
    ] as const) {
      await sink.write(calls(from, n));
      await rollups().freshStatements();
    }
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n, sum(calls)::int AS calls, sum(calls) FILTER (WHERE key = 0)::int AS rest
         FROM statement_minutes WHERE service_name = 'chatty'`,
    );
    expect(rows[0].calls).toBe(760);
    expect(rows[0].n).toBeLessThanOrEqual(MAX_MINUTE_STATEMENTS + 1);
    expect(rows[0].rest).toBeGreaterThanOrEqual(150);
    const read = await statementRollups(db.pool, {
      fromMs: startMs,
      toMs: startMs,
      scope: { service: "chatty" },
      sort: "count",
      limit: 1000,
    });
    expect(read.length).toBe(rows[0].n - 1);
    expect(read.every((r) => r.truncated && r.stmt.startsWith("SELECT "))).toBe(
      true,
    );
  });
});
