/**
 * Issue #17, D-106 against PostgreSQL: `NESTRIX_LOGS` decides what is stored; `GET /api/v1/logs`
 * searches it by service, level, text and time, in stable cursor pages, with drops counted.
 */
import "reflect-metadata";
import { readFile } from "node:fs/promises";
import type { LogSearchResponse } from "@nestrix-js/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  IngestLogBatch,
  IngestLogRecord,
} from "../../src/ingest/model.js";
import {
  decodeLogCursor,
  LogSearchService,
  likePattern,
} from "../../src/query/log-search.service.js";
import { ensurePartitions, utcDay } from "../../src/storage/partitions.js";
import { PostgresIngestSink } from "../../src/storage/writer.js";
import {
  createTestDb,
  hex,
  noDatabase,
  nsAt,
  skipReason,
  type TestDb,
} from "../storage/helpers.js";
import { type QueryServer, startQueryServer } from "./helpers.js";

function batch(
  records: IngestLogRecord[],
  service = "shop",
  environment?: string,
): IngestLogBatch {
  const resource: Record<string, string> = { "service.name": service };
  if (environment !== undefined) {
    resource["deployment.environment.name"] = environment;
  }
  return {
    resourceLogs: [{ resource, records }],
    rejectedLogRecords: 0,
  };
}

function line(i: number, over: Partial<IngestLogRecord> = {}): IngestLogRecord {
  return {
    traceId: "",
    timeUnixNano: nsAt(Date.now() - 60_000) + BigInt(i) * 1_000_000n,
    severityNumber: 9,
    severityText: "INFO",
    body: `line ${i}`,
    ...over,
  };
}

describe("cursor helpers", () => {
  it("decodes only well formed cursors", () => {
    const hash = "a".repeat(64);
    expect(decodeLogCursor(`l123..${hash}`)).toEqual({
      timeNs: "123",
      traceId: "",
      hash,
    });
    expect(decodeLogCursor(`l123.${hex(16)}.${hash}`)?.traceId).toHaveLength(
      32,
    );
    for (const bad of ["", "x", `l1.zz.${hash}`, `l1.ab.${hash}`, `l1..abc`]) {
      expect(decodeLogCursor(bad)).toBeUndefined();
    }
  });
  it("escapes ILIKE wildcards", () => {
    expect(likePattern("50%_a\\")).toBe("%50\\%\\_a\\\\%");
  });
});

describe.skipIf(noDatabase)(
  `log search, trace mode (default) ${skipReason}`,
  () => {
    let db: TestDb;
    let server: QueryServer;
    beforeAll(async () => {
      db = await createTestDb("logsearcht");
      server = await startQueryServer(db.url);
    });
    afterAll(async () => {
      await server?.close();
      await db?.drop();
    });

    it("drops lines without a trace, keeps 200 per trace, searches what is stored", async () => {
      const sink = server.app.get(PostgresIngestSink);
      const trace = hex(16);
      await sink.writeLogs(
        batch([
          line(0),
          ...Array.from({ length: 205 }, (_, i) => line(i, { traceId: trace })),
        ]),
      );
      const res = await server.json<LogSearchResponse>(
        "/api/v1/logs?limit=200",
      );
      expect(res.capture).toBe("trace");
      expect(res.items).toHaveLength(200);
      expect(res.items.every((i) => i.traceId === trace)).toBe(true);
      expect(res.older).toBeNull();
      expect(res.dropped.traceCap).toBe(5);
      expect(res.dropped.total).toBe(5);
    });
  },
);

