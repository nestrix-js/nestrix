// Global state: no host SDK; Nestrix owns the provider. Method calls held without a span while the
// tail decision is open (issue #98, D-120), and database calls likewise (D-132): a dropped trace starts none, a kept one exports them all.
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  type Context,
  context,
  createContextKey,
  ROOT_CONTEXT,
  type Span,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { endDbSpan, startDbSpan } from "../src/integrations/db-span.js";
import { NestrixInstrument } from "../src/methods/instrument.js";
import {
  configureMethods,
  resetMethodsForTests,
} from "../src/methods/registry.js";
import { setupTelemetry } from "../src/otel/setup.js";
import type { TelemetryHandle } from "../src/otel/types.js";
import { SUPPRESS_TRACING_KEY } from "../src/outbound/rules.js";
import { ATTR_SAMPLING_PROBABILITY } from "../src/tail-sampling.js";
import {
  config,
  otlp,
  type Receiver,
  recordingDiagnostics,
  startReceiver,
} from "./otel-helpers.js";

class Price {
  round(n: number): number {
    return Math.round(n);
  }
  context(): unknown {
    return context.active();
  }
  /** Longer than 1 ms. */
  busy(): void {
    const end = performance.now() + 1.2;
    while (performance.now() < end);
  }
  run(fn: () => Promise<void>): Promise<void> {
    return fn();
  }
}
class Cart {
  constructor(private readonly price: Price) {}
  total(calls: number): void {
    for (let i = 0; i < calls; i++) this.price.round(i);
  }
  spin(calls: number): void {
    for (let i = 0; i < calls; i++) this.price.busy();
  }
  query(): void {
    trace.getTracer("db").startSpan("SELECT").end();
  }
  /** A database call as the drivers' wrappers make it. */
  load(id: number, error?: Error): void {
    const span = startDbSpan(
      {
        system: "postgresql",
        text: "SELECT * FROM carts WHERE id = $1",
        operation: "SELECT",
        target: "carts",
        namespace: "shop",
        address: "db.internal",
        port: 5432,
      },
      context.active(),
    );
    this.price.round(id);
    endDbSpan(span, error);
  }
  wait(until: Promise<void>): Promise<void> {
    return until.then(() => undefined);
  }
}

setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc") as () => void;
/** WeakRef targets live until the current job ends, so collect in later ones. */
async function collect(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sleep(5);
    gc();
  }
}

let receiver: Receiver;
let handle: TelemetryHandle | undefined;
let diagnostics: ReturnType<typeof recordingDiagnostics>;
/** Method spans started, kept or not. */
let started = 0;
const getTracer = trace.getTracer;

beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(async () => {
  await receiver.close();
});
afterEach(async () => {
  trace.getTracer = getTracer;
  await handle?.shutdown();
  handle = undefined;
  receiver.spans.length = 0;
  resetMethodsForTests();
});

function setup(
  overrides: Parameters<typeof config>[0] = {},
  minDurationMs = 0,
) {
  diagnostics = recordingDiagnostics();
  handle = setupTelemetry(
    config({
      export: {
        otlp: otlp(receiver.url),
        queue: {
          maxQueueSize: 30_000,
          maxExportBatchSize: 512,
          scheduledDelayMillis: 10,
        },
      },
      sampleRate: 0,
      ...overrides,
    }),
    diagnostics,
  );
  configureMethods(
    {
      enabled: true,
      entriesOnly: false,
      include: [Price, Cart],
      exclude: [],
      enhancers: [],
      minDurationMs,
    },
    [],
  );
  started = 0;
  trace.getTracer = ((name: string, version?: string) => {
    if (name === "@nestrix-js/nestjs") started++;
    return getTracer.call(trace, name, version);
  }) as typeof trace.getTracer;
  const price = NestrixInstrument.instanceDecorator(new Price()) as Price;
  const cart = NestrixInstrument.instanceDecorator(new Cart(price)) as Cart;
  return { cart, price };
}

/** Runs `fn` under a new root; the caller ends it. */
function request(fn: () => void): Span {
  const root = getTracer.call(trace, "test").startSpan("request");
  context.with(trace.setSpan(ROOT_CONTEXT, root), fn);
  return root;
}
const fail = (root: Span) => {
  root.setStatus({ code: SpanStatusCode.ERROR });
  root.end();
};
const count = (name: string) =>
  receiver.spans.filter((s) => s.name === name).length;
