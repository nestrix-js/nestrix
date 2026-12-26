// D-135: what the dashboard is asked, and what a sender puts in a value, must not stop ingest.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cutBytes } from "../../src/storage/derive.js";
import { PartitionManager } from "../../src/storage/partitions.js";
import {
  STORAGE_POOL,
  STORAGE_READ_POOL,
} from "../../src/storage/storage.module.js";
import { PostgresIngestSink } from "../../src/storage/writer.js";
import {
  batch,
  createTestDb,
  hex,
  noDatabase,
  skipReason,
  span,
  type TestDb,
} from "../storage/helpers.js";
import { type QueryServer, startQueryServer } from "./helpers.js";

describe("cutBytes", () => {
  it("cuts to whole characters within the byte limit", () => {
    expect(cutBytes("abc", 3)).toBe("abc");
    expect(cutBytes("abcd", 3)).toBe("abc");
    expect(cutBytes("aé€😀", 6)).toBe("aé€");
    expect(Buffer.byteLength(cutBytes("😀".repeat(500), 256))).toBe(256);
  });
});

describe.skipIf(noDatabase)(`server under load ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  const setting = async (pool: pg.Pool, name: string) =>
    (await pool.query(`SHOW ${name}`)).rows[0]?.[name];

  beforeAll(async () => {
    db = await createTestDb("underload");
    server = await startQueryServer(db.url, true, true, {
      NESTRIX_QUERY_TIMEOUT_MS: "1000",
    });
  });
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it("bounds the reads' connections and leaves the writers' alone", async () => {
    const reads = server.app.get<pg.Pool>(STORAGE_READ_POOL);
    const writes = server.app.get<pg.Pool>(STORAGE_POOL);
    expect(await setting(reads, "statement_timeout")).toBe("1s");
    expect(await setting(reads, "max_parallel_workers_per_gather")).toBe("0");
    expect(await setting(reads, "jit")).toBe("off");
    expect(await setting(writes, "statement_timeout")).toBe("0");
    expect(await setting(writes, "jit")).toBe("off");
  });

  it("stays up when a connection in use is dropped by the database", async () => {
    const pool = server.app.get<pg.Pool>(STORAGE_POOL);
    const client = await pool.connect();
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    // Between two statements, so no query is there to take the error.
    const ended = new Promise((resolve) => client.once("end", resolve));
    await db.pool.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
    await ended;
    client.release(true);
    expect((await server.get("/readyz")).status).toBe(200);
  });

  it("answers 503 query_timeout to a read that runs too long, and still takes data", async () => {
    const lock = await db.pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE traces IN ACCESS EXCLUSIVE MODE");
      const reads = Array.from({ length: 6 }, () =>
        server.get("/api/v1/traces"),
      );
      // The reads' connections are all waiting; the probe and the writers' are free.
      expect((await server.get("/readyz")).status).toBe(200);
      for (const res of await Promise.all(reads)) {
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({
          error: { code: "query_timeout" },
        });
      }
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    expect((await server.get("/api/v1/traces")).status).toBe(200);
  });

  it("stores a span whose names are too long for an index, cut", async () => {
    const long = () => hex(4000);
    const service = long();
    await server.app.get(PostgresIngestSink).write(
      batch(service, [
        span({
          traceId: hex(16),
          kind: "server",
          startMs: Date.now() - 1000,
          durationMs: 5,
          attributes: {
            "http.request.method": long(),
            "http.route": long(),
            "nestrix.class": long(),
            "nestrix.method": long(),
          },
        }),
      ]),
    );
    const { rows } = await db.pool.query(
      `SELECT octet_length(service_name) AS service, octet_length(http_route) AS route,
              octet_length(http_method) AS method FROM traces`,
    );
    expect(rows).toEqual([{ service: 256, route: 1024, method: 64 }]);
  });

  it("starts with a locked table, unless today has no partition", async () => {
    const lock = await db.pool.connect();
    const errors: unknown[] = [];
    // Tomorrow's partitions are missing for this clock, so the run needs the locked table.
    const later = () => Date.now() + 86_400_000;
    const start = async (now: () => number) => {
      const manager = new PartitionManager(db.pool, {
        retentionDays: 7,
        now,
        onError: (error) => errors.push(error),
      });
      await manager.start();
      manager.stop();
    };
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE spans IN ACCESS SHARE MODE");
      await start(later);
      expect(errors).toHaveLength(1);
      await expect(start(() => Date.now() + 30 * 86_400_000)).rejects.toThrow(
        /lock timeout/,
      );
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  }, 30_000);
});
