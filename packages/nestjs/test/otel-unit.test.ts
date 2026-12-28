// Pure pieces of src/otel and fault injection into every guarded method. Registers no
// OpenTelemetry global (the setup fault is injected before registration; asserted).
import { trace } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import type { RedactableSpan, RedactHook } from "../src/options.js";
import { describeForeignRouteHook } from "../src/otel/detect.js";
import { createExportGate, settle } from "../src/otel/export-gate.js";
import {
  batchExportTimeout,
  createDropCountingMeterProvider,
  guardProcessor,
} from "../src/otel/pipeline.js";
import {
  buildResource,
  parseResourceAttributesEnv,
} from "../src/otel/resource.js";
import { setupTelemetry } from "../src/otel/setup.js";
import type { TelemetryConfig } from "../src/otel/types.js";
import { encodeAll, recordingDiagnostics } from "./otel-helpers.js";
import { fakeSpan as makeSpan } from "./store-helpers.js";

const fakeSpan = makeSpan({ trace: 1, name: "n", attributes: { a: "1" } });

describe("parseResourceAttributesEnv", () => {
  it("parses and percent-decodes", () => {
    expect(parseResourceAttributesEnv("a=1, b = x%2Cy ,c=%3D")).toEqual({
      a: "1",
      b: "x,y",
      c: "=",
    });
    expect(parseResourceAttributesEnv(undefined)).toEqual({});
    expect(parseResourceAttributesEnv("")).toEqual({});
    expect(parseResourceAttributesEnv("a=1,,")).toEqual({ a: "1" });
  });
  it("discards the whole value on any error", () => {
    expect(parseResourceAttributesEnv("a=1,b")).toBeUndefined();
    expect(parseResourceAttributesEnv("a=1,b=c=d")).toBeUndefined();
    expect(parseResourceAttributesEnv("a=%E0%A4%A")).toBeUndefined();
    expect(parseResourceAttributesEnv("=v")).toBeUndefined();
    expect(parseResourceAttributesEnv(`k=${"x".repeat(256)}`)).toBeUndefined();
  });
  it("buildResource reports a malformed value and keeps the rest", () => {
    let invalid = 0;
    const resource = buildResource(
      {
        serviceName: undefined,
        resourceAttributes: { x: 1 },
        otelResourceAttributes: "bad",
      },
      () => invalid++,
    );
    expect(invalid).toBe(1);
    expect(resource.attributes.x).toBe(1);
    expect(String(resource.attributes["service.name"])).toMatch(
      /^unknown_service/,
    );
  });
});

describe("service.instance.id", () => {
  const base = {
    serviceName: "svc",
    serviceVersion: undefined,
    resourceAttributes: {},
    otelResourceAttributes: undefined,
  };
  it("is a random UUID per resource", () => {
    const a = buildResource(base).attributes["service.instance.id"];
    const b = buildResource(base).attributes["service.instance.id"];
    expect(String(a)).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });
  it("yields to resourceAttributes and OTEL_RESOURCE_ATTRIBUTES", () => {
    expect(
      buildResource({
        ...base,
        resourceAttributes: { "service.instance.id": "mine" },
      }).attributes["service.instance.id"],
    ).toBe("mine");
    expect(
      buildResource({
        ...base,
        otelResourceAttributes: "service.instance.id=pod-7",
      }).attributes["service.instance.id"],
    ).toBe("pod-7");
  });
});

describe("describeForeignRouteHook", () => {
  const ours = () => {};
  it("finds nothing on non-adapters and empty slots", () => {
    expect(describeForeignRouteHook(undefined)).toBeUndefined();
    expect(describeForeignRouteHook(null)).toBeUndefined();
    expect(describeForeignRouteHook({})).toBeUndefined();
    expect(
      describeForeignRouteHook({ getOnRouteTriggered: () => undefined }),
    ).toBeUndefined();
    expect(
      describeForeignRouteHook({ getOnRouteTriggered: () => ours }, ours),
    ).toBeUndefined();
  });
  it("reports another tool's hook, before and after Nestrix installs", () => {
    function apmRouteHook() {}
    const adapter = { getOnRouteTriggered: () => apmRouteHook };
    expect(describeForeignRouteHook(adapter)).toMatch(
      /already set .*"apmRouteHook"/,
    );
    expect(describeForeignRouteHook(adapter, ours)).toMatch(
      /replaced Nestrix's/,
    );
  });
  it("never throws", () => {
    expect(
      describeForeignRouteHook({
        getOnRouteTriggered() {
          throw new Error("x");
        },
      }),
    ).toBeUndefined();
  });
});