const one = (name: string) => receiver.spans.find((s) => s.name === name);

it("a dropped trace starts no method span", async () => {
  const { cart } = setup();
  request(() => cart.total(100)).end();
  await handle?.forceFlush();
  expect(started).toBe(0);
  expect(receiver.spans).toEqual([]);
});

it("a failed trace exports every call, connected, with its probability on the root", async () => {
  const { cart } = setup();
  fail(request(() => cart.total(100)));
  await handle?.forceFlush();
  await receiver.waitForSpans(102);
  expect(receiver.spans).toHaveLength(102);
  expect(started).toBe(101);
  const root = one("request");
  const total = one("Cart.total");
  expect(root?.attributes[ATTR_SAMPLING_PROBABILITY]).toBe(1);
  expect(total?.parentSpanId).toBe(root?.spanId);
  for (const s of receiver.spans.filter((s) => s.name === "Price.round"))
    expect(s.parentSpanId).toBe(total?.spanId);
  expect(diagnostics.failures).toEqual([]);
});

it("a slow trace exports every call", async () => {
  const { cart } = setup({
    sampling: { keepErrors: false, keepSlowerThanMs: 500 },
  });
  request(() => cart.total(3)).end(Date.now() + 1_000);
  request(() => cart.total(3)).end();
  await handle?.forceFlush();
  await receiver.waitForSpans(5);
  expect(receiver.spans).toHaveLength(5);
  expect(count("Price.round")).toBe(3);
});

it("minDurationMs leaves out short calls of a kept trace too", async () => {
  const { cart } = setup({}, 1_000);
  fail(
    request(() => {
      cart.total(3);
      cart.query();
    }),
  );
  await handle?.forceFlush();
  await receiver.waitForSpans(3);
  expect(receiver.spans.map((s) => s.name).sort()).toEqual([
    "Cart.query",
    "SELECT",
    "request",
  ]);
});

it("held calls count against the 10,000 bound: the oldest trace goes, its calls counted as dropped", async () => {
  const { cart, price } = setup({ maxSpansPerTrace: false });
  let ctx = ROOT_CONTEXT;
  const a = request(() => {
    ctx = price.context() as typeof ctx;
    cart.total(5_999);
  });
  // A held call used later is held once as a span and not counted twice.
  context.with(ctx, () => trace.getActiveSpan()?.spanContext());
  const b = request(() => cart.total(4_999));
  fail(a);
  fail(b);
  await handle?.forceFlush();
  await receiver.waitForSpans(5_001, 10_000);
  expect(receiver.spans).toHaveLength(5_001);
  // 6,001 calls of `a` (one of them a span by then) and its root.
  expect(handle?.counters.tailDroppedSpans).toBe(6_002);
});

it("maxSpansPerTrace keeps the first spans, held or not, and counts the rest on the root", async () => {
  const { cart } = setup({ maxSpansPerTrace: 100 });
  fail(
    request(() => {
      cart.total(150);
      cart.query();
    }),
  );
  await handle?.forceFlush();
  await receiver.waitForSpans(100);
  await sleep(50);
  expect(receiver.spans).toHaveLength(100);
  expect(count("Price.round")).toBe(98);
  // request + 151 + query + SELECT = 154.
  expect(one("request")?.attributes["nestrix.trace.spans_dropped"]).toBe(54);
});

it("a failed request with more calls than the buffer holds is kept, up to the default limit", async () => {
  const { cart } = setup();
  fail(request(() => cart.total(20_000)));
  await handle?.forceFlush();
  await receiver.waitForSpans(10_000, 10_000);
  await sleep(50);
  expect(receiver.spans).toHaveLength(10_000);
  expect(one("request")?.attributes["nestrix.trace.spans_dropped"]).toBe(
    10_002,
  );
}, 20_000);

it("a big request under a lower limit leaves the others alone", async () => {
  const { cart } = setup({ maxSpansPerTrace: 1_000 });
  const small = request(() => cart.total(3));
  request(() => cart.total(20_000)).end();
  fail(small);
  await handle?.forceFlush();
  await receiver.waitForSpans(5);
  expect(receiver.spans).toHaveLength(5);
  expect(handle?.counters.tailDroppedSpans).toBe(0);
});

