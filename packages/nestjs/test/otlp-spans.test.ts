// D-138: Nestrix's OTLP writer says what OpenTelemetry's says about the same spans.
import { type Attributes, createTraceState } from "@opentelemetry/api";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import {
  encodeSpan,
  readResponse,
  writeBatch,
} from "../src/otel/otlp-spans.js";
import { readTraceRequest } from "./otlp-protobuf.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const resource = resourceFromAttributes({ "service.name": "api", pid: 42 });
const scope = { name: "@nestrix-js/nestjs", version: "1.2.3" };

function span(overrides: Partial<ReadableSpan> = {}): ReadableSpan {
  return {
    name: "InvoicesService.list",
    kind: 0,
    spanContext: () => ({
      traceId: TRACE,
      spanId: "b7ad6b7169203331",
      traceFlags: 1,
    }),
    startTime: [1_798_400_000, 0],
    endTime: [1_798_400_000, 999_999_999],
    duration: [0, 999_999_999],
    ended: true,
    status: { code: 0 },
    attributes: {},
    links: [],
    events: [],
    resource,
    instrumentationScope: scope,
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    ...overrides,
  };
}

/** Without the fields that hold their default: OpenTelemetry writes them, Nestrix does not. */
function withoutDefaults(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDefaults);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (/^(dropped\w+|code|kind)$/.test(key) && item === 0) continue;
    const kept = withoutDefaults(item);
    if (key === "status" && Object.keys(kept as object).length === 0) continue;
    out[key] = kept;
  }
  return out;
}

const ours = (spans: ReadableSpan[]) =>
  readTraceRequest(writeBatch(spans.map((one) => encodeSpan(one))));

function expectSame(spans: ReadableSpan[]): void {
  const theirs = ProtobufTraceSerializer.serializeRequest(spans);
  expect(ours(spans)).toEqual(
    withoutDefaults(readTraceRequest(Buffer.from(theirs ?? []))),
  );
}

