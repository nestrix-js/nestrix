// Global state: no host SDK; Nestrix owns the provider. Work that a timer starts long after its
// trace was over is a trace of its own (issue #155, D-146). `pg` is loaded with createRequire, as the
// integration does, and answers without a server.
import { tracingChannel } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import {
  type Span as ApiSpan,
  context,
  ROOT_CONTEXT,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { installErrorTracking } from "../src/errors/exception.js";
import { recordError } from "../src/errors/record-error.js";
import { IOREDIS_CHANNELS } from "../src/integrations/channels.js";
import { installIntegrations } from "../src/integrations/index.js";
import { NestrixInstrument } from "../src/methods/instrument.js";
import {
  configureMethods,
  resetMethodsForTests,
} from "../src/methods/registry.js";
import { setupTelemetry } from "../src/otel/setup.js";
import type { TelemetryHandle } from "../src/otel/types.js";
import {
  config,
  otlp,
  type Receiver,
  recordingDiagnostics,
  startReceiver,
} from "./otel-helpers.js";
import { resolved } from "./outbound-helpers.js";

const pg = createRequire(import.meta.url)("pg");
pg.Client.prototype.connect = (done: (error: null) => void) =>
  setImmediate(done, null);
pg.Client.prototype.query = (...args: unknown[]) => {
  const result = { rows: [], rowCount: 0 };
  const done = args.at(-1);
  if (typeof done === "function") setImmediate(() => done(null, result));
  else return Promise.resolve(result);
};
pg.Client.prototype.ref = () => {};
pg.Client.prototype.unref = () => {};

const HOUR = 3_600_000;
const GRACE = 10_000;

const tracer = () => trace.getTracer("late");
const idsOf = (span: ApiSpan) => span.spanContext();
const linksOf = (span: ApiSpan) =>
  (span as unknown as ReadableSpan).links.map((l) => l.context);
const parentOf = (span: ApiSpan) =>
  (span as unknown as ReadableSpan).parentSpanContext;

class Lock {
  renew(fail = false): void {
    tracer().startSpan("SELECT").end();
    if (fail) throw new Error("lost");
  }
  check(): void {
    this.report();
  }
  report(): void {
    recordError(new Error("degraded"));
  }
  async hold(until: Promise<void>, then: () => void): Promise<void> {
    then();
    await until;
    then();
  }
  query(pool: { query(text: string): Promise<unknown> }): Promise<unknown> {
    return pool.query("SELECT 1");
  }
}

let receiver: Receiver;
let handle: TelemetryHandle | undefined;
let diagnostics: ReturnType<typeof recordingDiagnostics>;
beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(async () => {
  await receiver.close();
});
// The clock only: a real timer keeps the context it was started in, a fake one does not.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(async () => {
  vi.useRealTimers();
  await handle?.shutdown();
  handle = undefined;
  receiver.spans.length = 0;
  resetMethodsForTests();
  expect(diagnostics.failures).toEqual([]);
});
const pass = (ms: number) => void vi.setSystemTime(Date.now() + ms);

function setup(
  overrides: Parameters<typeof config>[0] = {},
  minDurationMs = 0,
): Lock {
  diagnostics = recordingDiagnostics();
  handle = setupTelemetry(
    config({
      export: {
        otlp: otlp(receiver.url),
        queue: {
          maxQueueSize: 2048,
          maxExportBatchSize: 512,
          scheduledDelayMillis: 10,
        },
      },
      ...overrides,
    }),
    diagnostics,
  );
  configureMethods(
    {
      enabled: true,
      entriesOnly: false,
      include: [Lock],
      exclude: [],
      enhancers: [],
      minDurationMs,
    },
    [],
  );
  return NestrixInstrument.instanceDecorator(new Lock()) as Lock;
}

/** Everything exported so far. */
async function exported() {
  vi.useRealTimers();
  await handle?.forceFlush();
  return receiver.spans;
}

/** Starts an interval in the active context; the function returned waits for its next run. */
function every<T>(run: () => T): () => Promise<T> {
  let ran: ((result: T) => void) | undefined;
  const timer = setInterval(() => {
    const waiting = ran;
    if (waiting === undefined) return;
    ran = undefined;
    waiting(run());
  }, 1);
  onTestFinished(() => clearInterval(timer));
  return () =>
    new Promise((resolve) => {
      ran = resolve;
    });
}

/** A run of a timer: a span with a query in it. */
const renew = () =>
  tracer().startActiveSpan("renew", (span) => {
    const query = tracer().startSpan("SELECT");
    query.end();
    span.end();
    return { span, query };
  });

