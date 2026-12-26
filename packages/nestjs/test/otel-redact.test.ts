// Global state: no host SDK; a Nest app with Nestrix's pipeline, a scrub step and a user
// redact hook whose behaviour depends on the span name.
import "reflect-metadata";
import {
  Controller,
  Get,
  Injectable,
  Module,
  type OnApplicationShutdown,
  Query,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { trace } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RedactableSpan } from "../src/options.js";
import { createRedactingExporter } from "../src/otel/redacting-exporter.js";
import { setupTelemetry } from "../src/otel/setup.js";
import type { TelemetryHandle } from "../src/otel/types.js";
import {
  buildRedactedQueryKeys,
  isScrubbedName,
  scrubSpanAttributes,
} from "../src/privacy.js";
import {
  config,
  otlp,
  type Receiver,
  recordingDiagnostics,
  startReceiver,
} from "./otel-helpers.js";

let receiver: Receiver;
const diagnostics = recordingDiagnostics();
const hookSaw: Record<string, unknown> = {};

function scrub(span: RedactableSpan): void {
  if (span.name === "scrub-throw") throw new Error("scrub fault");
  if ("http.request.header.authorization" in span.attributes) {
    span.attributes["http.request.header.authorization"] = "REDACTED";
  }
  span.attributes["test.scrubbed"] = true;
}

function redact(span: RedactableSpan): boolean | undefined {
  hookSaw[span.name] = span.attributes["test.scrubbed"];
  switch (span.name) {
    case "redact-throw":
      throw new Error("user hook fault");
    case "redact-drop":
      return false;
    case "redact-edit": {
      delete span.attributes.secret;
      span.attributes.replaced = "yes";
      span.attributes.nested = { not: "allowed" };
      const event = span.events[0];
      if (event) event.attributes["exception.message"] = "[hidden]";
      span.status.message = "[hidden]";
      return true;
    }
    case "redact-null-attributes":
      (span as { attributes: unknown }).attributes = null;
      return undefined;
    default:
      return undefined;
  }
}

@Injectable()
class TelemetryCore implements OnApplicationShutdown {
  readonly handle: TelemetryHandle;
  constructor() {
    this.handle = setupTelemetry(
      config({
        export: {
          otlp: otlp(receiver.url),
          queue: {
            maxQueueSize: 100,
            maxExportBatchSize: 100,
            scheduledDelayMillis: 10,
          },
        },
        scrub,
        redact,
      }),
      diagnostics,
    );
  }
  onApplicationShutdown(): Promise<void> {
    return this.handle.shutdown();
  }
}

@Controller()
class SpanController {
  @Get("span")
  span(@Query("name") name: string): string {
    const span = trace.getTracer("app").startSpan(name, {
      attributes: {
        secret: "s3cr3t",
        keep: "k",
        "http.request.header.authorization": "Bearer abc",
      },
    });
    span.recordException(new Error("password=hunter2"));
    span.setStatus({ code: 2, message: "password=hunter2" });
    span.end();
    return "ok";
  }
}

@Module({ controllers: [SpanController], providers: [TelemetryCore] })
class TestModule {}

beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(async () => {
  await receiver.close();
});