it("a call used after it was held takes one place in the buffer, not two", async () => {
  const { price } = setup();
  const contexts: Context[] = [];
  const root = request(() => {
    for (let i = 0; i < 3_400; i++) contexts.push(price.context() as Context);
  });
  for (const ctx of contexts)
    getTracer.call(trace, "app").startSpan("late", {}, ctx).end();
  fail(root);
  await handle?.forceFlush();
  await receiver.waitForSpans(6_801, 10_000);
  expect(receiver.spans).toHaveLength(6_801);
  expect(handle?.counters.tailDroppedSpans).toBe(0);
}, 20_000);

it("calls under suppressed tracing get no span and take no place", async () => {
  const { cart } = setup({ maxSpansPerTrace: 100 });
  fail(
    request(() => {
      context.with(context.active().setValue(SUPPRESS_TRACING_KEY, true), () =>
        cart.total(200),
      );
      cart.query();
    }),
  );
  await handle?.forceFlush();
  await receiver.waitForSpans(3);
  await sleep(50);
  expect(receiver.spans.map((s) => s.name).sort()).toEqual([
    "Cart.query",
    "SELECT",
    "request",
  ]);
  expect(
    one("request")?.attributes["nestrix.trace.spans_dropped"],
  ).toBeUndefined();
});

it("at the limit with minDurationMs, long calls do not take their callers' places", async () => {
  const { cart } = setup({ maxSpansPerTrace: 100 }, 1);
  fail(request(() => cart.spin(150)));
  await handle?.forceFlush();
  await receiver.waitForSpans(100);
  await sleep(50);
  expect(receiver.spans).toHaveLength(100);
  expect(one("Cart.spin")?.parentSpanId).toBe(one("request")?.spanId);
  expect(count("Price.busy")).toBe(98);
  for (const s of receiver.spans.filter((s) => s.name === "Price.busy"))
    expect(s.parentSpanId).toBe(one("Cart.spin")?.spanId);
  expect(one("request")?.attributes["nestrix.trace.spans_dropped"]).toBe(52);
});

it("short calls running at once do not push out a long one", async () => {
  const { cart } = setup({ maxSpansPerTrace: 100 }, 100);
  let work: Promise<unknown> | undefined;
  const root = request(() => {
    work = Promise.all([
      ...Array.from({ length: 150 }, () => cart.wait(Promise.resolve())),
      cart.wait(sleep(200)),
    ]);
  });
  await work;
  fail(root);
  await handle?.forceFlush();
  await receiver.waitForSpans(2);
  await sleep(50);
  expect(receiver.spans.map((s) => s.name).sort()).toEqual([
    "Cart.wait",
    "request",
  ]);
  expect(
    one("request")?.attributes["nestrix.trace.spans_dropped"],
  ).toBeUndefined();
});

it("calls left out by minDurationMs do not use up maxSpansPerTrace", async () => {
  const { cart } = setup({ maxSpansPerTrace: 100 }, 1_000);
  fail(
    request(() => {
      cart.total(500);
      cart.query();
    }),
  );
  await handle?.forceFlush();
  await receiver.waitForSpans(3);
  expect(count("SELECT")).toBe(1);
  expect(
    one("request")?.attributes["nestrix.trace.spans_dropped"],
  ).toBeUndefined();
});

it("a held call does not keep the app's context values", async () => {
  const { price } = setup();
  const key = createContextKey("batch");
  let value: WeakRef<object> | undefined;
  const root = request(() => {
    const batch = { rows: [1] };
    value = new WeakRef(batch);
    context.with(context.active().setValue(key, batch), () => price.round(1));
  });
  await collect();
  expect(value?.deref()).toBeUndefined();
  fail(root);
  await handle?.forceFlush();
  await receiver.waitForSpans(2);
  expect(one("Price.round")?.parentSpanId).toBe(one("request")?.spanId);
});

it("work that calls itself before it ends keeps no chain: in a dropped trace, and with minDurationMs", async () => {
  for (const [sampleRate, min] of [
    [0, 0],
    [1, 1_000],
  ] as const) {
    const { price } = setup({ sampleRate }, min);
    let left = 1_000;
    let first: WeakRef<object> | undefined;
    let done = () => {};
    const finished = new Promise<void>((r) => {
      done = r;
    });
    const loop = async (): Promise<void> => {
      first ??= new WeakRef(context.active());
      await null;
      if (--left === 0) done();
      else void price.run(loop);
    };
    const root = request(() => void price.run(loop));
    root.end();
    await finished;
    await collect();
    expect(first?.deref()).toBeUndefined();
    await handle?.shutdown();
    resetMethodsForTests();
  }
});