describe.each([10_000, false] as const)("maxSpansPerTrace: %s", (limit) => {
  it("a timer's runs leave the trace some seconds after its root ended, each for its own", async () => {
    setup({ maxSpansPerTrace: limit });
    const { job, next } = tracer().startActiveSpan("job", (span) => {
      const started = every(renew);
      span.end();
      return { job: idsOf(span), next: started };
    });
    pass(GRACE - 1_000);
    const soon = await next();
    expect(idsOf(soon.span).traceId).toBe(job.traceId);
    expect(parentOf(soon.span)).toBe(job);

    const seen = new Set([job.traceId]);
    for (const wait of [2_000, 10, HOUR]) {
      pass(wait);
      const { span, query } = await next();
      seen.add(idsOf(span).traceId);
      expect(parentOf(span)).toBeUndefined();
      expect(linksOf(span)).toEqual([job]);
      expect(parentOf(query)).toBe(idsOf(span));
      expect(linksOf(query)).toEqual([]);
    }
    expect(seen.size).toBe(4);
  });

  it("a trace whose root runs keeps a timer of a nested span that ended", async () => {
    setup({ maxSpansPerTrace: limit });
    const job = tracer().startSpan("job");
    const next = context.with(trace.setSpan(ROOT_CONTEXT, job), () =>
      tracer().startActiveSpan("lock", (lock) => {
        const started = every(() => ({ lock, ...renew() }));
        lock.end();
        return started;
      }),
    );
    pass(HOUR);
    const during = await next();
    expect(parentOf(during.span)).toBe(idsOf(during.lock));
    expect(idsOf(during.query).traceId).toBe(idsOf(job).traceId);

    job.end(Date.now());
    pass(GRACE + 1);
    const after = await next();
    expect(parentOf(after.span)).toBeUndefined();
    expect(linksOf(after.span)).toEqual([idsOf(after.lock)]);
  });
});

it("keeps the links given, and leaves a span that starts in the past where it was", () => {
  setup();
  const root = tracer().startSpan("job");
  const ctx = trace.setSpan(ROOT_CONTEXT, root);
  const other = idsOf(tracer().startSpan("other", {}, ROOT_CONTEXT));
  const started = Date.now();
  root.end();
  pass(HOUR);
  const late = tracer().startSpan("late", { links: [{ context: other }] }, ctx);
  expect(linksOf(late)).toEqual([other, idsOf(root)]);
  const told = tracer().startSpan("told late", { startTime: started }, ctx);
  expect(parentOf(told)).toBe(idsOf(root));
});

describe.each([0, 1])("minDurationMs: %i", (minDurationMs) => {
  it("a method nobody awaits keeps what it does in the trace while it runs, and a timer it left does not", async () => {
    const lock = setup({}, minDurationMs);
    let release = () => {};
    const until = new Promise<void>((resolve) => {
      release = resolve;
    });
    let next: (() => Promise<void>) | undefined;
    const root = tracer().startSpan("request");
    const held = context.with(trace.setSpan(ROOT_CONTEXT, root), () => {
      const running = lock.hold(until, () => {
        if (next === undefined) next = every(() => lock.renew());
        else lock.renew();
      });
      root.end();
      return running;
    });
    pass(HOUR);
    await next?.();
    release();
    await held;
    await next?.();
    const spans = await exported();
    const hold = spans.find((s) => s.name === "Lock.hold");
    const renewed = spans.filter((s) => s.name === "Lock.renew");
    expect(hold?.traceId).toBe(idsOf(root).traceId);
    // The timer's run while the method ran, the method's own call, and the timer's run after it.
    expect(renewed.map((s) => s.parentSpanId)).toEqual([
      hold?.spanId,
      hold?.spanId,
      undefined,
    ]);
    expect(renewed[2]?.links.map((l) => l.traceId)).toEqual([hold?.traceId]);
    const queries = spans.filter((s) => s.name === "SELECT");
    expect(queries.map((s) => s.parentSpanId)).toEqual(
      renewed.map((s) => s.spanId),
    );
  });
});

it.each([false, true])(
  "a query or a command right in a late timer is outside any trace (rootSpans: %s)",
  async (rootSpans) => {
    const lock = setup();
    onTestFinished(
      installIntegrations(
        resolved({
          integrations: { pg: { rootSpans }, ioredis: { rootSpans } },
        }),
        diagnostics,
      ),
    );
    const pool = new pg.Pool({ host: "db", database: "d", user: "u", max: 1 });
    const { job, next } = tracer().startActiveSpan("job", (span) => {
      const started = every(async () => {
        await pool.query("SELECT 1");
        await tracingChannel(IOREDIS_CHANNELS.command).tracePromise(
          async () => {},
          { command: "get", args: ["k"] },
        );
        await lock.query(pool);
      });
      span.end();
      return { job: idsOf(span), next: started };
    });
    await next();
    pass(GRACE + 1);
    await next();
    const spans = await exported();
    const children = (id: string | undefined) =>
      spans.filter((s) => s.parentSpanId === id).map((s) => s.name);
    expect(children(job.spanId)).toEqual(["SELECT", "GET", "Lock.query"]);
    const late = spans.filter((s) => s.links[0]?.traceId === job.traceId);
    expect(late.map((s) => s.name)).toEqual(
      rootSpans ? ["SELECT", "GET", "Lock.query"] : ["Lock.query"],
    );
    expect(children(late.at(-1)?.spanId)).toEqual(["SELECT"]);
    expect(spans).toHaveLength(1 + 4 + late.length + 1);
  },
);

