/**
 * The history of `errors/groups`, and all the Overview reads, comes counted from SQL (D-145): the
 * answer must be what grouping every occurrence by itself gives.
 */
import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { groupErrors } from "../../src/query/error-groups.js";
import { QueryService } from "../../src/query/query.service.js";
import { ALL } from "../../src/query/scope.js";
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

const MIN = 60_000;
const NOW = Math.floor(Date.now() / MIN) * MIN - MIN;

/** One failed request; `i` picks its exception, route, service, release and time. */
const failed = (i: number) => {
  const startMs = NOW - ((i * 7_919) % (40 * 60)) * MIN - i;
  const at = (ms: number) => BigInt(ms) * 1_000_000n;
  const exception = (
    attributes: Record<string, string | number | boolean>,
  ) => ({
    name: "exception",
    timeUnixNano: at(startMs + (i % 9)),
    attributes,
  });
  return span({
    traceId: (i + 1).toString(16).padStart(32, "0"),
    spanId: (i + 1).toString(16).padStart(16, "0"),
    name: "GET /a",
    kind: "server",
    startMs,
    durationMs: 10,
    attributes: {
      "http.request.method": "GET",
      ...(i % 5 !== 0 && { "http.route": `/r${i % 3}` }),
    },
    status: { code: "error", ...(i % 4 === 0 && { message: `status ${i}` }) },
    events: [
      [],
      [exception({ "exception.type": "A", "exception.message": `user ${i}` })],
      [
        exception({
          "exception.type": "Hidden",
          "nestrix.exception.expected": true,
        }),
        { name: "log", timeUnixNano: at(startMs), attributes: {} },
        exception({
          "exception.type": "B",
          "exception.message": 'it\'s "quoted"',
        }),
      ],
      [exception({ "exception.type": "C" })],
      [exception({ "exception.type": 7, "exception.message": "a number" })],
      [
        exception({
          "exception.type": "Passed",
          "nestrix.exception.propagated": "true",
        }),
      ],
    ][i % 6] as never,
  });
};

describe.skipIf(noDatabase)(`counted error groups ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;

  beforeAll(async () => {
    db = await createTestDb("errcounted");
    server = await startQueryServer(db.url);
    const sink = server.app.get(PostgresIngestSink);
    for (let i = 0; i < 1_200; i += 100) {
      await sink.write(
        batch(
          `s${(i / 100) % 2}`,
          Array.from({ length: 100 }, (_, n) => failed(i + n)),
        ),
      );
    }
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it.each([15, 60, 1_440])("over %i minutes", async (minutes) => {
    const query = server.app.get(QueryService);
    const empty = groupErrors([], minutes, NOW);
    const historyFrom = Math.min(
      NOW - 7 * 1_440 * MIN,
      empty.fromUnixMs - 1_440 * MIN,
    );
    const each = await query.errorOccurrences(
      new Date(historyFrom),
      undefined,
      ALL,
      20_000,
      { until: new Date(NOW + 1) },
    );
    const expected = groupErrors(each, minutes, NOW, historyFrom);
    expect(expected.groups.length).toBeGreaterThan(3);
    const page = await query.errorGroups(minutes, ALL, NOW);
    expect(page).toEqual({
      ...expected,
      groups: expected.groups.map((g) => ({ ...g, triage: { state: "open" } })),
      ignoredCount: 0,
    });

    const counts = (r: typeof expected) =>
      r.groups
        .map((g) => [
          g.key,
          g.count,
          g.series,
          g.services,
          g.firstSeenUnixMs,
          g.lastSeenUnixMs,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const window = each.filter(
      (o) => (o.startUnixMs as number) >= empty.fromUnixMs,
    );
    expect(
      counts(
        await query.errorGroups(minutes, ALL, NOW, undefined, undefined, {
          overview: true,
        }),
      ),
    ).toEqual(counts(groupErrors(window, minutes, NOW)));
  });
});
