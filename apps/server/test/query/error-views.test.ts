/**
 * The two views of the errors page show the same errors for the same window and route: the list
 * (`errors`) one by one and `errors/groups` counted.
 */
import "reflect-metadata";
import type {
  ErrorGroupsResponse,
  ErrorListResponse,
} from "@nestrix-js/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
const id = (n: number, length: number) => n.toString(16).padStart(length, "0");

const failed = (n: number, route: string, minutesAgo: number) =>
  span({
    traceId: id(n, 32),
    spanId: id(n, 16),
    name: `GET ${route}`,
    kind: "server",
    startMs: Date.now() - minutesAgo * MIN,
    durationMs: 10,
    attributes: { "http.request.method": "GET", "http.route": route },
    status: { code: "error" as const, message: "boom" },
  });

describe.skipIf(noDatabase)(`the views of the errors ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  const list = (query: string) =>
    server.json<ErrorListResponse>(`/api/v1/errors${query}`);
  const listed = async (query: string) =>
    (await list(query)).items.map((e) => Number.parseInt(e.traceId, 16)).sort();
  const counted = async (query: string) =>
    (
      await server.json<ErrorGroupsResponse>(`/api/v1/errors/groups${query}`)
    ).groups.reduce((n, g) => n + g.count, 0);

  beforeAll(async () => {
    db = await createTestDb("error_views");
    server = await startQueryServer(db.url);
    await server.app
      .get(PostgresIngestSink)
      .write(
        batch("shop", [
          failed(1, "/orders", 2),
          failed(2, "/users", 5),
          failed(3, "/orders", 40),
          failed(4, "/orders", 300),
        ]),
      );
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it.each([
    ["?windowMinutes=15", [1, 2]],
    ["?windowMinutes=60", [1, 2, 3]],
    ["?windowMinutes=360", [1, 2, 3, 4]],
    ["?windowMinutes=15&route=/orders", [1]],
    ["?windowMinutes=360&route=/orders", [1, 3, 4]],
  ])("%s: the same errors in both", async (query, expected) => {
    expect(await listed(query)).toEqual(expected);
    expect(await counted(query)).toBe(expected.length);
  });

  it("the list has every stored error without a window", async () => {
    expect(await listed("")).toEqual([1, 2, 3, 4]);
  });

  it("a window over the retention is refused", async () => {
    const answer = await server.get("/api/v1/errors?windowMinutes=43200");
    expect(answer.status).toBe(400);
  });

  it("a poll adds the errors of the window, also of a clock ahead", async () => {
    const { head } = await list("?windowMinutes=15");
    await server.app
      .get(PostgresIngestSink)
      .write(batch("shop", [failed(5, "/late", 50), failed(6, "/ahead", -1)]));
    expect(await listed(`?windowMinutes=15&after=${head}`)).toEqual([6]);
  });
});