describe.skipIf(noDatabase)(`log search, all mode ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  let sink: PostgresIngestSink;
  const search = (q: string) =>
    server.json<LogSearchResponse>(`/api/v1/logs${q}`);

  beforeAll(async () => {
    db = await createTestDb("logsearcha");
    server = await startQueryServer(db.url, true, true, {
      NESTRIX_LOGS: "all",
      NESTRIX_LOGS_MAX_PER_TRACE: "300",
    });
    sink = server.app.get(PostgresIngestSink);
  });
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it("stores traceless lines and lifts the per-trace cap", async () => {
    const trace = hex(16);
    await sink.writeLogs(
      batch([
        ...Array.from({ length: 250 }, (_, i) =>
          line(i, { traceId: trace, body: `traced ${i}` }),
        ),
        line(900, { body: "worker started" }),
      ]),
    );
    const res = await search(`?traceId=${trace}&limit=200`);
    expect(res.capture).toBe("all");
    expect(res.items).toHaveLength(200);
    expect(res.older).not.toBeNull();
    const rest = await search(
      `?traceId=${trace}&limit=200&before=${res.older}`,
    );
    expect(rest.items).toHaveLength(50);
    const none = await search("?text=worker");
    expect(none.items).toHaveLength(1);
    expect(none.items[0]?.traceId).toBeUndefined();
    expect(none.items[0]?.traceExists).toBeUndefined();
  });

  it("filters by service, level, text, time and trace; pages are stable under new lines", async () => {
    const t0 = Date.now() - 600_000;
    const at = (ms: number) => nsAt(t0 + ms);
    await sink.writeLogs(
      batch(
        [
          line(0, {
            timeUnixNano: at(0),
            severityNumber: 17,
            severityText: "ERROR",
            body: "ECONNREFUSED 10.0.0.1:5432",
          }),
          line(1, {
            timeUnixNano: at(1000),
            severityNumber: 13,
            severityText: "WARN",
            body: "slow connection pool",
          }),
          line(2, {
            timeUnixNano: at(2000),
            severityNumber: 9,
            severityText: "INFO",
            body: "100% done_ok",
          }),
          line(3, {
            timeUnixNano: at(3000),
            severityNumber: 9,
            severityText: "INFO",
            body: "x".repeat(50),
            truncated: true,
          }),
        ],
        "billing",
      ),
    );
    const from = t0 - 1;
    const base = `fromUnixMs=${from}&toUnixMs=${t0 + 10_000}`;

    const billing = await search(`?service=billing&${base}`);
    expect(billing.items.map((i) => i.service)).toEqual([
      "billing",
      "billing",
      "billing",
      "billing",
    ]);
    expect(billing.items.map((i) => i.timeUnixMs)).toEqual(
      [...billing.items.map((i) => i.timeUnixMs)].sort((a, b) => b - a),
    );
    expect((await search(`?service=shop&${base}`)).items).toHaveLength(0);

    const warn = await search(`?service=billing&severity=warn&${base}`);
    expect(warn.items.map((i) => i.level)).toEqual(["WARN", "ERROR"]);
    expect(
      (await search(`?service=billing&severity=error&${base}`)).items,
    ).toHaveLength(1);

    const words = await search(`?text=ECONNREFUSED&${base}`);
    expect(words.items).toHaveLength(1);
    expect(
      (await search(`?text=connection&${base}`)).items[0]?.message,
    ).toMatch(/slow/);
    expect((await search(`?text=conn&${base}`)).items).toHaveLength(0);
    expect(
      (await search(`?text=conn&match=substring&${base}`)).items,
    ).toHaveLength(2);
    // Wildcards in the text are literal.
    expect(
      (
        await search(
          `?text=${encodeURIComponent("100%")}&match=substring&${base}`,
        )
      ).items,
    ).toHaveLength(1);
    expect(
      (
        await search(
          `?text=${encodeURIComponent("1_0")}&match=substring&${base}`,
        )
      ).items,
    ).toHaveLength(0);

    const cut = await search(`?service=billing&${base}`);
    expect(cut.items[0]?.truncated).toBe(true);
    expect(cut.items[1]?.truncated).toBe(false);

    // Time window: only the first two lines.
    const early = await search(
      `?service=billing&fromUnixMs=${from}&toUnixMs=${t0 + 1000}`,
    );
    expect(early.items.map((i) => i.level)).toEqual(["WARN", "ERROR"]);

    // Paging: 2 + 2, then a new, newer line must not shift the next page.
    const p1 = await search(`?service=billing&limit=2&${base}`);
    expect(p1.items).toHaveLength(2);
    await sink.writeLogs(
      batch([line(9, { timeUnixNano: at(9000), body: "late" })], "billing"),
    );
    const p2 = await search(
      `?service=billing&limit=2&before=${p1.older}&${base}`,
    );
    expect(p2.items.map((i) => i.level)).toEqual(["WARN", "ERROR"]);
    expect(p2.older).toBeNull();
  });

  it("finds the lines of an environment behind many newer ones of others (D-151)", async () => {
    const count = 20_100;
    const from = Date.now() - (count + 60) * 1000;
    // Before 05:36 UTC the first lines are of the day before, which has no table yet.
    await ensurePartitions(db.pool, [utcDay(from)]);
    await db.pool.query(
      `INSERT INTO logs (trace_id, time, time_ns, severity_number, severity_text, body, service_name, record_hash, environment)
       SELECT '', to_timestamp($1::float8 / 1000 + n), ($1::bigint + n * 1000) * 1000000, CASE WHEN n = 3 THEN 17 WHEN n % 2 = 0 THEN 13 ELSE 9 END,
              'x', 'line ' || n, CASE WHEN n % 3 = 0 THEN 'many' ELSE 'other' END, lpad(to_hex(n), 64, '0'), CASE WHEN n > 10 THEN 'busy' ELSE 'quiet' END
         FROM generate_series(1, $2::int) n`,
      [from, count],
    );
    const lines = async (q: string) => {
      const page = await search(q);
      return { bodies: page.items.map((i) => i.message), older: page.older };
    };
    const numbers = (...n: number[]) => n.map((i) => `line ${i}`);
    const first = await lines("?environment=quiet&limit=6");
    expect(first.bodies).toEqual(numbers(10, 9, 8, 7, 6, 5));
    expect(
      await lines(`?environment=quiet&limit=6&before=${first.older}`),
    ).toEqual({ bodies: numbers(4, 3, 2, 1), older: null });
    expect((await lines("?environment=quiet&service=many")).bodies).toEqual(
      numbers(9, 6, 3),
    );
    expect((await lines("?environment=quiet&severity=warn")).bodies).toEqual(
      numbers(10, 8, 6, 4, 3, 2),
    );
    expect((await lines("?environment=quiet&severity=error")).bodies).toEqual(
      numbers(3),
    );
    expect((await lines("?environment=busy&limit=2")).bodies).toEqual(
      numbers(count, count - 1),
    );
    await db.pool.query(
      "DELETE FROM logs WHERE environment IN ('busy', 'quiet')",
    );
  });

  describe("a part of a word (D-149)", () => {
    const bodies = [
      "ERR-23505 in Customers.Service",
      "err-23505 at 100% of C:\\temp",
      "naïve Error in the CAFÉ",
      "error 23_505 in the café",
      "İstanbul is up",
    ];
    const found = async (text: string) =>
      (
        await search(
          `?service=parts&match=substring&text=${encodeURIComponent(text)}`,
        )
      ).items
        .map((i) => i.message)
        .sort();
    /** The statement of before D-149. */
    const before = async (text: string) =>
      (
        await db.pool.query<{ body: string }>(
          "SELECT body FROM logs WHERE service_name = 'parts' AND body ILIKE $1 ESCAPE '\\'",
          [likePattern(text)],
        )
      ).rows
        .map((r) => r.body)
        .sort();

    beforeAll(async () => {
      await sink.writeLogs(
        batch(
          bodies.map((body, i) => line(i, { body })),
          "parts",
        ),
      );
    });

    it("finds what it found before, in ASCII and with an accent", async () => {
      const texts = {
        "rr-235": 2,
        "ERS.SERV": 1,
        "0% OF": 1,
        "3_5": 1,
        ":\\TEMP": 1,
        "ROR IN THE CAF": 1,
        nowhere: 0,
        // Not ASCII: by the rules of the language, as before.
        "in the CAFÉ": 2,
        caFé: 2,
        NAÏVE: 1,
        İstan: 1,
      };
      for (const [text, lines] of Object.entries(texts)) {
        const answer = await found(text);
        expect(answer, text).toHaveLength(lines);
        expect(answer, text).toEqual(await before(text));
      }
    });

    it("does not find `İ` by an ASCII `i`, which it did before", async () => {
      expect(await before("istanbul")).toEqual(["İstanbul is up"]);
      expect(await found("istanbul")).toEqual([]);
      expect(await found("stanbul")).toEqual(["İstanbul is up"]);
    });

    it("can use the index of the README", async () => {
      const readme = await readFile(
        new URL("../../README.md", import.meta.url),
        "utf8",
      );
      const sql = /CREATE EXTENSION[^;]+;[^;]+logs_body_trgm_idx[^;]+;/.exec(
        readme,
      )?.[0];
      await db.pool.query(sql as string);
      const run = vi.spyOn(
        LogSearchService.prototype as unknown as {
          run(sql: string, values: unknown[]): Promise<unknown[]>;
        },
        "run",
      );
      const answer = await search("?match=substring&text=Rs.serv");
      const [statement, values] = run.mock.lastCall ?? [];
      run.mockRestore();
      expect(answer.items.map((i) => i.message)).toEqual([
        "ERR-23505 in Customers.Service",
      ]);
      const client = await db.pool.connect();
      try {
        // A table this small is read whole, and in order, unless told otherwise.
        await client.query(
          "SET enable_seqscan = off; SET enable_indexscan = off",
        );
        const { rows } = await client.query<{ "QUERY PLAN": string }>(
          `EXPLAIN ${statement}`,
          values,
        );
        expect(rows.map((r) => r["QUERY PLAN"]).join("\n")).toMatch(
          /Bitmap Index Scan on logs_p\d+_body_idx/,
        );
      } finally {
        client.release(true);
      }
    });
  });

  it("scopes by environment like every query (D-101), trace-less lines included", async () => {
    const trace = hex(16);
    await sink.writeLogs(
      batch([line(1, { body: "envscope alpha" })], "envsvc", "staging"),
    );
    await sink.writeLogs(
      batch(
        [line(2, { body: "envscope beta", traceId: trace })],
        "envsvc",
        "production",
      ),
    );
    await sink.writeLogs(
      batch([line(3, { body: "envscope gamma" })], "envsvc"),
    );
    const bodies = async (q: string) =>
      (await search(`?text=envscope${q}`)).items.map((i) => i.message).sort();
    expect(await bodies("")).toEqual([
      "envscope alpha",
      "envscope beta",
      "envscope gamma",
    ]);
    expect(await bodies("&environment=staging")).toEqual(["envscope alpha"]);
    expect(await bodies("&environment=production")).toEqual(["envscope beta"]);
    expect(await bodies("&environment=unset")).toEqual(["envscope gamma"]);
    expect(await bodies("&environment=staging&service=envsvc")).toEqual([
      "envscope alpha",
    ]);
    expect(await bodies("&environment=staging&service=other")).toEqual([]);
    expect(await bodies("&environment=nowhere")).toEqual([]);
    const stored = await db.pool.query<{ environment: string | null }>(
      "SELECT environment FROM logs WHERE body LIKE 'envscope%' ORDER BY body",
    );
    expect(stored.rows.map((r) => r.environment)).toEqual([
      "staging",
      "production",
      null,
    ]);
  });

  it("flags whether the trace exists", async () => {
    const known = hex(16);
    const ghost = hex(16);
    await sink.write({
      resourceSpans: [
        {
          resource: { "service.name": "shop" },
          spans: [
            {
              traceId: known,
              spanId: hex(8),
              name: "GET /",
              kind: "server",
              startTimeUnixNano: nsAt(Date.now() - 5000),
              endTimeUnixNano: nsAt(Date.now() - 4990),
              attributes: {},
              events: [],
              links: [],
              status: { code: "unset" },
              scope: "t",
            },
          ],
        },
      ],
      rejectedSpans: 0,
    } as never);
    await sink.writeLogs(
      batch(
        [
          line(1, { traceId: known, body: "has trace" }),
          line(2, { traceId: ghost, body: "no trace stored" }),
        ],
        "exists",
      ),
    );
    const res = await search("?service=exists");
    const byBody = new Map(res.items.map((i) => [i.message, i.traceExists]));
    expect(byBody.get("has trace")).toBe(true);
    expect(byBody.get("no trace stored")).toBe(false);
  });

  it("answers 400 for a bad cursor, window or parameter", async () => {
    for (const q of [
      "?before=nope",
      "?fromUnixMs=5&toUnixMs=1",
      "?severity=loud",
      "?traceId=zz",
      "?limit=0",
      "?nope=1",
    ]) {
      expect((await server.get(`/api/v1/logs${q}`)).status).toBe(400);
    }
  });

  it("is closed to anyone who is not signed in", async () => {
    const closed = await startQueryServer(db.url, true, false);
    try {
      expect((await closed.get("/api/v1/logs")).status).toBe(401);
    } finally {
      await closed.close();
    }
  });
});

describe.skipIf(noDatabase)(`log rate cap ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  beforeAll(async () => {
    db = await createTestDb("logsearchr");
    server = await startQueryServer(db.url, true, true, {
      NESTRIX_LOGS: "all",
      NESTRIX_LOGS_MAX_PER_MINUTE: "10",
    });
  });
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it("stores at most the per-minute budget and counts the rest", async () => {
    const sink = server.app.get(PostgresIngestSink);
    await sink.writeLogs(batch(Array.from({ length: 25 }, (_, i) => line(i))));
    const res = await server.json<LogSearchResponse>("/api/v1/logs?limit=200");
    expect(res.items).toHaveLength(10);
    expect(res.dropped.rateCap).toBe(15);
    expect(res.dropped.total).toBe(15);
  });
});

describe.skipIf(noDatabase)(`log rate budget ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  beforeAll(async () => {
    db = await createTestDb("logsearchb");
    server = await startQueryServer(db.url, true, true, {
      NESTRIX_LOGS: "all",
      NESTRIX_LOGS_MAX_PER_MINUTE: "10",
    });
  });
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it("does not spend the budget on a retried export that stores nothing", async () => {
    const sink = server.app.get(PostgresIngestSink);
    const first = Array.from({ length: 5 }, (_, i) =>
      line(i, { body: `first ${i}` }),
    );
    await sink.writeLogs(batch(first));
    await sink.writeLogs(batch(first)); // the same payload again: all duplicates
    await sink.writeLogs(
      batch(
        Array.from({ length: 5 }, (_, i) => line(i, { body: `second ${i}` })),
      ),
    );
    const res = await server.json<LogSearchResponse>("/api/v1/logs?limit=200");
    expect(res.items).toHaveLength(10);
    expect(res.dropped.rateCap).toBe(0);
  });
});
