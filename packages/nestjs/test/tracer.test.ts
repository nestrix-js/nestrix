// Nestrix's tracer (D-138) against the SDK's own: the same calls must leave the same span.
import {
  type Span as ApiSpan,
  type Context,
  INVALID_SPAN_CONTEXT,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  type ReadableSpan,
  type Sampler,
  SamplingDecision,
  type SpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { NestrixTracer } from "../src/otel/tracer.js";

const T0 = 1_700_000_000_000;
const LOCAL = {
  traceId: "a".repeat(32),
  spanId: "b".repeat(16),
  traceFlags: TraceFlags.SAMPLED,
};
const under = (sc: object): Context =>
  trace.setSpanContext(ROOT_CONTEXT, { ...LOCAL, ...sc });

function rig(decision = SamplingDecision.RECORD_AND_SAMPLED) {
  const calls: string[] = [];
  const asked: unknown[] = [];
  const spans: ReadableSpan[] = [];
  const processor: SpanProcessor = {
    onStart: (span) => void calls.push(`start ${span.name}`),
    onEnding: (span) => {
      calls.push(`ending ${span.name} ${span.ended}`);
      span.setAttribute("ending", true);
    },
    onEnd: (span) => {
      calls.push(`end ${span.name} ${span.ended}`);
      spans.push(span);
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  const sampler: Sampler = {
    // The SDK cleans the start attributes and links first; Nestrix's samplers read known keys only.
    shouldSample: (_ctx, traceId, name, kind) => {
      asked.push([traceId.length, name, kind]);
      return { decision };
    },
    toString: () => "test",
  };
  const resource = resourceFromAttributes({ "service.name": "t" });
  const sdk = new TracerProvider({
    resource,
    sampler,
    spanProcessors: [processor],
  });
  return {
    calls,
    asked,
    spans,
    sdk: sdk.getTracer("lib", "1.0", { schemaUrl: "s" }),
    own: new NestrixTracer(
      { name: "lib", version: "1.0", schemaUrl: "s" },
      { resource, sampler, processors: [processor] },
    ),
  };
}

/** What `run` leaves with one tracer; random ids become their length. */
function record(
  which: "sdk" | "own",
  run: (tracer: Tracer) => unknown,
  decision?: SamplingDecision,
) {
  const r = rig(decision);
  const returned = run(r[which]);
  const seen = r.spans.map((s) => {
    const sc = s.spanContext();
    return {
      name: s.name,
      kind: s.kind,
      traceId: sc.traceId === LOCAL.traceId ? "parent's" : sc.traceId.length,
      spanId: /^[0-9a-f]{16}$/.test(sc.spanId),
      flags: sc.traceFlags,
      traceState: sc.traceState?.serialize(),
      parent: s.parentSpanContext && {
        ...s.parentSpanContext,
        spanId: s.parentSpanContext.spanId.length,
      },
      startTime: s.startTime,
      endTime: s.endTime,
      duration: s.duration,
      status: s.status,
      attributes: s.attributes,
      links: s.links,
      events: s.events,
      ended: s.ended,
      resource: s.resource.attributes,
      scope: s.instrumentationScope,
      dropped: [
        s.droppedAttributesCount,
        s.droppedEventsCount,
        s.droppedLinksCount,
      ],
    };
  });
  return { seen, calls: r.calls, asked: r.asked, returned };
}

const many = Object.fromEntries(
  Array.from({ length: 140 }, (_, i) => [`k${i}`, i]),
);
const at = { startTime: T0 };
const over = T0 + 25.5;

const cases: Record<string, (tracer: Tracer) => unknown> = {
  plain: (t) => t.startSpan("a", at, ROOT_CONTEXT).end(over),
  "every kind of attribute": (t) => {
    const span = t.startSpan(
      "a",
      {
        ...at,
        kind: SpanKind.CLIENT,
        attributes: {
          s: "x",
          n: 1.5,
          b: false,
          list: ["a", "b"],
          mixed: ["a", 1],
          holes: ["a", null, undefined],
          o: { a: 1 },
          f: () => 1,
          u: undefined,
          z: null,
          "": 1,
          nan: Number.NaN,
        } as never,
      },
      ROOT_CONTEXT,
    );
    span
      .setAttribute("s", "y")
      .setAttribute("late", [1, 2])
      .setAttribute("bad", Symbol("x") as never)
      .setAttribute("", 1);
    span.setAttributes({ n: 2, more: true, none: undefined });
    span.end(over);
  },
  "more than 128 attributes": (t) => {
    const span = t.startSpan("a", { ...at, attributes: many }, ROOT_CONTEXT);
    span.setAttribute("k3", "changed").setAttribute("one more", 1);
    span.end(over);
  },
  events: (t) => {
    const span = t.startSpan("a", at, ROOT_CONTEXT);
    span.addEvent("bare", T0 + 1);
    span.addEvent("with", { a: 1, bad: {} as never }, T0 + 2);
    span.addEvent("hr", [1_700_000_000, 5]);
    for (let i = 0; i < 130; i++) span.addEvent(`e${i}`, { i }, T0 + 3);
    span.end(over);
  },
  exceptions: (t) => {
    const span = t.startSpan("a", at, ROOT_CONTEXT);
    span.recordException("text", T0 + 1);
    span.recordException({ name: "E", message: "m", stack: "s" }, T0 + 1);
    span.recordException({ code: 42, message: "m" }, T0 + 1);
    span.recordException({} as never, T0 + 1);
    span.end(over);
  },
  links: (t) => {
    const link = { context: LOCAL, attributes: { a: 1, bad: {} as never } };
    const span = t.startSpan("a", { ...at, links: [link] }, ROOT_CONTEXT);
    span
      .addLink({ context: LOCAL })
      .addLinks(Array.from({ length: 130 }, () => link));
    span.end(over);
  },
  "status and name": (t) => {
    for (const all of [
      [{ code: SpanStatusCode.ERROR, message: "m" }],
      [{ code: SpanStatusCode.ERROR, message: 5 as never }],
      [
        { code: SpanStatusCode.OK, message: "gone" },
        { code: SpanStatusCode.ERROR },
      ],
      [
        { code: SpanStatusCode.ERROR, message: "m" },
        { code: SpanStatusCode.UNSET },
      ],
    ]) {
      const span = t.startSpan("a", at, ROOT_CONTEXT);
      for (const status of all) span.setStatus(status);
      span.updateName("b").end(over);
    }
  },
  "nothing changes after the end": (t) => {
    const span = t.startSpan("a", at, ROOT_CONTEXT);
    span.end(over);
    const recording = span.isRecording();
    span
      .setAttribute("x", 1)
      .setAttributes({ y: 1 })
      .addEvent("e")
      .addLink({ context: LOCAL });
    span
      .setStatus({ code: SpanStatusCode.ERROR })
      .updateName("z")
      .end(over + 5);
    span.recordException("late");
    return recording;
  },
  "an end before the start": (t) =>
    t.startSpan("a", at, ROOT_CONTEXT).end(T0 - 5),
  "times as Date and hrtime": (t) => {
    t.startSpan("a", { startTime: new Date(T0) }, ROOT_CONTEXT).end(
      new Date(over),
    );
    t.startSpan("a", { startTime: [1_700_000_000, 1] }, ROOT_CONTEXT).end([
      1_700_000_001, 0,
    ]);
  },
  "what is no time at all": (t) => {
    for (const time of [5n, "2026-01-01", {}, [1], null] as never[]) {
      const span = t.startSpan("a", { startTime: time ?? T0 }, ROOT_CONTEXT);
      span.addEvent("e", {}, time).recordException("x", time);
      span.end(time);
    }
  },
  "null where the types ask for a value": (t) => {
    const nothing = null as never;
    const options = { ...at, attributes: nothing, links: nothing };
    const span = t.startSpan("a", options, ROOT_CONTEXT);
    span.setAttribute("a", 1).setAttributes(nothing);
    span.setAttributes(undefined as never).addEvent("e", nothing, T0);
    span.end(over);
    t.startSpan("b", { ...at, attributes: "text" as never }, ROOT_CONTEXT).end(
      over,
    );
  },
  "a DOMException, whose code is 0": (t) => {
    const span = t.startSpan("a", at, ROOT_CONTEXT);
    const error = new DOMException("bad", "OperationError");
    Object.defineProperty(error, "stack", { value: "s" });
    span.recordException(error, T0);
    span.end(over);
  },
  "what an app writes to the span itself": (t) => {
    const attributes = Object.freeze({ a: 1 });
    const context = { context: LOCAL };
    for (const name of ["a", "b"]) {
      const span = t.startSpan(name, { ...at, attributes }, ROOT_CONTEXT);
      if (name === "a") {
        const open = span as unknown as {
          attributes: Record<string, unknown>;
          status: { code: number };
          links: unknown[];
          events: unknown[];
        };
        open.attributes.b = 2;
        open.status.code = SpanStatusCode.ERROR;
        open.links.push(context);
        open.events.push({ name: "e", time: [1, 2] });
      }
      span.end(over);
    }
  },
  "a local parent": (t) => t.startSpan("a", at, under({})).end(over),
  "a remote parent": (t) =>
    t.startSpan("a", at, under({ isRemote: true })).end(over),
  "a remote parent with bad ids": (t) =>
    t
      .startSpan("a", at, under({ isRemote: true, traceId: "z".repeat(32) }))
      .end(over),
  "a local parent with bad ids": (t) =>
    t.startSpan("a", at, under({ traceId: "z".repeat(32) })).end(over),
  "a parent without ids": (t) => {
    for (const parent of [{ traceFlags: 1 }, null] as never[]) {
      t.startSpan("a", at, trace.setSpanContext(ROOT_CONTEXT, parent)).end(
        over,
      );
    }
  },
  "a running and an ended parent": (t) => {
    const parent = t.startSpan("p", at, under({}));
    const below = trace.setSpan(ROOT_CONTEXT, parent);
    t.startSpan("a", at, below).end(over);
    parent.end(over);
    t.startSpan("b", at, below).end(over);
    return parent.spanContext().traceId;
  },
  "an invalid parent": (t) =>
    t
      .startSpan(
        "a",
        at,
        trace.setSpanContext(ROOT_CONTEXT, INVALID_SPAN_CONTEXT),
      )
      .end(over),
  "root: true": (t) =>
    t.startSpan("a", { ...at, root: true }, under({})).end(over),
  "tracing suppressed": (t) => {
    const span = t.startSpan("a", at, suppressTracing(ROOT_CONTEXT));
    span.end(over);
    return [span.isRecording(), span.spanContext()];
  },
  startActiveSpan: (t) => [
    t.startActiveSpan("a", (s) => s.end()),
    t.startActiveSpan("b", at, (s) => s.end(over) ?? 2),
    t.startActiveSpan("c", at, under({}), (s) => s.end(over) ?? 3),
    t.startActiveSpan("d", at, undefined as never, (s) => {
      t.startSpan("e", at).end(over);
      s.end(over);
    }),
  ],
};

describe("NestrixTracer against the SDK's tracer", () => {
  it.each(Object.keys(cases))("%s", (name) => {
    const run = cases[name] as (tracer: Tracer) => unknown;
    const clock = vi.spyOn(Date, "now").mockReturnValue(T0 + 7);
    onTestFinished(() => clock.mockRestore());
    const strip = (result: ReturnType<typeof record>) =>
      // The one case that reads the clock: only its shape can be equal.
      name === "startActiveSpan"
        ? {
            ...result,
            seen: result.seen.map((s, i) =>
              i === 0 ? { ...s, startTime: 0, endTime: 0, duration: 0 } : s,
            ),
          }
        : result;
    expect(strip(record("own", run))).toEqual(strip(record("sdk", run)));
  });

  it("copies a list, so that the caller's later change does not reach the span", () => {
    const { own, spans } = rig();
    const header = ["a", "b"];
    const attributes = Object.freeze({ "http.request.header.x": header });
    const span = own.startSpan("a", { ...at, attributes }, ROOT_CONTEXT);
    span.setAttribute("late", header);
    header.push("c");
    span.end(over);
    expect(spans[0]?.attributes).toEqual({
      "http.request.header.x": ["a", "b"],
      late: ["a", "b"],
      ending: true,
    });
  });

  it("asks the sampler once and starts nothing it refuses", () => {
    const run = (t: Tracer) => {
      const span = t.startSpan("a", { ...at, attributes: { a: 1 } }, under({}));
      span.setAttribute("x", 1).end(over);
      return [
        span.isRecording(),
        span.spanContext().traceId,
        span.spanContext().traceFlags,
      ];
    };
    const own = record("own", run, SamplingDecision.NOT_RECORD);
    expect(own).toEqual(record("sdk", run, SamplingDecision.NOT_RECORD));
    expect(own.calls).toEqual([]);
    expect(own.asked).toHaveLength(1);
  });

  it("records without the sampled flag when the sampler says so", () => {
    const run = (t: Tracer) => t.startSpan("a", at, ROOT_CONTEXT).end(over);
    const own = record("own", run, SamplingDecision.RECORD);
    expect(own).toEqual(record("sdk", run, SamplingDecision.RECORD));
    expect(own.seen[0]?.flags).toBe(TraceFlags.NONE);
  });

  it("reads the clock like the SDK: a start and an end that were not given", () => {
    const { own, spans } = rig();
    const before = Date.now();
    own.startSpan("a", {}, ROOT_CONTEXT).end();
    const [seconds, nanos] = (spans[0] as ReadableSpan).startTime;
    const start = seconds * 1e3 + nanos / 1e6;
    expect(Math.abs(start - before)).toBeLessThan(1000);
    expect((spans[0] as ReadableSpan).duration[0]).toBe(0);
    expect((spans[0] as ReadableSpan).duration[1]).toBeGreaterThanOrEqual(0);
  });

  it("gives every span its own ids, across the batches they are drawn in", () => {
    const { own } = rig();
    const ids = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const sc = own.startSpan("a", at, ROOT_CONTEXT).spanContext();
      expect(sc.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(sc.spanId).toMatch(/^[0-9a-f]{16}$/);
      ids.add(sc.traceId).add(sc.spanId);
    }
    expect(ids.size).toBe(4000);
  });

  it("never writes to attributes the caller shares, frozen or not", () => {
    const { own, spans } = rig();
    const frozen = Object.freeze({ a: 1 });
    const plain = { a: 1 };
    for (const attributes of [frozen, plain]) {
      const first: ApiSpan = own.startSpan(
        "a",
        { ...at, attributes },
        ROOT_CONTEXT,
      );
      const second = own.startSpan("b", { ...at, attributes }, ROOT_CONTEXT);
      first.setAttribute("a", 2).setAttribute("b", 3);
      first.end(over);
      second.end(over);
      expect(attributes).toEqual({ a: 1 });
    }
    expect(spans.map((s) => s.attributes)).toEqual([
      { a: 2, b: 3, ending: true },
      { a: 1, ending: true },
      { a: 2, b: 3, ending: true },
      { a: 1, ending: true },
    ]);
  });
});