it("tail sampling decides anew for each late run, whatever became of the trace", async () => {
  const lock = setup({ sampleRate: 0 });
  const start = (name: string, failed: boolean) =>
    tracer().startActiveSpan(name, (span) => {
      const next = every(() => {
        for (const fail of [false, true]) {
          try {
            lock.renew(fail);
          } catch {}
        }
      });
      if (failed) span.setStatus({ code: 2 });
      span.end();
      return { traceId: idsOf(span).traceId, next };
    });
  const dropped = start("dropped", false);
  const kept = start("kept", true);
  await dropped.next();
  await kept.next();
  pass(HOUR);
  await dropped.next();
  await kept.next();

  const spans = await exported();
  const of = (traceId: string) => spans.filter((s) => s.traceId === traceId);
  expect(of(dropped.traceId)).toEqual([]);
  // The root, and both runs soon after it.
  expect(of(kept.traceId)).toHaveLength(1 + 2 * 2);
  for (const { traceId } of [dropped, kept]) {
    // The run that failed, not the other.
    const late = spans.filter((s) => s.links[0]?.traceId === traceId);
    expect(late.map((s) => s.name)).toEqual(["Lock.renew"]);
    expect(of(late[0]?.traceId as string).map((s) => s.name)).toEqual([
      "SELECT",
      "Lock.renew",
    ]);
    expect(late[0]?.attributes["nestrix.sampling.probability"]).toBe(1);
  }
});

it("head sampling decides anew for late work of a trace it left out", () => {
  setup({
    sampleRate: 0.5,
    sampling: { keepErrors: false, keepSlowerThanMs: false },
  });
  let root: ApiSpan;
  do root = tracer().startSpan("job");
  while (root.isRecording());
  const ctx = trace.setSpan(ROOT_CONTEXT, root);
  const recorded = () =>
    Array.from({ length: 64 }, () =>
      tracer().startSpan("renew", {}, ctx).isRecording(),
    );
  pass(HOUR);
  expect(new Set(recorded())).toEqual(new Set([false]));
  root.end();
  root.end(Date.now() + 2 * HOUR); // the first end counts
  expect(new Set(recorded())).toEqual(new Set([false]));
  pass(HOUR);
  expect(new Set(recorded())).toEqual(new Set([true, false]));
});

it("late work of a span left out by maxSpansPerTrace is recorded", () => {
  setup({ maxSpansPerTrace: 100 });
  const root = tracer().startSpan("job");
  const ctx = trace.setSpan(ROOT_CONTEXT, root);
  for (let i = 1; i < 100; i++) tracer().startSpan("row", {}, ctx).end();
  const left = tracer().startSpan("left out", {}, ctx);
  expect(left.isRecording()).toBe(false);
  const under = trace.setSpan(ROOT_CONTEXT, left);
  pass(HOUR);
  expect(tracer().startSpan("renew", {}, under).isRecording()).toBe(false);
  root.end(Date.now());
  pass(HOUR);
  expect(tracer().startSpan("renew", {}, under).isRecording()).toBe(false);
  left.end();
  const late = tracer().startSpan("renew", {}, under);
  expect(late.isRecording()).toBe(true);
  expect(linksOf(late)).toEqual([idsOf(left)]);
});

it.each([TraceFlags.SAMPLED, TraceFlags.NONE])(
  "under a remote parent (flags %i) the first span here is the local root",
  async (traceFlags) => {
    setup();
    const remote = {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      traceFlags,
      isRemote: true,
    };
    const ctx = trace.setSpanContext(ROOT_CONTEXT, remote);
    const request = tracer().startSpan("request", {}, ctx);
    const next = context.with(trace.setSpan(ctx, request), () => every(renew));
    pass(HOUR);
    const during = await next();
    expect(idsOf(during.span).traceId).toBe(remote.traceId);
    expect(during.span.isRecording()).toBe(false);

    request.end(Date.now());
    pass(GRACE + 1);
    const { span } = await next();
    expect(idsOf(span).traceId).not.toBe(remote.traceId);
    expect(idsOf(span).traceFlags).toBe(TraceFlags.SAMPLED);
    expect(linksOf(span)).toEqual([idsOf(request)]);
    // A job that waited for long: its parent is in another process, or was in this one.
    const job = tracer().startSpan("job", {}, ctx);
    expect(idsOf(job)).toMatchObject({ traceId: remote.traceId, traceFlags });
  },
);

it("recordError in late work writes on that work's own root, also after a dropped trace", async () => {
  onTestFinished(installErrorTracking(() => undefined));
  const lock = setup({ sampleRate: 0 });
  const next = tracer().startActiveSpan("job", (span) => {
    const started = every(() => {
      lock.check();
      recordError(new Error("outside any method"));
    });
    span.end();
    return started;
  });
  await next();
  pass(HOUR);
  await next();
  const spans = await exported();
  expect(
    spans.map((s) => [s.name, s.events.length, s.parentSpanId === undefined]),
  ).toEqual(
    expect.arrayContaining([
      ["Lock.check", 1, true],
      ["Lock.report", 0, false],
      ["recordError", 1, true],
    ]),
  );
  expect(spans).toHaveLength(3);
});