it("a call still running when a kept request ends is exported; one of a dropped request is not", async () => {
  const { cart } = setup();
  let release = () => {};
  const until = new Promise<void>((r) => {
    release = r;
  });
  const work: Promise<void>[] = [];
  const kept = request(() => void work.push(cart.wait(until)));
  const dropped = request(() => void work.push(cart.wait(until)));
  fail(kept);
  dropped.end();
  release();
  await Promise.all(work);
  await handle?.forceFlush();
  await receiver.waitForSpans(2);
  await sleep(50);
  expect(receiver.spans.map((s) => s.name).sort()).toEqual([
    "Cart.wait",
    "request",
  ]);
  expect(one("Cart.wait")?.parentSpanId).toBe(one("request")?.spanId);
});

it("a held call that later work uses is exported once, as that work's parent", async () => {
  const { price } = setup();
  let ctx = ROOT_CONTEXT;
  const root = request(() => {
    ctx = price.context() as typeof ctx;
  });
  context.with(ctx, () =>
    getTracer.call(trace, "app").startSpan("timer").end(),
  );
  fail(root);
  await handle?.forceFlush();
  await receiver.waitForSpans(3);
  await sleep(50);
  expect(receiver.spans).toHaveLength(3);
  expect(one("timer")?.parentSpanId).toBe(one("Price.context")?.spanId);
});

it("a trace the ratio keeps records its calls at once", async () => {
  const { cart } = setup({ sampleRate: 1 });
  const root = request(() => cart.total(3));
  expect(started).toBe(4);
  root.end();
});

it("a dropped trace starts no span for its database calls; one that failed keeps its trace", async () => {
  const { cart } = setup();
  request(() => cart.load(1)).end();
  expect(started).toBe(0);
  request(() => cart.load(1, new Error("deadlock"))).end();
  await handle?.forceFlush();
  await receiver.waitForSpans(4);
  expect(receiver.spans.map((s) => s.name).sort()).toEqual([
    "Cart.load",
    "Price.round",
    "SELECT carts",
    "request",
  ]);
  expect(diagnostics.failures).toEqual([]);
});

it("a kept trace exports what one the ratio keeps does: spans, parents, kinds, attributes, errors", async () => {
  /** The exported trace without ids and times. */
  const shape = (parent: string | undefined): unknown[] =>
    receiver.spans
      .filter((s) => (s.parentSpanId || undefined) === parent)
      .map((s) => ({
        name: s.name,
        kind: s.kind,
        status: s.status,
        attributes: { ...s.attributes, [ATTR_SAMPLING_PROBABILITY]: 0 },
        events: s.events?.map((e) => e.name),
        children: shape(s.spanId),
      }))
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  const shapes: unknown[][] = [];
  for (const sampleRate of [1, 0]) {
    const { cart } = setup({ sampleRate });
    fail(
      request(() => {
        cart.load(1);
        cart.total(2);
        cart.load(2, new Error("deadlock"));
      }),
    );
    await handle?.forceFlush();
    await receiver.waitForSpans(10);
    shapes.push(shape(undefined));
    await handle?.shutdown();
    receiver.spans.length = 0;
    resetMethodsForTests();
  }
  expect(JSON.stringify(shapes[0])).toContain('"SELECT carts","kind":3');
  expect(shapes[1]).toEqual(shapes[0]);
});

it("database calls count against maxSpansPerTrace as spans do", async () => {
  const { cart } = setup({ maxSpansPerTrace: 100 });
  fail(
    request(() => {
      for (let i = 0; i < 60; i++) cart.load(i);
    }),
  );
  await handle?.forceFlush();
  await receiver.waitForSpans(100);
  expect(receiver.spans).toHaveLength(100);
  expect(one("request")?.attributes["nestrix.trace.spans_dropped"]).toBe(81);
});

it("a broken tracer does not reach a held database call (rule 1)", async () => {
  const { cart } = setup();
  const root = request(() => cart.load(1));
  trace.getTracer = () => {
    throw new Error("tracer");
  };
  expect(() => fail(root)).not.toThrow();
  expect(started).toBe(0);
});
