/**
 * The request list and its timeline read `trace_facts` (D-150), not `traces`: every filter and pair
 * of filters gives the traces that have it, whatever order their spans came in, also while the
 * traces stored before the upgrade are still added.
 */
import "reflect-metadata";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceListResponse } from "@nestrix-js/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IngestSpan } from "../../src/ingest/model.js";
import type { Values } from "../../src/query/params.js";
import { QueryService } from "../../src/query/query.service.js";
import {
  DEFAULT_MIGRATIONS_DIR,
  runMigrations,
} from "../../src/storage/migrate.js";
import {
  dayBound,
  PartitionManager,
  partitionName,
  utcDay,
} from "../../src/storage/partitions.js";
import { SpanRollups } from "../../src/storage/span-rollups.js";
import { PostgresIngestSink } from "../../src/storage/writer.js";
import {
  batch,
  createTestDb,
  hex,
  noDatabase,
  random,
  skipReason,
  span,
  type TestDb,
} from "../storage/helpers.js";
import { type QueryServer, startQueryServer } from "./helpers.js";

const MIN = 60_000;
const DAY = 1440 * MIN;
const NOW = Math.floor(Date.now() / MIN) * MIN;
const SEED = Number(process.env.FACTS_SEED ?? Date.now() % 1e9);
const rnd = random(SEED);
const int = (n: number) => Math.floor(rnd() * n);
const pick = <T>(of: readonly T[]) => of[int(of.length)] as T;

/** A row of `traces`, for an answer that owes nothing to the queries. */
interface Row {
  trace_id: string;
  start_ms: number;
  duration_ms: number;
  service_name: string;
  environment: string | null;
  http_method: string | null;
  http_route: string | null;
  http_status: number | null;
  is_error: boolean;
  trace_type: string;
  release: string | null;
  has_job: boolean;
  has_errors: boolean | null;
  error_count: number;
  user_id: string | null;
  indexed_attributes: Record<string, string> | null;
  span_names: string[];
  request_ids: string[] | null;
}

const STATUS: Record<string, (r: Row) => boolean> = {
  error: (r) => r.is_error,
  ok: (r) => !r.is_error && (r.http_status ?? 0) < 400,
  "4xx": (r) => Math.floor((r.http_status ?? 0) / 100) === 4,
  "5xx": (r) => Math.floor((r.http_status ?? 0) / 100) === 5,
};
const PASSES: Record<string, (r: Row, value: string) => boolean> = {
  route: (r, v) => r.http_route === v,
  method: (r, v) => r.http_method?.toUpperCase() === v.toUpperCase(),
  status: (r, v) => (STATUS[v] as (r: Row) => boolean)(r),
  minDurationMs: (r, v) => r.duration_ms >= Number(v),
  maxDurationMs: (r, v) => r.duration_ms <= Number(v),
  search: (r, v) =>
    [r.http_route ?? "", ...r.span_names].some((n) =>
      n.toLowerCase().includes(v.toLowerCase()),
    ) || (r.request_ids ?? []).includes(v),
  type: (r, v) => (v === "job" ? r.has_job : r.trace_type === v),
  release: (r, v) => r.release === v,
  user: (r, v) => r.user_id === v,
  hasErrors: (r, v) =>
    String((r.has_errors ?? r.error_count > 0) || r.is_error) === v,
  service: (r, v) => r.service_name === v,
  environment: (r, v) => (r.environment ?? "unset") === v,
  "attr.tenant.id": (r, v) => r.indexed_attributes?.["tenant.id"] === v,
  fromUnixMs: (r, v) => r.start_ms >= Number(v),
  toUnixMs: (r, v) => r.start_ms <= Number(v),
};
const FILTERS: Array<[string, string | number]> = [
  ["route", "/a"],
  ["route", "/nowhere"],
  ["method", "get"],
  ["method", "POST"],
  ["status", "error"],
  ["status", "ok"],
  ["status", "4xx"],
  ["status", "5xx"],
  ["minDurationMs", 150],
  ["maxDurationMs", 40.5],
  ["search", "OrDers"],
  ["search", "/b/:id"],
  ["search", "req-7"],
  ["search", "is nowhere"],
  ["type", "http"],
  ["type", "job"],
  ["release", "1.0.1"],
  ["user", "u3"],
  ["user", "nobody"],
  ["hasErrors", "true"],
  ["hasErrors", "false"],
  ["service", "web"],
  ["environment", "prod"],
  ["environment", "unset"],
  ["attr.tenant.id", "acme"],
  ["fromUnixMs", NOW - 100 * MIN],
  ["toUnixMs", NOW - 50 * MIN - 500],
];
/** Not filters of the timeline. */
const LIST_ONLY = /^(min|max)DurationMs$|UnixMs$/;

