import type {
  ErrorGroup,
  Insight,
  QueryStatement,
  RouteCompareRow,
} from "@nestrix-js/protocol";
import { describe, expect, it } from "vitest";

import {
  buildFixList,
  type FixListInput,
  headline,
} from "@/views/overview/fix-list";

const group = (over: Partial<ErrorGroup>): ErrorGroup =>
  ({
    key: "k",
    pattern: "",
    count: 26,
    state: "ongoing",
    latestMessage: 'relation "archived_orders" does not exist',
    errorType: "42P01",
    route: "/reports/archive",
    ...over,
  }) as ErrorGroup;

const route = (
  method: string,
  path: string,
  count: number,
  errors: number,
  p50Ms = 10,
): RouteCompareRow =>
  ({
    method,
    route: path,
    before: { count: 0, errors: 0, p50Ms: 0, p95Ms: 0 },
    after: { count, errors, p50Ms, p95Ms: p50Ms * 2 },
  }) as RouteCompareRow;

const query = (over: Partial<QueryStatement>): QueryStatement =>
  ({
    statement: "select * from products where id = $1",
    kind: "database",
    repeatedIn: {
      traceId: "a".repeat(32),
      method: "GET",
      route: "/orders/:id",
      times: 6,
    },
    ...over,
  }) as QueryStatement;

const insight = (over: Partial<Insight>): Insight =>
  ({
    id: "route-latency:GET /slow",
    kind: "route-latency",
    title: "GET /slow p95 100 ms → 900 ms",
    detail: "d",
    before: 100,
    after: 900,
    link: { view: "route", params: { method: "GET", route: "/slow" } },
    ...over,
  }) as Insight;

const build = (over: Partial<FixListInput>) =>
  buildFixList({
    errors: [],
    routes: [],
    queries: [],
    attention: [],
    routeTimes: undefined,
    apdexMs: 300,
    scope: {},
    ...over,
  });