describe("encodeSpan and writeBatch", () => {
  it("writes every kind of value", () => {
    const attributes = {
      empty: "",
      short: "SELECT 1",
      "127": "a".repeat(127),
      "128": "a".repeat(128),
      long: "x".repeat(20_000),
      accents: "é".repeat(100),
      emoji: "a 👩‍💻 b",
      clé: "日本語",
      surrogate: "half \ud800 pair",
      zero: 0,
      port: 5432,
      large: Number.MAX_SAFE_INTEGER,
      negative: -5,
      smallest: Number.MIN_SAFE_INTEGER,
      fraction: 0.05,
      infinite: Number.POSITIVE_INFINITY,
      yes: true,
      no: false,
      list: ["a", "b".repeat(200), "é"],
      numbers: [1, -2, 0.5],
      none: [],
      nothing: undefined,
      nested: { a: { b: [1, { c: "d" }] } },
      bytes: new Uint8Array([0, 1, 255]),
    } as unknown as Attributes;
    expectSame([span({ attributes })]);
  });

  it("writes large integers", () => {
    const largest = 2 ** 63 - 1024;
    expectSame([
      span({ attributes: { a: 2 ** 53, b: 2 ** 60, c: largest, d: -largest } }),
      span({ attributes: { a: 2 ** 70, b: -(2 ** 70), c: 1e300 } }),
    ]);
  });

  it("writes a span whose names and ids are not what the types ask for", () => {
    const odd = undefined as never;
    const context = { traceId: TRACE, spanId: "abc", traceFlags: 1 };
    const [scopeSpans] = ours([
      span({
        name: odd,
        instrumentationScope: { name: odd, version: 2 as never },
        events: [{ name: odd, time: [1, 2] }],
        links: [{ context }, { context: { traceFlags: 1 } as never }],
      }),
    ]).resourceSpans[0].scopeSpans;
    expect(scopeSpans.scope).toEqual({ name: "", version: "2" });
    const [written] = scopeSpans.spans;
    expect(written).toMatchObject({ name: "", events: [{ name: "" }] });
    expect(written.links).toEqual([
      { traceId: TRACE, flags: 257 },
      { flags: 257 },
    ]);
  });

  it("keeps nothing of a span it cannot write", () => {
    const before = encodeSpan(span({ name: "a" }));
    const bad = {
      a: 1,
      toString: () => "",
      get b() {
        throw new Error("unreadable");
      },
    };
    expect(() => encodeSpan(span({ attributes: bad as never }))).toThrow();
    const after = encodeSpan(span({ name: "b" }));
    expect(after.start).toBe(before.end);
    expect(readTraceRequest(writeBatch([before, after]))).toEqual(
      ours([span({ name: "a" }), span({ name: "b" })]),
    );
  });

  it("leaves out or changes what the filter says", () => {
    const attributes = { secret: "x", kept: 1, gone: "y" };
    const filter = (name: string, value: unknown) =>
      name === "secret" ? "REDACTED" : name === "gone" ? undefined : value;
    const one = encodeSpan(span({ attributes }), filter);
    expect(readTraceRequest(writeBatch([one]))).toEqual(
      ours([span({ attributes: { secret: "REDACTED", kept: 1 } })]),
    );
  });

  it("writes counts as attributes, on small and large spans and in any order", () => {
    const sizes = [0, 100, 20_000, 300_000, 5];
    const attributes = (i: number) => ({ text: "x".repeat(sizes[i] ?? 0) });
    const spans = sizes.map((_, i) =>
      encodeSpan(span({ attributes: attributes(i) }), undefined, { lost: i }),
    );
    expect(readTraceRequest(writeBatch(spans))).toEqual(
      ours(
        sizes.map((_, i) =>
          span({ attributes: { ...attributes(i), lost: i } }),
        ),
      ),
    );
    const mixed = [2, 0, 1].map((i) => encodeSpan(span({ name: `${i}` })));
    expect(readTraceRequest(writeBatch([...mixed].reverse()))).toEqual(
      ours([1, 0, 2].map((i) => span({ name: `${i}` }))),
    );
  });

  it("writes parents, flags, state, status, events and links", () => {
    const traceState = createTraceState("vendor=1,other=2");
    const context = {
      traceId: TRACE,
      spanId: "00f067aa0ba902b7",
      traceFlags: 0,
      traceState,
      isRemote: true,
    };
    expectSame([
      span({ parentSpanContext: context, kind: 1 }),
      span({ parentSpanContext: { ...context, isRemote: false }, kind: 4 }),
      span({ spanContext: () => context, status: { code: 1 } }),
      span({ status: { code: 2, message: "Impossible: é".repeat(20) } }),
      span({
        events: [
          { name: "exception", time: [1_798_400_001, 5], attributes: { a: 1 } },
          { name: "é", time: [1_798_400_001, 5], droppedAttributesCount: 3 },
        ],
        links: [
          { context, attributes: { "link.why": "batch" } },
          { context: { ...context, isRemote: false } },
        ],
        droppedAttributesCount: 1,
        droppedEventsCount: 200,
        droppedLinksCount: 70_000,
      }),
    ]);
  });

  it("writes times to the nanosecond", () => {
    const seconds = [0, 1, 65_535, 65_536, 1_798_400_000, 4_294_967_296];
    expectSame(
      seconds.flatMap((s) =>
        [0, 1, 709_551_616, 999_999_999, 1_000_000_000].map((n) =>
          span({ startTime: [s, n], endTime: [s + 1, n] }),
        ),
      ),
    );
  });

  it("groups by resource and scope, and grows past its first buffer", () => {
    const other = resourceFromAttributes({ "service.name": "worker" });
    const spans = Array.from({ length: 3000 }, (_, i) =>
      span({
        name: `span ${i}`,
        resource: i % 5 === 0 ? other : resource,
        instrumentationScope: i % 3 === 0 ? { name: "prisma" } : scope,
        attributes: { i, text: "y".repeat(i % 400) },
      }),
    );
    expectSame(spans);
    // The buffer is used again: nothing of the batch before is left.
    expectSame([span()]);
    expectSame([]);
  });
});

describe("readResponse", () => {
  it("reads what the backend refused, and nothing from other answers", () => {
    const message = Buffer.from("too many spans");
    expect(
      readResponse(
        Buffer.concat([
          Buffer.from([0x0a, message.length + 5, 0x08, 0xac, 0x02, 0x12]),
          Buffer.from([message.length]),
          message,
        ]),
      ),
    ).toEqual({
      partialSuccess: { rejectedSpans: 300, errorMessage: "too many spans" },
    });
    expect(readResponse(Buffer.alloc(0))).toEqual({});
    expect(readResponse(Buffer.from("{}"))).toEqual({});
  });
});
