// D-133: an `@OnOutboxMessage()` handler of the real @nestjs/outbox (its in-memory store and relay)
// starts a trace of its own per delivery, and never records the payload.
import "reflect-metadata";
import { Inject, Injectable, Module, type Type } from "@nestjs/common";
import { OnOutboxMessage, Outbox, OutboxModule } from "@nestjs/outbox";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getFailureCounts,
  resetDiagnosticsForTests,
} from "../../src/diagnostics.js";
import { NestrixInstrument } from "../../src/methods/instrument.js";
import { outboxDelivery } from "../../src/methods/outbox.js";
import { NestrixModule } from "../../src/nestrix.module.js";
import {
  BASE_OPTIONS,
  contextInstrumented,
  methodSpans,
  resetSpans,
  setupTracing,
  waitFor,
} from "./helpers.js";

setupTracing();

@Injectable()
class MailService {
  async send(): Promise<void> {}
}

@Injectable()
class OrderMails {
  failures = 0;
  readonly received: unknown[] = [];
  constructor(@Inject(MailService) private readonly mail: MailService) {}

  @OnOutboxMessage("order.placed", { consumer: "order-mails" })
  async onPlaced(payload: unknown, _context?: unknown): Promise<void> {
    this.received.push(payload);
    await this.mail.send();
    if (this.failures-- > 0) throw new Error("mail server is down");
  }
}

@Module({
  imports: [
    OutboxModule.forRoot({
      relay: { pollInterval: 20 },
      retry: { attempts: 3, backoff: { delay: 1, jitter: "none" } },
    }),
    NestrixModule.forRoot(BASE_OPTIONS),
  ],
  providers: [MailService, OrderMails],
})
class OutboxApp {}

@Module({
  imports: [
    OutboxModule.forRoot({ relay: { pollInterval: 20 } }),
    NestrixModule.forRoot({ ...BASE_OPTIONS, methods: "entry" }),
  ],
  providers: [MailService, OrderMails],
})
class EntryApp {}

type App = Awaited<ReturnType<typeof contextInstrumented>>;
let app: App;
const boot = async (module: Type = OutboxApp): Promise<App> => {
  app = await contextInstrumented(module, NestrixInstrument);
  return app;
};
const deliveries = () =>
  methodSpans().filter((s) => s.attributes["nestrix.entry"] === "message");

beforeEach(() => {
  resetSpans();
  resetDiagnosticsForTests();
});
afterEach(() => app?.close());

describe("@nestjs/outbox handlers", () => {
  it("methods: 'entry': a delivery is traced, a call by the application is not (D-139)", async () => {
    await boot(EntryApp);
    const tracer = trace.getTracer("test");
    await tracer.startActiveSpan("request", async (span) => {
      await app.get(OrderMails).onPlaced({});
      span.end();
    });
    await app.get(Outbox).add({}, { topic: "order.placed", payload: {} });
    await waitFor(() => deliveries().length === 1);
    expect(methodSpans().map((s) => s.name)).toEqual([
      "outbox order.placed (order-mails)",
    ]);
  });

  it("each delivery is a trace of its own, with the calls it makes under it", async () => {
    // Started and published inside spans: neither is the delivery's parent or link.
    const tracer = trace.getTracer("test");
    const request = await tracer.startActiveSpan("bootstrap", async (span) => {
      await boot();
      await app
        .get(Outbox)
        .add({}, { topic: "order.placed", payload: { card: "4111-secret" } });
      span.end();
      return span.spanContext().traceId;
    });
    await waitFor(() => deliveries().length === 1);

    const [span] = deliveries();
    expect(span?.name).toBe("outbox order.placed (order-mails)");
    expect(span?.kind).toBe(SpanKind.CONSUMER);
    expect(span?.parentSpanContext).toBeUndefined();
    expect(span?.links).toEqual([]);
    expect(span?.spanContext().traceId).not.toBe(request);
    expect(span?.attributes).toEqual({
      "code.function.name": "OrderMails.onPlaced",
      "nestrix.class": "OrderMails",
      "nestrix.method": "onPlaced",
      "nestrix.component": "provider",
      "nestrix.entry": "message",
      "messaging.system": "nestjs_outbox",
      "messaging.destination.name": "order.placed",
      "messaging.operation.type": "process",
      "messaging.consumer.group.name": "order-mails",
      "messaging.message.id": expect.any(String),
      "nestrix.messaging.attempt": 1,
    });
    const child = methodSpans().find((s) => s.name === "MailService.send");
    expect(child?.parentSpanContext?.spanId).toBe(span?.spanContext().spanId);
    expect(app.get(OrderMails).received).toEqual([{ card: "4111-secret" }]);
    expect(
      JSON.stringify(
        methodSpans().map((s) => [s.name, s.attributes, s.events]),
      ),
    ).not.toContain("4111");
  });

  it("a handler that throws is a failed trace with its attempt; the outbox still retries", async () => {
    await boot();
    app.get(OrderMails).failures = 1;
    await app.get(Outbox).add({}, { topic: "order.placed", payload: 1 });
    await waitFor(() => deliveries().length === 2);

    const [first, second] = deliveries();
    expect(first?.attributes["nestrix.messaging.attempt"]).toBe(1);
    expect(first?.status.code).toBe(SpanStatusCode.ERROR);
    expect(first?.events[0]?.attributes?.["exception.message"]).toBe(
      "mail server is down",
    );
    expect(second?.attributes["nestrix.messaging.attempt"]).toBe(2);
    expect(second?.status.code).toBe(SpanStatusCode.UNSET);
    expect(second?.spanContext().traceId).not.toBe(
      first?.spanContext().traceId,
    );
  });

  it("called by the application itself, the handler is an ordinary method", async () => {
    await boot();
    const mails = app.get(OrderMails);
    await mails.onPlaced(1);
    expect(methodSpans()).toEqual([]);

    await trace.getTracer("test").startActiveSpan("request", async (span) => {
      await mails.onPlaced(1);
      span.end();
      const call = methodSpans().find((s) => s.name === "OrderMails.onPlaced");
      expect(call?.parentSpanContext?.spanId).toBe(span.spanContext().spanId);
      expect(call?.attributes["nestrix.entry"]).toBeUndefined();
    });
  });

  it("a context that cannot be read leaves the handler's call unchanged", async () => {
    await boot();
    const hostile = {
      get message(): never {
        throw new Error("hostile");
      },
    };
    await app.get(OrderMails).onPlaced("ok", hostile);
    expect(app.get(OrderMails).received).toEqual(["ok"]);
    expect(getFailureCounts().get("methods.start-span")).toBe(1);
  });
});

describe("outboxDelivery", () => {
  it("cuts long names and ignores what is not the outbox's context", () => {
    const long = "x".repeat(5000);
    const context = { message: { topic: long, id: long }, consumer: long };
    for (const v of Object.values(outboxDelivery(context)?.attributes ?? {})) {
      expect(String(v).length).toBeLessThanOrEqual(256);
    }
    for (const c of [
      undefined,
      null,
      1,
      {},
      { message: null },
      { message: { topic: "t" } },
    ]) {
      expect(outboxDelivery(c)).toBeUndefined();
    }
  });
});