/** The spans of a request; some come much later, and the root is often among them. */
function trace(n: number, startMs: number): IngestSpan[] {
  const traceId = hex(16);
  const failed = rnd() < 0.2;
  const status = pick([200, 200, 302, 404, 422, 500]);
  const root = span({
    traceId,
    name: `GET /${n % 3}`,
    startMs,
    durationMs: rnd() * 200,
    ...(rnd() < 0.8
      ? {
          kind: "server" as const,
          attributes: {
            "http.request.method": pick(["GET", "get", "POST"]),
            "http.route": pick(["/a", "/b/:id"]),
            "http.response.status_code": status,
            ...(rnd() < 0.8 && { "user.id": `u${int(6)}` }),
            ...(rnd() < 0.8 && { "tenant.id": pick(["acme", "globex"]) }),
            ...(rnd() < 0.5 && {
              "http.request.header.x-request-id": [`req-${int(20)}`],
            }),
          },
        }
      : {
          kind: "consumer" as const,
          attributes: { "messaging.system": "bullmq" },
        }),
    ...(status === 500 && { status: { code: "error" as const } }),
  });
  const inside = Array.from({ length: int(4) }, (_, i) =>
    span({
      traceId,
      parentSpanId: root.spanId,
      name: `${pick(["Orders", "Bills"])}.${pick(["list", "one"])}`,
      startMs: startMs + i,
      durationMs: 1,
      ...(failed && i === 0 && { status: { code: "error" as const } }),
    }),
  );
  return [...inside, root];
}

