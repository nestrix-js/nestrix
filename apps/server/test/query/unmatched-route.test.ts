/**
 * The requests that no route took are `(unmatched)` in the statistics and have no route where they
 * are stored: what the pages ask of `route=(unmatched)` finds them, and nothing else without one.
 */
import "reflect-metadata";
import type {
  ErrorInsightsResponse,
  RouteExplainResponse,
  TraceTimelineResponse,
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

const NOW = Date.now();
const MIN = 60_000;
const id = (n: number, length: number) => n.toString(16).padStart(length, "0");
const UNMATCHED = `route=${encodeURIComponent("(unmatched)")}`;

/** A root of `kind`; `failed` is an error that counts. */
const root = (
  n: number,
  kind: "server" | "consumer" | "client",
  attributes: Record<string, string | number>,
  failed = false,
) =>
  span({
    traceId: id(n, 32),
    spanId: id(n, 16),
    name: "root",
    kind,
    startMs: NOW - 3 * MIN - n,
    durationMs: 10,
    attributes,
    ...(failed ? { status: { code: "error" as const, message: "boom" } } : {}),
  });

describe.skipIf(noDatabase)(`route=(unmatched) ${skipReason}`, () => {
  let db: TestDb;
  let server: QueryServer;
  const get = <T>(path: string) => server.json<T>(`/api/v1/${path}`);
  type Ids = { items: { traceId: string }[] };

  beforeAll(async () => {
    db = await createTestDb("unmatched");
    server = await startQueryServer(db.url);
    const get404 = {
      "http.request.method": "GET",
      "http.response.status_code": 404,
    };
    await server.app.get(PostgresIngestSink).write(
      batch("shop", [
        root(1, "server", get404),
        root(2, "server", get404),
        root(
          3,
          "server",
          { "http.request.method": "GET", "http.response.status_code": 500 },
          true,
        ),
        root(4, "server", { "http.request.method": "POST" }),
        root(5, "server", {
          "http.request.method": "GET",
          "http.route": "/orders",
          "http.response.status_code": 200,
        }),
        root(6, "consumer", {}, true),
        root(7, "client", { "http.request.method": "GET" }),
      ]),
    );
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    await db?.drop();
  });

  it("the list of routes, the requests, the timeline and explain agree", async () => {
    const { routes } = await get<{
      routes: { method: string; route: string; count: number }[];
    }>("routes?windowMinutes=15");
    expect(
      routes.find((r) => r.route === "(unmatched)" && r.method === "GET")
        ?.count,
    ).toBe(3);
    const page = await get<Ids>(`traces?${UNMATCHED}&method=GET`);
    expect(page.items.map((t) => t.traceId).sort()).toEqual(
      [1, 2, 3].map((n) => id(n, 32)),
    );
    const all = await get<Ids>(`traces?${UNMATCHED}`);
    expect(all.items).toHaveLength(4);
    const timeline = await get<TraceTimelineResponse>(
      `traces/timeline?windowMinutes=15&${UNMATCHED}&method=GET`,
    );
    const sum = (key: "ok" | "clientError" | "serverError") =>
      timeline.buckets.reduce((n, b) => n + b[key], 0);
    expect([sum("ok"), sum("clientError"), sum("serverError")]).toEqual([
      0, 2, 1,
    ]);
    const explain = await get<RouteExplainResponse>(
      `routes/explain?windowMinutes=15&${UNMATCHED}&method=GET`,
    );
    expect(explain.after.traces).toBe(3);
  });

  it("the errors and their insights are of those requests, not of a job without a route", async () => {
    const errors = await get<Ids>(`errors?${UNMATCHED}`);
    expect(errors.items.map((e) => e.traceId)).toEqual([id(3, 32)]);
    const insights = await get<ErrorInsightsResponse>(
      `errors/insights?${UNMATCHED}`,
    );
    expect(insights.total).toBe(1);
    expect(insights.heatmap.flat().reduce((n, c) => n + c, 0)).toBe(1);
  });
});
