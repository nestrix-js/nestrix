// `methods.minDurationMs` (issue #98, D-119): a short call gets no span unless it failed or
// something used the span while it ran; every call is still counted.
import { setTimeout as sleep } from "node:timers/promises";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { NestrixInstrument } from "../../src/methods/instrument.js";
import {
  configureMethods,
  planOf,
  resetMethodsForTests,
} from "../../src/methods/registry.js";
import {
  inParent,
  methodSpans,
  recordingSink,
  resetSpans,
  setupTracing,
  spans,
} from "./helpers.js";

setupTracing();
const PARENT_ID = "b7ad6b7169203331";
const configure = (include: unknown[], minDurationMs: number) =>
  configureMethods(
    {
      enabled: true,
      entriesOnly: false,
      include: include as never,
      exclude: [],
      enhancers: [],
      minDurationMs,
    },
    [],
  );
const decorate = <T>(i: T): T => NestrixInstrument.instanceDecorator(i) as T;
const names = () => methodSpans().map((s) => s.name);
const parentOf = (name: string) =>
  spans().find((s) => s.name === name)?.parentSpanContext?.spanId;
const idOf = (name: string) =>
  spans()
    .find((s) => s.name === name)
    ?.spanContext().spanId;
const ms = (t: [number, number]) => t[0] * 1e3 + t[1] / 1e6;

class Leaf {
  quick(n: number): number {
    return n + 1;
  }
  async quickAsync(): Promise<string> {
    return "a";
  }
  fail(): never {
    throw new Error("boom");
  }
  tag(): void {
    trace.getActiveSpan()?.setAttribute("app.key", "v");
  }
  child(): void {
    trace.getTracer("app").startSpan("app child").end();
  }
  slow(): Promise<void> {
    return sleep(60);
  }
  later(): { go: () => void } {
    const ctx = context.active();
    return {
      go: () =>
        context.with(ctx, () =>
          trace.getTracer("app").startSpan("late child").end(),
        ),
    };
  }
}
class Outer {
  constructor(private readonly leaf: Leaf) {}
  quick(): number {
    return this.leaf.quick(1);
  }
  failing(): never {
    return this.leaf.fail();
  }
}

afterEach(() => {
  resetSpans();
  resetMethodsForTests();
});

