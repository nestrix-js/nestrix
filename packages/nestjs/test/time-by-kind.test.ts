// P16-02: `TraceSummary.timeByKind`, `OverviewResponse.routeTimes` and `QueryStatement.repeatedIn`
// from the embedded store.
import type { OverviewResponse } from "@nestrix-js/protocol";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeOverview, type RouteKinds } from "../src/overview/compute.js";
import { buildEmbeddedOverview } from "../src/overview/embedded.js";
import { RouteStatistics } from "../src/stats/route-stats.js";
import { createStoreProcessor } from "../src/store/processor.js";
import { buildQueryStats } from "../src/store/queries.js";
import {
  getOrCreateStore,
  resetStoreForTests,
  type TraceStore,
} from "../src/store/store.js";
import { recordingDiagnostics } from "./otel-helpers.js";
import { fakeSpan, serverRoot, spanId, traceId } from "./store-helpers.js";

const NOW = Math.floor(1_800_000_000_000 / 60_000) * 60_000 + 30_000;
const AT = NOW - 120_000;
const DB = { "db.system.name": "postgresql", "db.query.text": "SELECT ?" };

let store: TraceStore;
let ingest: (...spans: ReadableSpan[]) => void;

beforeEach(() => {
  resetStoreForTests();
  store = getOrCreateStore({}, recordingDiagnostics());
  store.attach({});
  const processor = createStoreProcessor(store);
  ingest = (...spans) => {
    for (const s of spans) processor.onEnd(s);
    store.drainNow();
  };
});
afterEach(() => resetStoreForTests());

const child = (
  trace: number,
  parent: string,
  durationMs: number,
  attributes: Record<string, unknown> = DB,
  extra: { id?: string; startMs?: number; error?: boolean } = {},
) =>
  fakeSpan({
    trace,
    id: extra.id ?? spanId(),
    parent: { spanId: parent },
    kind: 2,
    startMs: extra.startMs ?? AT + 1,
    durationMs,
    attributes,
    status: { code: extra.error ? 2 : 0 },
  });

const listed = () =>
  store.listTraces({ limit: 200 }).items.map((i) => i.timeByKind);

describe("trace list timeByKind", () => {
  it("sums own time: parallel children may exceed the duration, never below 0", () => {
    const root = spanId();
    ingest(
      serverRoot(1, { id: root, startMs: AT, durationMs: 100 }),
      child(1, root, 80),
      child(1, root, 70.00012, DB, { error: true }),
    );
    // The root's own time is max(0, 100 - 150) = 0, so `other` is absent.
    expect(listed()).toEqual([{ db: 150 }]);
  });

  it("is computed again after a late span", () => {
    const root = spanId();
    ingest(serverRoot(1, { id: root, startMs: AT, durationMs: 100 }));
    expect(listed()).toEqual([{ other: 100 }]);
    expect(listed()).toEqual([{ other: 100 }]);
    ingest(child(1, root, 30));
    expect(listed()).toEqual([{ other: 70, db: 30 }]);
  });
});

describe("overview routeTimes", () => {
  it("groups by the root's method and route, leaving out what is no HTTP request", () => {
    for (const trace of [1, 2]) {
      const root = spanId();
      ingest(
        serverRoot(trace, { id: root, startMs: AT, durationMs: 100 }),
        child(trace, root, 40),
      );
    }
    ingest(
      // No route: `RouteStats` calls it unmatched.
      serverRoot(3, {
        startMs: AT,
        durationMs: 10,
        attributes: { "http.request.method": "GET" },
      }),
      // A job.
      fakeSpan({ trace: 4, kind: 4, startMs: AT, durationMs: 999 }),
      // Before the current window.
      serverRoot(5, { startMs: NOW - 20 * 60_000, durationMs: 999 }),
    );
    const r: OverviewResponse = buildEmbeddedOverview(
      { stats: new RouteStatistics(NOW), store },
      15,
      300,
      NOW,
      false,
    );
    expect(r.routeTimes).toEqual([
      {
        method: "GET",
        route: "/items/:id",
        traces: 2,
        timeByKind: { db: 80, other: 120 },
      },
      {
        method: "GET",
        route: "(unmatched)",
        traces: 1,
        timeByKind: { other: 10 },
      },
    ]);
  });

  it("keeps the 50 routes with the most time, ties by method then route", () => {
    const facts = {
      kind: "server",
      dbSystem: undefined,
      messaging: false,
      http: true,
      nest: false,
    };
    const route = (method: string, name: string, ms: number): RouteKinds => ({
      method,
      route: name,
      traces: 1,
      kinds: [{ facts, ms }],
    });
    const routeKinds = [
      ...Array.from({ length: 50 }, (_, i) => route("GET", `/r${i}`, 5)),
      route("POST", "/a", 9),
      route("GET", "/b", 9),
      route("GET", "/a", 9),
      route("GET", "/tiny", 1),
    ];
    const out = computeOverview({
      nowUnixMs: NOW,
      windowMinutes: 15,
      apdexMs: 300,
      previousCovered: false,
      note: null,
      rows: [],
      status: { ok: 0, redirect: 0, clientError: 0, serverError: 0 },
      kinds: [],
      previousKinds: null,
      releases: [],
      routeKinds,
      errorGroups: { current: [], previous: [] },
      dependencies: { current: [], previous: [] },
    }).routeTimes;
    expect(out).toHaveLength(50);
    expect(out?.slice(0, 3).map((r) => `${r.method} ${r.route}`)).toEqual([
      "GET /a",
      "GET /b",
      "POST /a",
    ]);
    expect(out?.some((r) => r.route === "/tiny")).toBe(false);
  });
});

describe("queries repeatedIn", () => {
  const run = (trace: number, times: number, startMs: number) => {
    const root = spanId();
    ingest(
      serverRoot(trace, { id: root, startMs, durationMs: 100 }),
      ...Array.from({ length: times }, () =>
        child(trace, root, 1, DB, { startMs: startMs + 1 }),
      ),
    );
  };
  const repeatedIn = () =>
    buildQueryStats(store, 15, NOW).queries[0]?.repeatedIn;

  it("is absent under 3, then names the most repeats, the newest of equals", () => {
    run(1, 2, AT);
    expect(repeatedIn()).toBeUndefined();
    run(2, 4, AT + 1000);
    run(3, 4, AT + 3000);
    run(4, 4, AT + 2000);
    run(5, 3, AT + 4000);
    expect(repeatedIn()).toEqual({
      traceId: traceId(3),
      name: expect.any(String),
      times: 4,
      method: "GET",
      route: "/items/:id",
    });
  });

  it("does not count a timer's calls, a second or more apart", () => {
    const root = spanId();
    const at = (ms: number, took = 1) =>
      child(1, root, took, DB, { startMs: AT + ms });
    ingest(
      serverRoot(1, { id: root, startMs: AT, durationMs: 100 }),
      at(0),
      at(10_000),
      at(20_000),
      at(30_000),
    );
    expect(repeatedIn()).toBeUndefined();
    expect(buildQueryStats(store, 15, NOW).queries[0]).toMatchObject({
      count: 4,
      repeatedTraces: 0,
    });
    // A loop of three in the same trace, the first one slow.
    ingest(at(40_000, 3000), at(43_500), at(43_600));
    expect(repeatedIn()?.times).toBe(3);
  });
});
