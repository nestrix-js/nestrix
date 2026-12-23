// Global state: no host SDK; Nestrix owns the provider. Method calls held without a span while the
// tail decision is open (issue #98, D-120): a dropped trace starts none, a kept one exports them all.
import { setTimeout as sleep } from "node:timers/promises";
import {
  context,
  ROOT_CONTEXT,
  type Span,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { NestrixInstrument } from "../src/methods/instrument.js";
import {
  configureMethods,
  resetMethodsForTests,
} from "../src/methods/registry.js";
import { setupTelemetry } from "../src/otel/setup.js";
import type { TelemetryHandle } from "../src/otel/types.js";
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
}
class Cart {
  constructor(private readonly price: Price) {}
  total(calls: number): void {
    for (let i = 0; i < calls; i++) this.price.round(i);
  }
  query(): void {
    trace.getTracer("db").startSpan("SELECT").end();
  }
  wait(until: Promise<void>): Promise<void> {
    return until.then(() => undefined);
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

it("over maxSpansPerTrace, held calls are dropped before other spans and counted on the root", async () => {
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
  expect(count("SELECT")).toBe(1);
  // request + 151 + query + SELECT = 154.
  expect(one("request")?.attributes["nestrix.trace.spans_dropped"]).toBe(54);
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
  expect(started).toBe(1);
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
