/**
 * P16-02: `timeByKind` in the trace list, `routeTimes` in the overview and `repeatedIn` in the
 * queries, from PostgreSQL. The grouping and limit are `overview-compute.ts`'s, tested with the
 * embedded dashboard.
 */
import "reflect-metadata";
import { Logger } from "@nestjs/common";
import type {
  OverviewResponse,
  QueryStatsResponse,
  TraceListResponse,
} from "@nestrix-js/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { STORAGE_READ_POOL } from "../../src/storage/storage.module.js";
import { PostgresIngestSink } from "../../src/storage/writer.js";
import {
  batch,
  createTestDb,
  noDatabase,
  skipReason,
  span,
  type TestDb,
} from "../storage/helpers.js";
import { type QueryServer, startQueryServer } from "./helpers.js";

const tid = (n: number) => n.toString(16).padStart(32, "0");
const sid = (n: number) => n.toString(16).padStart(16, "0");
const AT = Date.now() - 180_000;
const SEL = "SELECT * FROM items WHERE id = ?";
let next = 1000;

const root = (
  trace: number,
  startMs: number,
  durationMs: number,
  route: string | null = "/items/:id",
  path = `/items/${trace}`,
) =>
  span({
    traceId: tid(trace),
    spanId: sid(trace),
    kind: "server",
    startMs,
    durationMs,
    attributes: {
      "http.request.method": "GET",
      "url.path": path,
      ...(route === null ? {} : { "http.route": route }),
    },
  });
const db = (trace: number, startMs: number, ms: number, error = false) =>
  span({
    traceId: tid(trace),
    spanId: sid(next++),
    parentSpanId: sid(trace),
    kind: "client",
    startMs,
    durationMs: ms,
    attributes: { "db.system.name": "postgresql", "db.query.text": SEL },
    ...(error ? { status: { code: "error" as const } } : {}),
  });