describe("guardProcessor (fault injection)", () => {
  it("swallows throws and rejections from every method and counts them", async () => {
    const d = recordingDiagnostics();
    const inner: SpanProcessor = {
      onStart() {
        throw new Error("onStart");
      },
      onEnd() {
        throw new Error("onEnd");
      },
      forceFlush: () => Promise.reject(new Error("flush")),
      shutdown() {
        throw new Error("shutdown sync");
      },
    };
    const guarded = guardProcessor(inner, d);
    expect(() => guarded.onStart({} as never, {} as never)).not.toThrow();
    expect(() => guarded.onEnd(fakeSpan)).not.toThrow();
    await expect(guarded.forceFlush()).resolves.toBeUndefined();
    await expect(guarded.shutdown()).resolves.toBeUndefined();
    expect(d.failures.map((f) => f.where)).toEqual([
      "otel.processor.onStart",
      "otel.processor.onEnd",
    ]);
  });
});

describe("the exporter behind the gate (fault injection)", () => {
  function setup(
    send: (done: (r: ExportResult) => void) => void,
    transform?: (items: number[]) => number[],
  ) {
    const d = recordingDiagnostics();
    const failed: number[][] = [];
    const gate = createExportGate<number>(
      {
        export: (_items, done) => send(done),
        shutdown: () => Promise.reject(new Error("x")),
      },
      { diagnostics: d, transform, onFailed: (items) => failed.push(items) },
    );
    const got: ExportResult[] = [];
    return { d, failed, gate, got, cb: (r: ExportResult) => got.push(r) };
  }

  it("a synchronous throw from the exporter fails the batch once (counted; the processor is answered SUCCESS)", () => {
    const { d, failed, gate, got, cb } = setup(() => {
      throw new Error("serializer");
    });
    gate.export([1], cb);
    // The batch processor is never told an export failed (export-gate.ts).
    expect(got).toEqual([{ code: ExportResultCode.SUCCESS }]);
    expect(failed).toEqual([[1]]);
    expect(d.failures[0]?.where).toBe("otel.exporter.export");
  });

  it("calls back exactly once even if the exporter calls twice, and survives a throwing callback", () => {
    const { d, failed, gate, got, cb } = setup((done) => {
      done({ code: ExportResultCode.SUCCESS });
      done({ code: ExportResultCode.FAILED });
    });
    gate.export([1], cb);
    expect(got.map((r) => r.code)).toEqual([ExportResultCode.SUCCESS]);
    expect(failed).toEqual([]);
    expect(() =>
      gate.export([1], () => {
        throw new Error("callback");
      }),
    ).not.toThrow();
    expect(d.failures.map((f) => f.where)).toEqual(["otel.exporter.callback"]);
  });

  it("a batch with nothing left succeeds without calling the exporter; a failing shutdown resolves", async () => {
    let sent = 0;
    const { gate, got, cb } = setup(
      () => sent++,
      () => [],
    );
    gate.export([1], cb);
    expect(sent).toBe(0);
    expect(got[0]?.code).toBe(ExportResultCode.SUCCESS);
    await expect(gate.shutdown()).resolves.toBeUndefined();
  });
});

describe("the span encoder (fault injection)", () => {
  it("a span the hook drops is counted; one that cannot be read is left out", () => {
    const dropped = encodeAll([fakeSpan], { redact: () => false });
    expect(dropped.exported).toEqual([]);
    expect(dropped.counters.redactDroppedSpans).toBe(1);

    const unreadable = {
      ...fakeSpan,
      get startTime(): never {
        throw new Error("unreadable");
      },
    };
    const written = encodeAll([fakeSpan, unreadable, fakeSpan]);
    expect(written.exported.map((s) => s.name)).toEqual(["n", "n"]);
    expect(written.diagnostics.failures.map((f) => f.where)).toEqual([
      "otel.exporter.write",
    ]);
  });
});