describe("redaction in the owned pipeline", () => {
  it("applies scrub then redact, drops on false or throw, and the app keeps serving", async () => {
    const app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    const { port } = app.getHttpServer().address() as { port: number };
    const names = [
      "plain",
      "redact-throw",
      "redact-drop",
      "redact-edit",
      "scrub-throw",
      "redact-null-attributes",
      "after-faults",
    ];
    for (const name of names) {
      const res = await fetch(`http://127.0.0.1:${port}/span?name=${name}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
    }
    const core = app.get(TelemetryCore);
    await app.close();

    const byName = new Map(receiver.spans.map((s) => [s.name, s]));
    expect([...byName.keys()].sort()).toEqual([
      "after-faults",
      "plain",
      "redact-edit",
    ]);

    const plain = byName.get("plain");
    expect(plain?.attributes).toMatchObject({
      secret: "s3cr3t",
      keep: "k",
      "http.request.header.authorization": "REDACTED",
      "test.scrubbed": true,
    });
    expect(plain?.events[0]?.attributes["exception.message"]).toBe(
      "password=hunter2",
    );

    const edited = byName.get("redact-edit");
    expect(edited?.attributes).not.toHaveProperty("secret");
    expect(edited?.attributes).not.toHaveProperty("nested");
    expect(edited?.attributes).toMatchObject({ keep: "k", replaced: "yes" });
    expect(edited?.events[0]?.name).toBe("exception");
    expect(edited?.events[0]?.attributes["exception.message"]).toBe("[hidden]");
    expect(edited?.events[0]?.attributes["exception.type"]).toBe("Error");
    expect(edited?.status).toEqual({ code: 2, message: "[hidden]" });
    expect(plain?.status).toEqual({ code: 2, message: "password=hunter2" });

    // The hook ran after scrub (it saw scrub's attribute) and not for scrub-throw.
    expect(hookSaw.plain).toBe(true);
    expect(hookSaw).not.toHaveProperty("scrub-throw");

    expect(core.handle.counters.redactDroppedSpans).toBe(1);
    expect(core.handle.counters.redactFailedSpans).toBe(3);
    await expect.poll(() => core.handle.counters.exportedSpans).toBe(3);
    expect(diagnostics.failures.map((f) => f.where)).toEqual([
      "otel.redact",
      "otel.redact",
      "otel.redact",
    ]);
    expect(diagnostics.logs.has("otel.redact.invalid-value")).toBe(true);
  });
});

it("without a hook, copies only the spans Nestrix's own rules can change (D-132)", () => {
  const exported: ReadableSpan[] = [];
  const counters = {
    exportedSpans: 0,
    exportFailedSpans: 0,
    redactDroppedSpans: 0,
    redactFailedSpans: 0,
  };
  const span = (attributes: object, events: object[] = []) =>
    ({
      name: "s",
      kind: 0,
      status: { code: 0 },
      attributes,
      events,
      links: [],
      spanContext: () => ({}),
    }) as unknown as ReadableSpan;
  const plain = span({ "code.function.name": "A.b", n: 1 });
  const inner: SpanExporter = {
    export: (spans, done) => {
      exported.push(...spans);
      done({ code: 0 });
    },
    shutdown: async () => {},
  };
  createRedactingExporter(inner, {
    scrub: (s) => scrubSpanAttributes(s, buildRedactedQueryKeys([])),
    scrubs: isScrubbedName,
    redact: undefined,
    counters,
    diagnostics: recordingDiagnostics(),
  }).export(
    [
      plain,
      span({ "url.full": "https://me:pw@x.test/?token=abc" }),
      span({ "http.request.header.authorization": ["Bearer abc"] }),
      span({}, [{ name: "e", attributes: { "url.query": "token=abc" } }]),
      span({
        get broken() {
          throw new Error("unreadable");
        },
      }),
    ],
    () => {},
  );
  expect(exported[0]).toBe(plain);
  expect(exported).toHaveLength(4);
  expect(JSON.stringify(exported)).not.toMatch(/abc|pw/);
  expect(counters.redactFailedSpans).toBe(1);
});

it("with a hook, copies only the spans the hook changed (D-132)", () => {
  const exported: ReadableSpan[] = [];
  const edits: Record<string, (s: RedactableSpan) => void> = {
    nothing: () => {},
    value: (s) => {
      s.attributes.secret = "x";
    },
    removed: (s) => {
      delete s.attributes.secret;
    },
    renamed: (s) => {
      delete s.attributes.secret;
      s.attributes.other = "x";
    },
    list: (s) => {
      (s.attributes.list as string[])[0] = "x";
    },
    status: (s) => {
      s.status.message = "x";
    },
  };
  const spans = Object.keys(edits).map(
    (name) =>
      ({
        name,
        kind: 0,
        status: { code: 2, message: "abc" },
        attributes:
          name === "list"
            ? { list: ["abc"] }
            : { secret: name === "status" ? "s" : "abc" },
        events: [],
        links: [],
        spanContext: () => ({}),
      }) as unknown as ReadableSpan,
  );
  createRedactingExporter(
    {
      export: (batch, done) => {
        exported.push(...batch);
        done({ code: 0 });
      },
      shutdown: async () => {},
    },
    {
      scrub: undefined,
      scrubs: undefined,
      redact: (s) => edits[s.name]?.(s),
      counters: {
        exportedSpans: 0,
        exportFailedSpans: 0,
        redactDroppedSpans: 0,
        redactFailedSpans: 0,
      },
      diagnostics: recordingDiagnostics(),
    },
  ).export(spans, () => {});
  expect(exported.map((s, i) => s === spans[i])).toEqual([
    true,
    false,
    false,
    false,
    false,
    false,
  ]);
  const seen = exported.map((s) => [s.attributes, s.status.message]);
  expect(seen).toEqual([
    [{ secret: "abc" }, "abc"],
    [{ secret: "x" }, "abc"],
    [{}, "abc"],
    [{ other: "x" }, "abc"],
    [{ list: ["x"] }, "abc"],
    [{ secret: "s" }, "x"],
  ]);
});
