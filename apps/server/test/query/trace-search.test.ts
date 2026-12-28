/**
 * A request list with filters that few traces match is looked for in steps (issue #158, D-148):
 * the pages together are what one read of all traces gives, also when the time for a page is up
 * after its first step. In `trace_facts` (D-150), and in `traces` as right after the upgrade.
 */
import "reflect-metadata";
import type { TraceListResponse } from "@nestrix-js/protocol";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { QueryService } from "../../src/query/query.service.js";
import {
  dayBound,
  ensurePartitions,
  utcDay,
} from "../../src/storage/partitions.js";
import { SpanRollups } from "../../src/storage/span-rollups.js";
import {
  createTestDb,
  noDatabase,
  skipReason,
  type TestDb,
} from "../storage/helpers.js";
import { type QueryServer, startQueryServer } from "./helpers.js";

const TABLES = ["trace_facts", "traces"];
const TRACES = 90_000;
const start = Date.now() - 30 * 3_600_000;
/** One trace a second, `seq` 1 the oldest. */
const startOf = (seq: number) => start + seq * 1000;

describe.skipIf(noDatabase).each(TABLES)(`in %s ${skipReason}`, (table) => {
  let db: TestDb;
  let server: QueryServer;
  let service: QueryService;

  beforeAll(async () => {
    db = await createTestDb("tracesearch");
    server = await startQueryServer(db.url);
    service = server.app.get(QueryService);
    const today = utcDay(Date.now());
    await ensurePartitions(db.pool, [today - 2, today - 1, today]);
    await db.pool.query(
      `INSERT INTO resources (hash, service_name, attributes) VALUES ('x', 'web', '{}')`,
    );
    // Few of the rare service, few errors, and both together about once in 4,000. Both
    // are also on each side of the end of a step. A release that only the oldest day has.
    await db.pool.query(
      `INSERT INTO traces (trace_id, partition_time, seq, root_span_id, resource_id, service_name, name, kind,
          start_time, start_ns, duration_ns, http_method, http_route, is_error, trace_type, span_count,
          error_count, services, span_names, has_job, has_errors, release)
        SELECT md5(i::text), CASE WHEN i < 5000 THEN $3 ELSE at END, i, left(md5(i::text), 16), (SELECT min(id) FROM resources), svc, 'GET /' || svc,
               'server', at, (extract(epoch FROM at) * 1e9)::bigint, 5000000, 'GET', '/' || svc, false, 'http', 1,
               err::int, ARRAY[svc], ARRAY['GET /' || svc], false, err, CASE WHEN i < 5000 AND i % 99 = 0 THEN 'old' END
          FROM (SELECT i, to_timestamp($1::float8 / 1000 + i) AS at,
                       CASE WHEN i % 67 = 0 OR edge THEN 'rare' ELSE 'web' END AS svc, i % 61 = 0 OR edge AS err
                  FROM generate_series(1, $2::int) i, LATERAL (SELECT i % 20000 IN (10000, 10001) AS edge) e) t`,
      [start, TRACES, new Date(dayBound(today - 2))],
    );
    await db.pool.query("ANALYZE traces");
    if (table === "traces") {
      await server.app.get(SpanRollups).stop();
      await db.pool.query("UPDATE trace_facts_state SET from_trace = $1", [
        TRACES + 1,
      ]);
    }
  }, 60_000);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  /** Every page of a list, by `older`. */
  async function pages(
    filters: Parameters<QueryService["listTraces"]>[0],
  ): Promise<TraceListResponse[]> {
    const out: TraceListResponse[] = [];
    let before: string | undefined;
    do {
      const page = await service.listTraces({ ...filters, before });
      out.push(page);
      before = page.older ?? undefined;
    } while (before !== undefined);
    return out;
  }
  const ids = (list: TraceListResponse[]) =>
    list.flatMap((p) => p.items.map((t) => t.traceId));
  const expected = async (where: string) =>
    (
      await db.pool.query<{ trace_id: string }>(
        `SELECT trace_id FROM traces WHERE ${where} ORDER BY seq DESC`,
      )
    ).rows.map((r) => r.trace_id);
  /** Each look at the clock is two seconds after the one before. */
  const slowClock = () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 2000));
  };

  it.each([
    [
      { service: "rare", hasErrors: "true" },
      `service_name = 'rare' AND has_errors`,
    ],
    [{ search: "rare", method: "GET" }, "service_name = 'rare'"],
    [
      { service: "rare", fromUnixMs: startOf(100), toUnixMs: startOf(9_000) },
      "service_name = 'rare' AND seq BETWEEN 100 AND 9000",
    ],
    [{ release: "old" }, "release = 'old'"],
    [{ service: "rare", method: "POST" }, "false"],
  ])("%j: the pages are what one read gives", async (filters, where) => {
    const all = await expected(where);
    const quick = await pages({ limit: 10, ...filters });
    expect(ids(quick)).toEqual(all);
    // A page that is not full is the last one.
    expect(quick.slice(0, -1).every((p) => p.items.length === 10)).toBe(true);
    expect(quick.every((p) => p.searchedToUnixMs === undefined)).toBe(true);

    slowClock();
    const slow = await pages({ limit: 10, ...filters });
    expect(ids(slow)).toEqual(all);
    expect(slow.length).toBeGreaterThanOrEqual(5);
  });

  it("says up to where it looked when the time is up", async () => {
    slowClock();
    const none = { service: "rare", method: "POST", limit: 10 };
    const list = await pages(none);
    expect(list.map((p) => p.items.length)).toEqual([0, 0, 0, 0, 0]);
    // Steps of 20,000 from the newest; the last one reaches the oldest trace.
    expect(list.map((p) => p.searchedToUnixMs)).toEqual([
      startOf(70_001),
      startOf(50_001),
      startOf(30_001),
      startOf(10_001),
      undefined,
    ]);
    expect(new Set(list.map((p) => p.head)).size).toBe(1);
  });

  it("starts from the newest with a cursor of another store", async () => {
    const list = await service.listTraces({
      service: "rare",
      hasErrors: "true",
      limit: 3,
      after: "c1.5",
    });
    expect(list.reset).toBe(true);
    expect(ids([list])).toEqual(
      (await expected(`service_name = 'rare' AND has_errors`)).slice(0, 3),
    );
  });
});