describe("methods.minDurationMs", () => {
  // Far above what any call but `slow` takes, so a loaded machine changes nothing.
  const boot = (min = 40) => {
    configure([Leaf, Outer], min);
    const leaf = decorate(new Leaf());
    return { leaf, outer: decorate(new Outer(leaf)) };
  };

  it("leaves out short calls, sync, async and nested, and still counts them", async () => {
    const { leaf, outer } = boot();
    const sink = recordingSink();
    try {
      expect(inParent(() => outer.quick())).toBe(2);
      await expect(inParent(() => leaf.quickAsync())).resolves.toBe("a");
    } finally {
      sink.dispose();
    }
    expect(spans()).toEqual([]);
    expect(sink.calls.map((c) => c.method)).toEqual([
      "quick",
      "quick",
      "quickAsync",
    ]);
  });

  it("keeps a call that took as long, with its own start and duration", async () => {
    const { leaf } = boot();
    const before = Date.now();
    await inParent(() => leaf.slow());
    const [span, ...rest] = methodSpans();
    expect(rest).toEqual([]);
    expect(span?.name).toBe("Leaf.slow");
    expect(span?.parentSpanContext?.spanId).toBe(PARENT_ID);
    expect(ms(span?.duration as [number, number])).toBeGreaterThan(50);
    expect(ms(span?.startTime as [number, number])).toBeGreaterThanOrEqual(
      before,
    );
    expect(ms(span?.startTime as [number, number])).toBeLessThan(before + 40);
  });

  it("keeps a failed call and its callers: one occurrence, propagated above", () => {
    const { outer } = boot();
    expect(() => inParent(() => outer.failing())).toThrow("boom");
    expect(names()).toEqual(["Leaf.fail", "Outer.failing"]);
    expect(parentOf("Leaf.fail")).toBe(idOf("Outer.failing"));
    expect(parentOf("Outer.failing")).toBe(PARENT_ID);
    const [leaf, outerSpan] = methodSpans();
    expect(leaf?.status.code).toBe(SpanStatusCode.ERROR);
    expect(
      [leaf, outerSpan].map(
        (s) => s?.events[0]?.attributes?.["nestrix.exception.propagated"],
      ),
    ).toEqual([undefined, true]);
  });

  it("keeps a call whose span was used: a child span, an attribute", () => {
    const { leaf } = boot();
    inParent(() => leaf.child());
    inParent(() => leaf.tag());
    expect(names()).toEqual(["Leaf.child", "Leaf.tag"]);
    expect(parentOf("app child")).toBe(idOf("Leaf.child"));
    expect(methodSpans()[1]?.attributes["app.key"]).toBe("v");
  });

  it("the span in the context has an SDK span's attributes, for processors that copy them down", () => {
    class Reader {
      read(): unknown {
        const span = trace.getActiveSpan()?.setAttribute("tenant", "t1");
        return (span as { attributes?: unknown } | undefined)?.attributes;
      }
    }
    configure([Reader], 40);
    const reader = decorate(new Reader());
    expect(inParent(() => reader.read())).toMatchObject({
      tenant: "t1",
      "nestrix.method": "read",
    });
  });

  it("work that outlives a left-out call still gets its parent, ended with the call's duration", async () => {
    const { leaf } = boot();
    const { go } = inParent(() => leaf.later());
    expect(spans()).toEqual([]);
    await sleep(60);
    go();
    expect(names()).toEqual(["Leaf.later"]);
    expect(parentOf("late child")).toBe(idOf("Leaf.later"));
    expect(ms(methodSpans()[0]?.duration as [number, number])).toBeLessThan(40);
  });

  it("no span under an unsampled parent, and the first span under a remote parent is kept", () => {
    const { leaf } = boot();
    const under = (traceFlags: number, isRemote: boolean) =>
      context.with(
        trace.setSpan(
          context.active(),
          trace.wrapSpanContext({
            traceId: "0af7651916cd43dd8448eb211c80319c",
            spanId: PARENT_ID,
            traceFlags,
            isRemote,
          }),
        ),
        () => leaf.child(),
      );
    under(0, false);
    expect(names()).toEqual([]);
    context.with(
      trace.setSpan(
        context.active(),
        trace.wrapSpanContext({
          traceId: "0af7651916cd43dd8448eb211c80319c",
          spanId: PARENT_ID,
          traceFlags: 1,
          isRemote: true,
        }),
      ),
      () => leaf.quick(1),
    );
    expect(names()).toEqual(["Leaf.quick"]);
  });

  it("a tracer that throws: the method runs once, the app's use of the span does not throw", () => {
    const { leaf } = boot();
    const real = trace.getTracer;
    trace.getTracer = ((name: string) => {
      if (name === "@nestrix-js/nestjs") throw new Error("tracer fault");
      return real.call(trace, name);
    }) as typeof trace.getTracer;
    try {
      inParent(() => leaf.child());
      expect(() => inParent(() => leaf.fail())).toThrow("boom");
    } finally {
      trace.getTracer = real;
    }
    expect(parentOf("app child")).toBe(PARENT_ID);
    expect(names()).toEqual([]);
  });

  it("a deep recursion that throws returns its error promptly, every call recorded and connected", () => {
    class Deep {
      down(n: number): number {
        if (n === 0) throw new Error("bottom");
        return this.down(n - 1);
      }
    }
    configure([Deep], 1000);
    const deep = decorate(new Deep());
    expect(() => inParent(() => deep.down(500))).toThrow("bottom");
    const found = methodSpans();
    expect(found).toHaveLength(501);
    const ids = new Set(found.map((s) => s.spanContext().spanId));
    expect(
      found.filter((s) => !ids.has(s.parentSpanContext?.spanId ?? "")),
    ).toHaveLength(1);
  });

  it("a runaway recursion ends in the app's own RangeError", () => {
    class Runaway {
      down(): number {
        return this.down() + 1;
      }
    }
    configure([Runaway], 1000);
    const runaway = decorate(new Runaway());
    expect(() => inParent(() => runaway.down())).toThrow(RangeError);
  });

  it("a method that reschedules itself: each call starts the one before, so no chain is held", async () => {
    let left = 50;
    class Poller {
      poll(done: () => void): void {
        if (--left === 0) done();
        else setImmediate(() => this.poll(done));
      }
    }
    configure([Poller], 1000);
    const poller = decorate(new Poller());
    await new Promise<void>((resolve) => inParent(() => poller.poll(resolve)));
    // All but the last, which nothing used.
    expect(names()).toEqual(Array(49).fill("Poller.poll"));
  });

  it("reading the active span while one starts (a processor, a sampler) starts no other", () => {
    const { leaf } = boot();
    const real = trace.getTracer;
    let started = 0;
    trace.getTracer = ((name: string) => {
      const tracer = real.call(trace, name);
      if (name !== "@nestrix-js/nestjs") return tracer;
      return {
        startSpan: (...args: Parameters<typeof tracer.startSpan>) => {
          started++;
          expect(trace.getActiveSpan()?.spanContext().spanId).toBe(PARENT_ID);
          return tracer.startSpan(...args);
        },
      };
    }) as typeof trace.getTracer;
    try {
      inParent(() => leaf.tag());
    } finally {
      trace.getTracer = real;
    }
    expect(started).toBe(1);
    expect(methodSpans()[0]?.attributes["app.key"]).toBe("v");
  });

  it("two apps tracing one class: the smaller minimum applies while both run", () => {
    configure([Leaf], 40);
    const dispose = configure([Leaf], 0);
    decorate(new Leaf());
    expect(planOf(Leaf)?.minDurationMs).toBe(0);
    dispose();
    expect(planOf(Leaf)?.minDurationMs).toBe(40);
  });
});