describe("buildFixList", () => {
  it("says a route fails every time, in plain words with the original code", () => {
    const [item] = build({
      errors: [group({})],
      routes: [route("GET", "/reports/archive", 26, 26)],
    });
    expect(item).toMatchObject({
      kind: "failing",
      title: "GET /reports/archive fails every time",
      reason:
        "The table archived_orders does not exist in the database. 26 of 26 requests failed.",
      code: "42P01",
      action: { href: "/errors?view=all&route=%2Freports%2Farchive" },
    });
  });

  it("gives the share when only some fail, and the original message of an unknown error", () => {
    const [item] = build({
      errors: [group({ errorType: "Error", latestMessage: "boom" })],
      routes: [route("GET", "/reports/archive", 100, 26)],
    });
    expect(item?.title).toBe("GET /reports/archive fails 26% of the time");
    expect(item?.reason).toBe("boom. 26 of 100 requests failed.");
    expect(item).not.toHaveProperty("code");
  });

  it("does not call a route failing when its requests succeed", () => {
    const [item] = build({
      errors: [group({})],
      routes: [route("GET", "/reports/archive", 26, 0)],
    });
    expect(item).toMatchObject({
      kind: "look",
      title: "/reports/archive works, but something inside it fails",
    });
  });

  const worse = insight({
    kind: "route-errors",
    title: "GET /pay error rate 0% → 40%",
    before: 0,
    after: 0.4,
    link: { view: "route", params: { method: "GET", route: "/pay" } },
  });

  it("never hides a failing route because its error is quiet, resolved or rare", () => {
    const routes = [route("GET", "/pay", 200, 80)];
    for (const over of [
      { state: "quiet" as const },
      { triage: { state: "resolved" } as never },
      { count: 2 },
    ])
      expect(
        build({
          routes,
          errors: [group({ route: "/pay", ...over })],
          attention: [worse],
        }).map((i) => i.kind),
      ).toEqual(["failing"]);
  });

  it("lists a failing route that no stored error explains", () => {
    const [item] = build({ routes: [route("GET", "/pay", 200, 200)] });
    expect(item).toMatchObject({
      kind: "failing",
      title: "GET /pay fails every time",
      reason: "200 of 200 requests failed.",
    });
  });

  it("does not say whether requests worked when the counts are missing", () => {
    const [item] = build({ errors: [group({})], routes: undefined });
    expect(item?.title).toBe("/reports/archive has errors");
  });

  it("keeps two methods of one path apart", () => {
    const items = build({
      errors: [group({ route: "/orders", count: 10 })],
      routes: [
        route("GET", "/orders", 990, 0),
        route("POST", "/orders", 10, 10),
      ],
    });
    expect(items.map((i) => i.title)).toEqual([
      "POST /orders fails every time",
    ]);
  });

  it("does not name a handled error as the cause", () => {
    const [item] = build({
      errors: [
        group({ route: "/a", count: 500, latestMessage: "redis down" }),
        group({
          route: "/a",
          count: 20,
          latestMessage: "x is undefined",
          errorType: "TypeError",
        }),
      ],
      routes: [route("GET", "/a", 500, 20)],
    });
    expect(item?.reason).toBe("x is undefined. 20 of 500 requests failed.");
  });

  it("calls a route that fails rarely a look, not failing", () => {
    const [item] = build({
      errors: [group({ route: "/a", count: 4 })],
      routes: [route("GET", "/a", 10_000, 4)],
    });
    expect(item?.kind).toBe("look");
  });

  it("does not take transactions for repeated queries", () => {
    expect(build({ queries: [query({ statement: "BEGIN" })] })).toEqual([]);
  });

  it("leaves out rare, quiet, resolved and ignored errors", () => {
    const triage = (state: string) => ({ triage: { state } }) as never;
    expect(
      build({
        errors: [
          group({ count: 2 }),
          group({ state: "quiet" }),
          group(triage("resolved")),
          group(triage("ignored")),
        ],
      }),
    ).toEqual([]);
  });

  it("has one entry per route: the most frequent error, not the insight about it too", () => {
    const items = build({
      errors: [group({ count: 5, key: "b" }), group({ count: 9 })],
      routes: [route("GET", "/reports/archive", 14, 14)],
      attention: [
        insight({
          kind: "error-group-new",
          link: { view: "errors", params: {} },
        }),
        insight({
          kind: "route-errors",
          link: {
            view: "route",
            params: { method: "GET", route: "/reports/archive" },
          },
        }),
      ],
    });
    expect(items).toHaveLength(1);
  });

  it("falls back to the error insights when the error list could not be read", () => {
    const items = build({
      errors: undefined,
      attention: [
        insight({
          kind: "error-group-new",
          title: "X is new",
          link: { view: "errors", params: {} },
        }),
      ],
    });
    expect(items.map((i) => i.title)).toEqual(["X is new"]);
  });

  it("names a repeated query once per route and promises one query only for a select", () => {
    const items = build({
      queries: [
        query({}),
        query({ statement: "select 2" }),
        query({
          statement: "insert into t values ($1)",
          repeatedIn: { traceId: "b".repeat(32), times: 4 },
        }),
        query({
          statement: "update t set a = $1",
          repeatedIn: {
            traceId: "c".repeat(32),
            name: "MailJob.run",
            times: 3,
          },
        }),
        query({ kind: "cache" }),
      ],
    });
    expect(items.map((i) => [i.title, i.reason])).toEqual([
      [
        "GET /orders/:id runs one query 6 times in one request",
        "One query could fetch them all.",
      ],
      [
        "Something runs one query 4 times in one run",
        "One statement could do them all.",
      ],
      [
        "MailJob.run runs one query 3 times in one run",
        "One statement could do them all.",
      ],
    ]);
    expect(items[0]?.action.href).toBe(`/traces/${"a".repeat(32)}`);
    expect(items.map((i) => i.action.label)).toEqual([
      "Open a request",
      "Open a run",
      "Open a run",
    ]);
  });

  it("lists a slow route with where its time goes, unless it is listed as slower already", () => {
    const routes = [
      route("GET", "/slow", 10, 0, 900),
      route("GET", "/other", 10, 0, 500),
      route("GET", "/rare", 4, 0, 5000),
    ];
    const items = build({
      routes,
      attention: [insight({})],
      routeTimes: [
        {
          method: "GET",
          route: "/other",
          traces: 10,
          timeByKind: { db: 90, app: 10 },
        },
      ],
    });
    expect(items.map((i) => [i.title, i.reason])).toEqual([
      ["GET /slow got slower", "The slowest 5% went from 100 ms to 900 ms."],
      [
        "GET /other is slow",
        "Usually 500 ms, almost all of it in the database.",
      ],
    ]);
  });

  it("keeps the service, environment and window in every link but a trace's window", () => {
    const items = build({
      errors: [group({})],
      queries: [query({})],
      scope: { service: "orders", windowMinutes: 60 },
    });
    expect(items[0]?.action.href).toBe(
      "/errors?view=all&route=%2Freports%2Farchive&service=orders&windowMinutes=60",
    );
    expect(items[1]?.action.href).toBe(
      `/traces/${"a".repeat(32)}?service=orders`,
    );
  });
});

describe("headline", () => {
  const of = (...kinds: ("failing" | "faster" | "look")[]) =>
    headline(kinds.map((kind) => ({ kind }) as never));
  it("counts what is listed", () => {
    expect(of()).toBe("Nothing needs fixing");
    expect(of("failing", "faster", "faster")).toBe(
      "One route is failing. Two could be faster.",
    );
    expect(of("faster")).toBe("One thing could be faster.");
    expect(of("failing", "failing", "look")).toBe(
      "Two routes are failing. One more thing needs a look.",
    );
    expect(of("look", "look")).toBe("Two things need a look.");
  });
});