describe.skipIf(noDatabase)(`dashboard times ${skipReason}`, () => {
  let testDb: TestDb;
  let server: QueryServer;
  const write = (service: string, spans: ReturnType<typeof span>[]) =>
    server.app.get(PostgresIngestSink).write(batch(service, spans));
  const overview = () =>
    server.json<OverviewResponse>("/api/v1/overview?service=shop");
  const repeatedIn = async () =>
    (await server.json<QueryStatsResponse>("/api/v1/queries?service=shop"))
      .queries[0]?.repeatedIn;
  const timeOf = async (trace: number) =>
    (
      await server.json<TraceListResponse>("/api/v1/traces?limit=200")
    ).items.find((i) => i.traceId === tid(trace))?.timeByKind;

  beforeAll(async () => {
    testDb = await createTestDb("dashboard_times");
    server = await startQueryServer(testDb.url);
  });
  afterAll(async () => {
    await server?.close();
    await testDb?.drop();
  });

  it("answers own time per trace and route, with parallel, failed and late spans", async () => {
    await write("shop", [
      root(1, AT, 100),
      db(1, AT + 1, 80),
      db(1, AT + 1, 70, true),
    ]);
    expect(await timeOf(1)).toEqual({ db: 150 });
    expect(await repeatedIn()).toBeUndefined();

    await write("shop", [
      root(2, AT + 1000, 100),
      db(2, AT + 1001, 10),
      // A job: listed with its time, but no route.
      span({
        traceId: tid(3),
        kind: "consumer",
        startMs: AT,
        durationMs: 999,
      }),
      root(4, AT, 10, null),
    ]);
    // Another service's trace is not in this service's routes.
    await write("billing", [root(5, AT, 500, "/bills")]);
    expect(await timeOf(2)).toEqual({ db: 10, other: 90 });
    expect(await timeOf(3)).toEqual({ messaging: 999 });
    expect((await overview()).routeTimes).toEqual([
      {
        method: "GET",
        route: "/items/:id",
        traces: 2,
        timeByKind: { db: 160, other: 90 },
      },
      {
        method: "GET",
        route: "(unmatched)",
        traces: 1,
        timeByKind: { other: 10 },
      },
    ]);
    // Time by kind still counts the job; the failed call is time like any other.
    const kinds = (await overview()).timeByKind;
    expect(kinds.find((k) => k.key === "messaging")?.ms).toBeCloseTo(999);
    expect(kinds.find((k) => k.key === "db")?.ms).toBeCloseTo(160);

    // A late span.
    await write("shop", [db(2, AT + 1002, 20)]);
    expect(await timeOf(2)).toEqual({ db: 30, other: 70 });
  });

  it("answers the path of a request that no route took, and of no other", async () => {
    await write("files", [
      root(40, AT, 5, null, "/favicon.ico"),
      root(41, AT, 5),
    ]);
    const { items } = await server.json<TraceListResponse>(
      "/api/v1/traces?service=files",
    );
    expect(new Map(items.map((i) => [i.traceId, i.path]))).toEqual(
      new Map([
        [tid(40), "/favicon.ico"],
        [tid(41), undefined],
      ]),
    );
  });

  it("names the trace that repeated a statement the most, the newest of equals", async () => {
    const run = (trace: number, times: number, startMs: number) => [
      root(trace, startMs, 100),
      ...Array.from({ length: times }, () => db(trace, startMs + 1, 1)),
    ];
    await write("shop", [
      ...run(10, 4, AT + 2000),
      ...run(11, 4, AT + 4000),
      ...run(12, 4, AT + 3000),
      ...run(13, 3, AT + 5000),
    ]);
    expect(await repeatedIn()).toEqual({
      traceId: tid(11),
      name: expect.any(String),
      times: 4,
      method: "GET",
      route: "/items/:id",
    });
  });

  it("does not count a timer's calls, and names a job by its trace", async () => {
    const sql = "UPDATE locks SET expires_at = ?";
    const job = (trace: number, name: string, ...calls: [number, number][]) => [
      span({
        traceId: tid(trace),
        spanId: sid(trace),
        name,
        startMs: AT,
        durationMs: 50,
      }),
      ...calls.map(([startMs, durationMs]) =>
        span({
          traceId: tid(trace),
          spanId: sid(next++),
          parentSpanId: sid(trace),
          kind: "client",
          startMs: AT + startMs,
          durationMs,
          attributes: { "db.system.name": "postgresql", "db.query.text": sql },
        }),
      ),
    ];
    const locks = async () =>
      (
        await server.json<QueryStatsResponse>("/api/v1/queries?service=jobs")
      ).queries.find((q) => q.statement === sql);
    await write(
      "jobs",
      job(700, "Heartbeat.run", [0, 5], [10_000, 5], [20_000, 5], [30_000, 5]),
    );
    expect(await locks()).toMatchObject({ count: 4, repeatedTraces: 0 });
    expect((await locks())?.repeatedIn).toBeUndefined();

    // Three in a row: the pause is from the end of the slow one, not of the short one beside it.
    await write(
      "jobs",
      job(701, "Import.run", [0, 5000], [100, 5], [5500, 5], [30_000, 5]),
    );
    expect(await locks()).toMatchObject({
      repeatedTraces: 1,
      repeatedIn: { traceId: tid(701), name: "Import.run", times: 3 },
    });
  });

  it("counts a called service's time in the caller's route", async () => {
    const span_ = (
      spanId: number,
      parent: number | undefined,
      kind: "server" | "client",
      durationMs: number,
      attributes: Record<string, string>,
    ) =>
      span({
        traceId: tid(500),
        spanId: sid(spanId),
        ...(parent === undefined ? {} : { parentSpanId: sid(parent) }),
        kind,
        startMs: AT + spanId - 500,
        durationMs,
        attributes,
      });
    const get = (route: string) => ({
      "http.request.method": "GET",
      "http.route": route,
    });
    await write("web", [
      span_(500, undefined, "server", 1000, get("/checkout")),
      span_(501, 500, "client", 990, get("/pay")),
    ]);
    await write("pay", [
      span_(502, 501, "server", 987, get("/pay")),
      span_(503, 502, "client", 950, { "db.system.name": "postgresql" }),
    ]);
    const split = { db: 950, "http-out": 3, other: 47 };
    expect(await timeOf(500)).toEqual(split);
    for (const q of ["", "?service=web"]) {
      const r = await server.json<OverviewResponse>(`/api/v1/overview${q}`);
      expect(
        r.routeTimes?.find((t) => t.route === "/checkout")?.timeByKind,
      ).toEqual(split);
    }
    // The overview's own time by kind stays on the service's spans.
    const web = await server.json<OverviewResponse>(
      "/api/v1/overview?service=web",
    );
    expect(
      web.timeByKind.filter((k) => k.ms > 0).map((k) => [k.key, k.ms]),
    ).toEqual([
      ["http-out", 3],
      ["other", 10],
    ]);
    // The called service roots no trace, so it has no route of its own here.
    const pay = await server.json<OverviewResponse>(
      "/api/v1/overview?service=pay",
    );
    expect(pay.routeTimes).toEqual([]);
  });

  it("leaves the split off the rows that do not fit the page's span budget", async () => {
    await write("big", [
      root(600, AT + 9000, 10),
      root(601, AT + 9000, 10),
      root(602, AT + 9000, 10),
    ]);
    // The bound reads the stored count, so the count stands in for the spans.
    await testDb.pool.query(
      "UPDATE traces SET span_count = 60000 WHERE trace_id = ANY($1)",
      [[tid(600), tid(601)]],
    );
    const items = (
      await server.json<TraceListResponse>("/api/v1/traces?service=big")
    ).items;
    // Newest first: 602 is small, 601 takes 60,000 of the budget, 600 no longer fits.
    expect(items.map((i) => i.timeByKind)).toEqual([
      { other: 10 },
      { other: 10 },
      undefined,
    ]);
  });

  it("answers the list without the split when its query fails", async () => {
    const pool = server.app.get(STORAGE_READ_POOL);
    const real = pool.query.bind(pool);
    const warn = vi.spyOn(Logger.prototype, "warn");
    const query = vi
      .spyOn(pool, "query")
      .mockImplementation(((text: string, values: unknown[]) =>
        text.includes("AS child_ns")
          ? Promise.reject(new Error("canceled"))
          : real(text, values)) as never);
    try {
      const r = await server.json<TraceListResponse>("/api/v1/traces");
      expect(r.items.length).toBeGreaterThan(0);
      expect(r.items.every((i) => i.timeByKind === undefined)).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        "trace list answered without timeByKind: canceled",
      );
    } finally {
      query.mockRestore();
      warn.mockRestore();
    }
  });

  it("keeps at most 50 routes, most time first", async () => {
    await write(
      "shop",
      Array.from({ length: 60 }, (_, i) =>
        root(100 + i, AT, 1000 + i, `/r${i}`),
      ),
    );
    const times = (await overview()).routeTimes ?? [];
    expect(times).toHaveLength(50);
    expect(times.slice(0, 2).map((t) => t.route)).toEqual(["/r59", "/r58"]);
  });
});