describe.skipIf(noDatabase)(`trace facts (seed ${SEED}) ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  let service: QueryService;
  let sink: PostgresIngestSink;
  let partitions: PartitionManager;
  let rows: Row[];
  let step: () => Promise<boolean>;

  /** Stores requests that started at these times, in batches with late spans and repeats. */
  const store = async (starts: number[]) => {
    const parts: IngestSpan[][] = [[], [], []];
    for (const [i, startMs] of starts.entries())
      for (const s of trace(i, startMs)) {
        (parts[int(3)] as IngestSpan[]).push(s);
        if (rnd() < 0.1) (parts[int(3)] as IngestSpan[]).push(s);
      }
    for (const spans of parts) {
      const web = spans.filter((s) => Number.parseInt(s.traceId, 16) % 3 > 0);
      const jobs = spans.filter((s) => !web.includes(s));
      await sink.write(
        batch("web", web, {
          "deployment.environment.name": "prod",
          "service.version": `1.0.${int(2)}`,
        }),
      );
      await sink.write(batch("jobs", jobs));
    }
    rows = (
      await db.pool.query<Row>(
        `SELECT *, start_ns / 1000 / 1000.0::float8 AS start_ms, duration_ns / 1e6::float8 AS duration_ms
           FROM traces ORDER BY seq DESC`,
      )
    ).rows;
  };
  const expected = (v: Values) =>
    rows.filter((r) =>
      Object.entries(v).every(([k, value]) =>
        (PASSES[k] as (r: Row, v: string) => boolean)(r, String(value)),
      ),
    );
  const ids = (list: TraceListResponse) => list.items.map((t) => t.traceId);
  /** Every filter alone, and one in `every` pairs: the list by pages, and the timeline. */
  const compare = async (every = 8) => {
    const wrong: string[] = [];
    let found = 0;
    const check = async (v: Values) => {
      const all = expected(v);
      found += all.length;
      const limit = Math.max(5, Math.ceil(all.length / 2));
      const first = await service.listTraces({ ...v, limit });
      const rest = first.older
        ? await service.listTraces({ ...v, limit: 500, before: first.older })
        : undefined;
      const got = [...ids(first), ...(rest ? ids(rest) : [])];
      if (
        String(got) !== String(all.map((r) => r.trace_id)) ||
        rest?.older ||
        first.searchedToUnixMs !== undefined
      )
        wrong.push(`list ${JSON.stringify(v)}: ${got.length}/${all.length}`);
      if (Object.keys(v).some((k) => LIST_ONLY.test(k))) return;
      const windowMinutes = 360;
      const { buckets } = await service.timeline(
        { ...v, windowMinutes },
        { windowMinutes, now: NOW + MIN },
      );
      const inBucket = buckets.map((b, i) => {
        const to = buckets[i + 1]?.startUnixMs ?? NOW + MIN;
        const of = all.filter(
          (r) => r.start_ms >= b.startUnixMs && r.start_ms < to,
        );
        const failed = of.filter(
          (r) => r.is_error || (r.http_status ?? 0) >= 500,
        ).length;
        const clientError = of.filter(
          (r) => !r.is_error && STATUS["4xx"]?.(r),
        ).length;
        return [of.length - failed - clientError, clientError, failed];
      });
      const got2 = buckets.map((b) => [b.ok, b.clientError, b.serverError]);
      if (String(got2) !== String(inBucket))
        wrong.push(`timeline ${JSON.stringify(v)}: ${got2} not ${inBucket}`);
    };
    for (const [i, [name, value]] of FILTERS.entries()) {
      await check({ [name]: value });
      for (const [other, otherValue] of FILTERS.slice(i + 1))
        if (other !== name && int(every) === 0)
          await check({ [name]: value, [other]: otherValue });
    }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(500);
  };
  const from = async () =>
    Number(
      (await db.pool.query("SELECT from_trace FROM trace_facts_state")).rows[0]
        .from_trace,
    );

  beforeAll(async () => {
    db = await createTestDb("tracefacts");
    server = await startQueryServer(db.url, true, true, {
      NESTRIX_INDEXED_ATTRIBUTES: "tenant.id",
    });
    service = server.app.get(QueryService);
    // The steps are taken here, one by one.
    await server.app.get(SpanRollups).stop();
    // Nor is `trace_minutes` kept here: without its state the timeline does not read it.
    await db.pool.query("TRUNCATE rollup_state");
    partitions = new PartitionManager(db.pool, { retentionDays: 30 });
    await partitions.start();
    const rollups = new SpanRollups(db.pool, partitions);
    step = () =>
      (
        rollups as unknown as { addOlderFacts(): Promise<boolean> }
      ).addOlderFacts();
    sink = server.app.get(PostgresIngestSink);
  }, 60_000);
  afterAll(async () => {
    partitions?.stop();
    await server?.close();
    await db?.drop();
  });
  const some = (n: number, first = NOW - 170 * MIN) =>
    Array.from({ length: n }, () => first + rnd() * (NOW - first));

  it("every filter and pair gives the traces that have it", async () => {
    expect(await from()).toBe(0);
    await store(some(150));
    await compare(1);
  }, 90_000);

  it("counts each trace once in its last minute and kind", async () => {
    const { rows: wrong } = await db.pool.query(
      `SELECT minute, kind, sum(traces) FROM (
         SELECT minute, kind, traces FROM trace_kind_minutes
         UNION ALL
         SELECT to_timestamp(start_ns / 60000000000 * 60), kind, -1 FROM trace_facts) t
        GROUP BY 1, 2 HAVING sum(traces) <> 0`,
    );
    expect(wrong).toEqual([]);
  });

  /** Two releases per route (D-152), against the rows of `traces`. */
  const compareReleases = async () => {
    for (const scope of [{}, { service: "web" }, { environment: "unset" }]) {
      const { mode, routes } = await service.releaseCompare(
        "1.0.0",
        "1.0.1",
        scope,
      );
      expect(mode).toBe("release");
      const side = (release: string, method: string, route: string) => {
        const of = expected({ type: "http", release, route, ...scope })
          .filter((r) => r.http_method === method)
          .sort((a, b) => a.duration_ms - b.duration_ms);
        const rank = (p: number) =>
          of.length === 0
            ? 0
            : Math.round(
                (of[Math.ceil(of.length * p) - 1] as Row).duration_ms * 1e3,
              ) / 1e3;
        return {
          count: of.length,
          errors: of.filter((r) => r.is_error).length,
          p50Ms: rank(0.5),
          p95Ms: rank(0.95),
        };
      };
      for (const r of routes)
        expect(r).toMatchObject({
          before: side("1.0.0", r.method, r.route),
          after: side("1.0.1", r.method, r.route),
        });
      const total = expected({ type: "http", ...scope }).filter(
        (r) => r.release !== null && r.http_route !== null,
      ).length;
      expect(
        routes.reduce((n, r) => n + r.before.count + r.after.count, 0),
      ).toBe(total);
      if (!("environment" in scope)) expect(total).toBeGreaterThan(50);
    }
  };

  it("compares two releases from the facts as from the traces", async () => {
    const read = vi.spyOn(
      service as unknown as { rows(text: string): Promise<unknown> },
      "rows",
    );
    await compareReleases();
    expect(
      read.mock.calls.some(([q]) => q.includes("FROM trace_facts f")),
    ).toBe(true);
    read.mockRestore();
  });

  it("live updates: what came after the head, and only that", async () => {
    const head = (await service.listTraces({ limit: 1 })).head as string;
    const before = new Set(rows.map((r) => r.trace_id));
    await store(some(30, NOW - 5 * MIN));
    for (const v of [{ hasErrors: "true" }, { search: "orders" }] as Values[]) {
      const list = await service.listTraces({ ...v, limit: 500, after: head });
      const fresh = expected(v).filter((r) => !before.has(r.trace_id));
      expect(fresh.length).toBeGreaterThan(0);
      expect(ids(list)).toEqual(fresh.map((r) => r.trace_id));
      expect(list).toMatchObject({ reset: false, older: null });
      const few = await service.listTraces({ ...v, limit: 1, after: head });
      expect(few.reset).toBe(fresh.length > 1);
      const none = await service.listTraces({
        ...v,
        limit: 5,
        after: few.head as string,
      });
      expect(none).toMatchObject({ items: [], reset: false, older: null });
    }
  });

  it("answers the same while the traces stored before are added", async () => {
    // As right after the upgrade of a database with traces.
    await db.pool.query(
      `TRUNCATE trace_facts, trace_kinds, trace_tags, trace_texts, trace_kind_minutes`,
    );
    await db.pool.query(
      "UPDATE trace_facts_state SET from_trace = (SELECT max(seq) + 1 FROM traces)",
    );
    await compare();
    await store(some(20));
    await compare();
    // Half of them, as after a first step.
    await db.pool.query(
      `WITH half AS (SELECT traces t, seq FROM traces WHERE seq >= $1)
       UPDATE trace_facts_state SET from_trace = $1 FROM (
         SELECT nestrix_add_trace_facts(ARRAY(SELECT t FROM half))) x`,
      [Math.floor((await from()) / 2)],
    );
    await compare();
    await compareReleases();
    while (await step());
    expect(await from()).toBe(0);
    await compare();
  });

  it("a user id too long for a b-tree does not stop ingest", async () => {
    const long = hex(4000);
    await sink.write(
      batch("web", [
        span({
          traceId: hex(16),
          startMs: NOW - MIN,
          durationMs: 1,
          kind: "server",
          attributes: { "user.id": long },
        }),
      ]),
    );
    expect(
      ids(await service.listTraces({ user: long, limit: 5 })),
    ).toHaveLength(1);
    await store([]);
  });

  it("a day of the previous release without the tables does not stop ingest", async () => {
    const day = utcDay(NOW - 9 * DAY);
    await db.pool.query(
      `CREATE TABLE ${partitionName("traces", day)} PARTITION OF traces
         FOR VALUES FROM ('${dayBound(day)}') TO ('${dayBound(day + 1)}')`,
    );
    await db.pool.query(
      `INSERT INTO traces (trace_id, partition_time, seq, root_span_id, resource_id, service_name, name, kind,
          start_time, start_ns, duration_ns, http_method, http_route, is_error, trace_type, span_count,
          error_count, services, span_names, has_job, has_errors)
        SELECT md5('late'), at, nextval('traces_seq'), '1', (SELECT min(id) FROM resources), 'web', 'late',
               'server', at, (extract(epoch FROM at) * 1e9)::bigint, 1000000, 'GET', '/late', false, 'http', 1,
               0, ARRAY['web'], ARRAY['late'], false, false
          FROM (SELECT $1::timestamptz AS at) t`,
      [`${dayBound(day)}`],
    );
    const late = { route: "/late", limit: 5 };
    expect(await from()).toBeGreaterThan(0);
    expect(ids(await service.listTraces(late))).toHaveLength(1);
    while (await step());
    expect(await from()).toBe(0);
    expect(ids(await service.listTraces(late))).toHaveLength(1);
    await store(some(5));
    await compare();
  });

  it("the migration misses no trace that is stored while it starts", async () => {
    const old = await createTestDb("tracefactsup");
    try {
      const dir = await mkdtemp(join(tmpdir(), "nestrix-migrations-"));
      await cp(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true });
      await rm(join(dir, "0032_trace_facts.sql"));
      await runMigrations(old.pool, dir);
      await old.pool.query(
        `CREATE TABLE ${partitionName("traces", utcDay(NOW))} PARTITION OF traces
           FOR VALUES FROM ('${dayBound(utcDay(NOW))}') TO ('${dayBound(utcDay(NOW) + 1)}')`,
      );
      await old.pool.query(
        "INSERT INTO resources (hash, service_name, attributes) VALUES ('h', 'web', '{}')",
      );
      const writer = await old.pool.connect();
      await writer.query("BEGIN");
      const { rows: stored } = await writer.query<{ seq: string }>(
        `INSERT INTO traces (trace_id, partition_time, seq, root_span_id, resource_id, service_name, name, kind,
            start_time, start_ns, duration_ns, is_error, trace_type, span_count, error_count, services, span_names)
         SELECT md5('x'), $1, nextval('traces_seq'), '1', id, 'web', 'x', 'server', $1, 0, 0, false, 'http', 1, 0,
                ARRAY['web'], ARRAY['x'] FROM resources
         RETURNING seq`,
        [new Date(NOW)],
      );
      const migrated = runMigrations(old.pool);
      await vi.waitFor(async () => {
        const { rows: waiting } = await old.pool.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'traces'::regclass",
        );
        expect(waiting).toHaveLength(1);
      });
      await writer.query("COMMIT");
      writer.release();
      await migrated;
      const { rows: state } = await old.pool.query(
        "SELECT from_trace::int AS from_trace, (SELECT count(*)::int FROM trace_facts) AS facts FROM trace_facts_state",
      );
      expect(state).toEqual([
        { from_trace: Number(stored[0]?.seq) + 1, facts: 0 },
      ]);
    } finally {
      await old.drop();
    }
  });
});
