import type { SpanRecord } from "@nestrix-js/protocol";
import { describe, expect, it } from "vitest";

import {
  firstFailure,
  isDbSpan,
  isSlowDbSpan,
  repeatedQueries,
} from "@/lib/trace-insights";

const span = (
  id: string,
  durationMs: number,
  attributes: SpanRecord["attributes"] = {},
): SpanRecord => ({
  spanId: id,
  name: id,
  kind: "client",
  startTimeUnixMs: 0,
  durationMs,
  attributes,
  events: [],
  status: { code: "unset" },
  links: [],
});
const db = (id: string, ms: number, text?: string) =>
  span(id, ms, {
    "db.system.name": "postgresql",
    ...(text === undefined ? {} : { "db.query.text": text }),
  });

describe("slow database spans", () => {
  it("is slow only above 100 ms and only for a database span", () => {
    expect(isSlowDbSpan(db("a", 100.5))).toBe(true);
    expect(isSlowDbSpan(db("a", 100))).toBe(false);
    expect(isSlowDbSpan(span("a", 500))).toBe(false);
  });
  it("accepts the legacy db.system attribute", () => {
    const legacy = span("a", 150, { "db.system": "mysql" });
    expect(isDbSpan(legacy)).toBe(true);
    expect(isSlowDbSpan(legacy)).toBe(true);
  });
});

describe("repeatedQueries", () => {
  it("groups by statement from three occurrences, with count, total and span ids", () => {
    const groups = repeatedQueries([
      db("1", 10, "SELECT 1"),
      db("2", 20, "SELECT 1"),
      db("3", 30, "SELECT 1"),
      db("4", 5, "SELECT 2"),
      db("5", 5, "SELECT 2"),
    ]);
    expect(groups).toEqual([
      { text: "SELECT 1", count: 3, totalMs: 60, spanIds: ["1", "2", "3"] },
    ]);
  });
  it("orders by total time and ignores non-database spans and missing text", () => {
    const groups = repeatedQueries([
      db("1", 1, "A"),
      db("2", 1, "A"),
      db("3", 1, "A"),
      db("4", 50, "B"),
      db("5", 50, "B"),
      db("6", 50, "B"),
      db("7", 50, undefined),
      db("8", 50, undefined),
      db("9", 50, undefined),
      span("10", 99, { "db.query.text": "C" }),
      span("11", 99, { "db.query.text": "C" }),
      span("12", 99, { "db.query.text": "C" }),
    ]);
    expect(groups.map((g) => g.text)).toEqual(["B", "A"]);
  });
  it("counts the longest run of calls, not a timer's", () => {
    const at = (id: string, startTimeUnixMs: number, ms = 5) => ({
      ...db(id, ms, "A"),
      startTimeUnixMs,
    });
    expect(
      repeatedQueries([at("1", 0), at("2", 10_000), at("3", 20_000)]),
    ).toEqual([]);
    // A slow call: the pause is from its end, also when a shorter one ran beside it.
    expect(
      repeatedQueries([
        at("late", 30_000),
        at("3", 5500),
        at("2", 100),
        at("1", 0, 5000),
      ]),
    ).toEqual([
      { text: "A", count: 3, totalMs: 5010, spanIds: ["1", "2", "3"] },
    ]);
  });
  it("returns nothing when no statement repeats", () => {
    expect(repeatedQueries([db("1", 1, "A"), db("2", 1, "A")])).toEqual([]);
  });
});

describe("firstFailure", () => {
  const span = (
    spanId: string,
    parentSpanId: string | undefined,
    start: number,
    durationMs: number,
    code: "ok" | "error",
    message?: string,
  ) =>
    ({
      spanId,
      parentSpanId,
      startTimeUnixMs: start,
      durationMs,
      status: { code, ...(message === undefined ? {} : { message }) },
      events: [],
      attributes: {},
    }) as unknown as SpanRecord;

  it("names the span inside when the request around it ended a moment earlier", () => {
    const found = firstFailure([
      span("a", undefined, 0, 22.6, "error", "outer"),
      span("b", "a", 1, 22, "error", "inner"),
    ]);
    expect(found?.span.spanId).toBe("b");
  });

  it("takes the failed span that ended first, not the root around it", () => {
    const found = firstFailure([
      span("a", undefined, 0, 100, "error", "outer"),
      span("b", "a", 10, 20, "error", "inner"),
      span("c", "a", 50, 10, "error", "later"),
    ]);
    expect(found?.span.spanId).toBe("b");
    expect(found?.message).toBe("inner");
  });
  it("breaks a tie in favour of the deeper span", () => {
    const found = firstFailure([
      span("a", undefined, 0, 10, "error"),
      span("b", "a", 0, 10, "error"),
    ]);
    expect(found?.span.spanId).toBe("b");
  });
  it("reads the exception event when the status has no message", () => {
    const thrown = span("a", undefined, 0, 1, "error");
    thrown.events = [
      {
        name: "exception",
        timeUnixMs: 0,
        attributes: { "exception.message": "boom" },
      },
    ];
    expect(firstFailure([thrown])?.message).toBe("boom");
  });
  it("is undefined without a failed span", () => {
    expect(firstFailure([span("a", undefined, 0, 1, "ok")])).toBeUndefined();
  });
});
