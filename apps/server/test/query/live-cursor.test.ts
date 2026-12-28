/**
 * Live cursors (audit): `GET traces` and `GET errors` read the page and its `head` from one
 * snapshot, so a row committed while a list is being read is either on the page or after the
 * head, and the next `after=head` poll returns it. Regression: the page and the head were two
 * concurrent pool queries; a row committed between their snapshots was covered by the head but
 * missing from the page, and no later poll asked for it.
 *
 * The seam: the service's pool is wrapped so its statements run one after another and a matching
 * trace with an error is committed right after the first one finishes.
 */
import "reflect-metadata";
import type {
  ErrorListResponse,
  TraceListResponse,
} from "@nestrix-js/protocol";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { QueryService } from "../../src/query/query.service.js";
import { SpanRollups } from "../../src/storage/span-rollups.js";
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

const failing = (route: string, startMs: number) =>
  span({
    traceId: hex(16),
    name: `GET ${route}`,
    kind: "server",
    startMs,
    durationMs: 5,
    attributes: { "http.request.method": "GET", "http.route": route },
    status: { code: "error" },
    events: [
      {
        name: "exception",
        timeUnixNano: BigInt(startMs + 1) * 1_000_000n,
        attributes: { "exception.type": "Error", "exception.message": route },
      },
    ],
  });