describe("the redact hook: async hooks and status", () => {
  const run = (redact: (span: RedactableSpan) => unknown, span = fakeSpan) =>
    encodeAll([span], { redact: redact as RedactHook });

  it("a hook returning a promise drops the span (fail closed), counts it and logs once; a rejection stays handled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const rejecting = run(async (span) => {
        span.attributes.a = "REDACTED";
        throw new Error("async hook fault");
      });
      expect(rejecting.exported).toEqual([]);
      expect(rejecting.counters.redactFailedSpans).toBe(1);
      expect(rejecting.diagnostics.logs.get("otel.redact.async")).toMatch(
        /synchronous/,
      );

      const resolving = run(async () => true);
      expect(resolving.exported).toEqual([]);
      expect(resolving.counters.redactFailedSpans).toBe(1);

      // biome-ignore lint/suspicious/noThenProperty: a non-promise thenable is the case under test.
      const thenable = run(() => ({ then: () => undefined }));
      expect(thenable.exported).toEqual([]);
      const throwingThen = run(() => ({
        // biome-ignore lint/suspicious/noThenProperty: a `then` getter that throws is the case under test.
        get then() {
          throw new Error("then getter");
        },
      }));
      expect(throwingThen.exported).toEqual([]);
      expect(throwingThen.counters.redactFailedSpans).toBe(1);

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("exposes status: the hook can rewrite or delete the message; an invalid status drops the span", () => {
    const failed = {
      ...fakeSpan,
      status: { code: 2, message: "password=hunter2" },
    } as unknown as ReadableSpan;
    const deleted = run((span) => {
      expect(span.status).toEqual({ code: 2, message: "password=hunter2" });
      delete span.status.message;
      return undefined;
    }, failed);
    expect(deleted.exported[0]?.status).toEqual({ code: 2 });

    const rewritten = run((span) => {
      span.status.message = "[hidden]";
      return undefined;
    }, failed);
    expect(rewritten.exported[0]?.status).toEqual({
      code: 2,
      message: "[hidden]",
    });
    // The original span was not touched.
    expect(failed.status).toEqual({ code: 2, message: "password=hunter2" });

    const badCode = run((span) => {
      span.status.code = 7;
      return undefined;
    }, failed);
    expect(badCode.exported).toEqual([]);
    expect(badCode.counters.redactFailedSpans).toBe(1);

    const replaced = run((span) => {
      (span as { status: unknown }).status = "gone";
      return undefined;
    }, failed);
    expect(replaced.exported).toEqual([]);
    expect(replaced.counters.redactFailedSpans).toBe(1);
  });
});

describe("createDropCountingMeterProvider", () => {
  it("counts only queue_full on the processed counter; everything else is a no-op", () => {
    let dropped = 0;
    const meter = createDropCountingMeterProvider((n) => {
      dropped += n;
    }).getMeter("x");
    const processed = meter.createCounter("otel.sdk.processor.span.processed");
    processed.add(3, { "error.type": "queue_full" });
    processed.add(5, {});
    processed.add(7, { "error.type": "Error" });
    meter.createCounter("other").add(11, { "error.type": "queue_full" });
    meter.createUpDownCounter("u").add(1);
    meter.createObservableUpDownCounter("o").addCallback(() => {});
    expect(dropped).toBe(3);
    const throwing = createDropCountingMeterProvider(() => {
      throw new Error("x");
    }).getMeter("x");
    expect(() =>
      throwing
        .createCounter("otel.sdk.processor.span.processed")
        .add(1, { "error.type": "queue_full" }),
    ).not.toThrow();
  });
});

describe("misc", () => {
  it("batchExportTimeout never undercuts the exporter's own deadline", () => {
    expect(batchExportTimeout(1_000)).toBe(30_000);
    expect(batchExportTimeout(10_000)).toBe(41_000);
  });
  it("settle resolves on return, throw and rejection", async () => {
    await expect(settle(() => 1)).resolves.toBeUndefined();
    await expect(
      settle(() => {
        throw new Error("x");
      }),
    ).resolves.toBeUndefined();
    await expect(
      settle(() => Promise.reject(new Error("x"))),
    ).resolves.toBeUndefined();
  });
  it("setupTelemetry never throws: a fault during setup gives an inert handle and registers nothing", async () => {
    const d = recordingDiagnostics();
    const broken = {
      serviceName: undefined,
      resourceAttributes: {},
      sampleRate: 1,
      redact: undefined,
      get export(): TelemetryConfig["export"] {
        throw new Error("injected setup fault");
      },
    } as TelemetryConfig;
    const handle = setupTelemetry(broken, d);
    expect(handle.ownsProvider).toBe(false);
    expect(d.failures.map((f) => f.where)).toEqual(["otel.setup"]);
    expect(trace.getTracer("x").startSpan("y").isRecording()).toBe(false);
    await expect(handle.shutdown()).resolves.toBeUndefined();
  });
});