describe.skipIf(noDatabase)(`live cursors ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  let service: QueryService;
  let realPool: pg.Pool;

  beforeAll(async () => {
    db = await createTestDb("livecursor");
    server = await startQueryServer(db.url);
    service = server.app.get(QueryService);
    realPool = (service as unknown as { pool: pg.Pool }).pool;
    await write("/first", Date.now() - 60_000);
  });
  afterAll(async () => {
    (service as unknown as { pool: pg.Pool }).pool = realPool;
    await server?.close();
    await db?.drop();
  });

  async function write(route: string, startMs: number): Promise<void> {
    await server.app
      .get(PostgresIngestSink)
      .write(batch("shop", [failing(route, startMs)]));
  }

  /** Runs `read` with a commit of a new failing trace right after its first statement. */
  async function withCommitBetween<T>(
    route: string,
    startMs: number,
    read: () => Promise<T>,
  ): Promise<T> {
    let chain: Promise<unknown> = Promise.resolve();
    let first = true;
    const wrapper = {
      query: (text: string, params?: unknown[]) => {
        const run = chain.then(async () => {
          const result = await realPool.query(text, params);
          if (first) {
            first = false;
            await write(route, startMs);
          }
          return result;
        });
        chain = run.catch(() => undefined);
        return run;
      },
      // The search takes a connection; its first statement is the one after BEGIN.
      connect: async () => {
        const client = await realPool.connect();
        return {
          query: async (text: string, params?: unknown[]) => {
            const result = await client.query(text, params);
            if (first && text !== "BEGIN") {
              first = false;
              await write(route, startMs);
            }
            return result;
          },
          release: () => client.release(),
        };
      },
    };
    (service as unknown as { pool: unknown }).pool = wrapper;
    try {
      return await read();
    } finally {
      (service as unknown as { pool: pg.Pool }).pool = realPool;
    }
  }

  it("traces: a trace committed during the read is returned by the next poll", async () => {
    const start = await service.listTraces({ limit: 50 });
    const page = await withCommitBetween(
      "/during-traces",
      Date.now() - 1000,
      () => service.listTraces({ limit: 50, after: start.head ?? undefined }),
    );
    const next = await service.listTraces({
      limit: 50,
      after: page.head ?? undefined,
    });
    const seen = [...page.items, ...next.items].map((t) => t.route);
    expect(seen).toContain("/during-traces");
  });

  it("traces with a filter: one committed between two steps is returned by the next poll", async () => {
    const filters = { limit: 50, search: "/during-search" };
    const page = await withCommitBetween(
      "/during-search",
      Date.now() - 1000,
      () => service.listTraces(filters),
    );
    expect(page.items).toEqual([]);
    const next = await service.listTraces({
      ...filters,
      after: page.head ?? undefined,
    });
    expect(next.items.map((t) => t.route)).toEqual(["/during-search"]);
  });

  it("errors: an error committed during the read is returned by the next poll", async () => {
    const start = await service.listErrors({ limit: 50 });
    const page = await withCommitBetween(
      "/during-errors",
      Date.now() - 500,
      () => service.listErrors({ limit: 50, after: start.head ?? undefined }),
    );
    const next = await service.listErrors({
      limit: 50,
      after: page.head ?? undefined,
    });
    const seen = [...page.items, ...next.items].map((e) => e.route);
    expect(seen).toContain("/during-errors");
  });

  it("errors: one not copied to the table of occurrences yet is on the page the head covers", async () => {
    // D-138: a page waits for the copy, but not for one that takes long.
    const rollups = server.app.get(SpanRollups) as unknown as {
      newErrors(): Promise<boolean>;
    };
    const waiting = vi.spyOn(rollups, "newErrors").mockResolvedValue(false);
    try {
      await write("/waiting", Date.now() - 500);
      const page = await service.listErrors({ limit: 1 });
      expect(page.items.map((e) => e.route)).toEqual(["/waiting"]);
      expect(
        (await service.listErrors({ limit: 1, route: "/waiting" })).items,
      ).toEqual(page.items);
      const next = await service.listErrors({
        limit: 50,
        after: page.head ?? undefined,
      });
      expect(next.items).toEqual([]);
      const rest = await service.listErrors({
        limit: 50,
        before: page.older ?? undefined,
      });
      expect(rest.items.map((e) => e.route)).toContain("/first");
      expect(rest.items.map((e) => e.route)).not.toContain("/waiting");
    } finally {
      waiting.mockRestore();
    }
  });

  it("traces: newest first by number, not by its digits", async () => {
    // As a text 9 comes after 10, so the list stopped at trace 9, 99, 999, and so on.
    for (let n = 98; n <= 101; n++) await write(`/n${n}`, Date.now());
    await db.pool.query("DELETE FROM traces WHERE http_route !~ '^/n'");
    // The number of a trace never changes in the server, so `trace_facts` is made again.
    const number = async (seq: string) => {
      await db.pool.query("TRUNCATE trace_facts");
      await db.pool.query(`UPDATE traces SET seq = ${seq}`);
    };
    await number("substr(http_route, 3)::bigint");
    const first = await service.listTraces({ limit: 2 });
    expect(first.items.map((t) => t.route)).toEqual(["/n101", "/n100"]);
    expect(first.items[0]?.cursor).toBe(first.head);
    const older = await service.listTraces({
      limit: 1,
      before: first.older ?? undefined,
    });
    expect(older.items.map((t) => t.route)).toEqual(["/n99"]);

    // With a filter: also a trace far behind the newest, and pages over the gap.
    await number("CASE WHEN seq > 99 THEN seq + 1000000 ELSE seq END");
    const old = await service.listTraces({ limit: 2, search: "/n98" });
    expect(old.items.map((t) => t.route)).toEqual(["/n98"]);
    const gets = await service.listTraces({ limit: 3, method: "GET" });
    expect(gets.items.map((t) => t.route)).toEqual(["/n101", "/n100", "/n99"]);
    const rest = await service.listTraces({
      limit: 3,
      method: "GET",
      before: gets.older ?? undefined,
    });
    expect(rest.items.map((t) => t.route)).toEqual(["/n98"]);
    expect(rest).toMatchObject({ head: first.head && old.head, older: null });
  });

  it("an empty store answers an empty page with a null head, in one read", async () => {
    await db.pool.query("TRUNCATE spans, traces, error_occurrences");
    const traces: TraceListResponse = await service.listTraces({ limit: 10 });
    const errors: ErrorListResponse = await service.listErrors({ limit: 10 });
    expect(traces).toMatchObject({ items: [], head: null, older: null });
    expect(errors).toMatchObject({ items: [], head: null, older: null });
  });
});
