import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDiagnosticsForTests } from "../src/diagnostics.js";
import {
  isDisabledByEnv,
  resolveOptions,
  withHeaderFiles,
} from "../src/resolve-options.js";

const none = {};

describe("resolveOptions defaults", () => {
  it("applies every default with no options and an empty environment", () => {
    const r = resolveOptions(undefined, none);
    expect(r).toEqual({
      enabled: true,
      serviceName: undefined,
      // D-102: no context function, nothing propagated.
      context: undefined,
      contextPropagation: { keys: [], outgoing: false },
      resourceAttributes: {},
      sampleRate: 1,
      sampling: { keepErrors: true, keepSlowerThanMs: false },
      maxSpansPerTrace: 10_000,
      export: {
        otlp: false,
        queue: {
          maxQueueSize: 2048,
          maxExportBatchSize: 512,
          scheduledDelayMillis: 5000,
        },
        profiler: false,
        onFailure: undefined,
      },
      ignore: { paths: [], outgoing: [] },
      http: {
        requestHeaders: [],
        responseHeaders: [],
        redactQueryKeys: [],
        recordPath: "raw",
        redactPathParams: [],
        redactOutgoingPath: [],
      },
      redact: undefined,
      ui: {
        mode: "auto",
        path: "/_nestrix",
        startupToken: true,
        auth: undefined,
        profiler: true,
        logs: true,
      },
      store: { maxTraces: 5000, maxBytes: 33554432 },
      logs: { export: false, otlp: false },
      methods: {
        enabled: true,
        entriesOnly: false,
        include: [],
        exclude: [],
        enhancers: [],
        minDurationMs: 0,
      },
      metrics: { runtime: true, export: false },
      integrations: {
        pg: {
          poolWaitThresholdMillis: 5,
          rootSpans: false,
          transactions: true,
        },
        mysql2: false,
        ioredis: false,
      },
      errors: { expected: undefined },
    });
  });

  it("export.onFailure: a function or absent; anything else throws (D-110)", () => {
    const fn = () => {};
    expect(
      resolveOptions({ export: { onFailure: fn } }, {}).export.onFailure,
    ).toBe(fn);
    for (const bad of ["x", 1, null, {}, true]) {
      expect(() =>
        resolveOptions({ export: { onFailure: bad as never } }, {}),
      ).toThrow(/export.onFailure must be a function/);
    }
  });

  it("errors.expected: false, a function or class matchers; anything else throws (D-94)", () => {
    const fn = () => undefined;
    class Custom extends Error {}
    expect(resolveOptions({ errors: { expected: false } }, {}).errors).toEqual({
      expected: false,
    });
    expect(
      resolveOptions({ errors: { expected: fn } }, {}).errors.expected,
    ).toBe(fn);
    expect(
      resolveOptions({ errors: { expected: [Custom, "Named", /^Http/] } }, {})
        .errors.expected,
    ).toEqual([Custom, "Named", /^Http/]);
    expect(() =>
      resolveOptions({ errors: { expected: true as never } }, {}),
    ).toThrow(/errors.expected must be/);
    expect(() =>
      resolveOptions({ errors: { expected: [42 as never] } }, {}),
    ).toThrow(/errors.expected entries/);
    expect(() =>
      resolveOptions({ errors: { expected: Custom as never } }, {}),
    ).toThrow(/must be an array to match classes/);
    expect(() =>
      resolveOptions({ errors: { expected: [(() => true) as never] } }, {}),
    ).toThrow(/errors.expected entries/);
    expect(() => resolveOptions({ errors: "x" as never }, {})).toThrow(
      /errors must be an object/,
    );
  });

  it("is deeply frozen", () => {
    const r = resolveOptions(
      {
        export: { otlp: { endpoint: "http://x:4318", headers: { a: "b" } } },
        ignore: { paths: ["/health"] },
      },
      none,
    );
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.export)).toBe(true);
    expect(Object.isFrozen(r.export.queue)).toBe(true);
    expect(Object.isFrozen(r.export.otlp)).toBe(true);
    expect(Object.isFrozen(r.ignore.paths)).toBe(true);
    expect(Object.isFrozen(r.http.requestHeaders)).toBe(true);
    expect(Object.isFrozen(r.resourceAttributes)).toBe(true);
    if (r.export.otlp)
      expect(Object.isFrozen(r.export.otlp.headers)).toBe(true);
  });

  it("does not alias the caller's arrays or objects", () => {
    const routes = ["/a"];
    const r = resolveOptions({ ignore: { paths: routes } }, none);
    routes.push("/b");
    expect(r.ignore.paths).toEqual(["/a"]);
  });

  it("keeps matchers and the redact hook as given", () => {
    const re = /^\/h/;
    const fn = () => true;
    const redact = () => undefined;
    const r = resolveOptions(
      { ignore: { paths: [re], outgoing: [fn] }, redact },
      none,
    );
    expect(r.ignore.paths[0]).toBe(re);
    expect(r.ignore.outgoing[0]).toBe(fn);
    expect(r.redact).toBe(redact);
  });

  it("fills partial queue options from the defaults", () => {
    const r = resolveOptions(
      { export: { queue: { maxQueueSize: 4096 } } },
      none,
    );
    expect(r.export.queue).toEqual({
      maxQueueSize: 4096,
      maxExportBatchSize: 512,
      scheduledDelayMillis: 5000,
    });
  });
});

describe("logs.export resolution follows metrics (D-69)", () => {
  it("a logs endpoint alone does not turn export on", () => {
    const r = resolveOptions(
      { logs: { export: true } },
      { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://l:1/v1/logs" },
    );
    expect(r.logs.otlp).toBe(false);
  });

  it("resolves when trace export resolves, and honours the logs endpoint then", () => {
    const r = resolveOptions(
      { logs: { export: true } },
      {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://t:1/v1/traces",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://l:1/v1/logs",
      },
    );
    expect(r.logs.otlp).toMatchObject({ url: "http://l:1/v1/logs" });
  });

  it("export.otlp: false turns logs off too", () => {
    const r = resolveOptions(
      { logs: { export: true }, export: { otlp: false } },
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318" },
    );
    expect(r.logs.otlp).toBe(false);
  });
});

describe("resolveOptions environment", () => {
  it("OTEL_SERVICE_NAME is the default service name; the option wins", () => {
    expect(
      resolveOptions({}, { OTEL_SERVICE_NAME: "from-env" }).serviceName,
    ).toBe("from-env");
    expect(
      resolveOptions({ serviceName: "opt" }, { OTEL_SERVICE_NAME: "from-env" })
        .serviceName,
    ).toBe("opt");
    expect(resolveOptions({}, { OTEL_SERVICE_NAME: "  " }).serviceName).toBe(
      undefined,
    );
  });

  it("OTEL_EXPORTER_OTLP_ENDPOINT gets /v1/traces appended", () => {
    for (const base of ["http://c:4318", "http://c:4318/", "http://c:4318//"]) {
      const r = resolveOptions({}, { OTEL_EXPORTER_OTLP_ENDPOINT: base });
      expect(r.export.otlp).toMatchObject({ url: "http://c:4318/v1/traces" });
    }
  });

  it("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is used as is and beats the generic one", () => {
    const r = resolveOptions(
      {},
      {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://t:1/custom/path",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://g:2",
      },
    );
    expect(r.export.otlp).toMatchObject({ url: "http://t:1/custom/path" });
  });

  it("the endpoint option beats both and gets /v1/traces appended", () => {
    const r = resolveOptions(
      { export: { otlp: { endpoint: "http://opt:3/" } } },
      {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://t:1",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://g:2",
      },
    );
    expect(r.export.otlp).toMatchObject({ url: "http://opt:3/v1/traces" });
  });

  it("export.otlp: false disables export even when the environment sets an endpoint", () => {
    const r = resolveOptions(
      { export: { otlp: false } },
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://g:2" },
    );
    expect(r.export.otlp).toBe(false);
  });

  it("an otlp object with no endpoint and none in the environment means no export", () => {
    expect(
      resolveOptions({ export: { otlp: { timeoutMillis: 5 } } }, none).export
        .otlp,
    ).toBe(false);
  });

  it("parses OTLP headers from the environment; traces headers win per key; options win over both", () => {
    const r = resolveOptions(
      { export: { otlp: { endpoint: "http://e", headers: { c: "opt" } } } },
      {
        OTEL_EXPORTER_OTLP_HEADERS: "a=1,b=2, c = 3 ,bad,=x,d=%20sp%3Dace",
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "b=two",
      },
    );
    expect(r.export.otlp).toMatchObject({
      headers: { a: "1", b: "two", c: "opt", d: " sp=ace" },
    });
  });

  it("keeps an undecodable header value as is instead of throwing", () => {
    const r = resolveOptions(
      {},
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://e",
        OTEL_EXPORTER_OTLP_HEADERS: "a=%E0%A4%A",
      },
    );
    expect(r.export.otlp).toMatchObject({ headers: { a: "%E0%A4%A" } });
  });

  it("default OTLP timeout is 10000 and the option overrides it", () => {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://e" };
    expect(resolveOptions({}, env).export.otlp).toMatchObject({
      timeoutMillis: 10000,
    });
    expect(
      resolveOptions({ export: { otlp: { timeoutMillis: 250 } } }, env).export
        .otlp,
    ).toMatchObject({ timeoutMillis: 250 });
  });

  it("exports are gzipped unless they stay on this machine; variables win over that, the option over both (D-134)", () => {
    const of = (
      endpoint: string,
      env: Record<string, string> = {},
      compression?: "gzip" | "none",
    ) => {
      const r = resolveOptions(
        { export: { otlp: { endpoint, compression } }, logs: { export: true } },
        env,
      );
      return [
        r.export.otlp,
        r.logs.otlp,
        r.metrics ? r.metrics.export : false,
      ].map((to) => (to ? (to as { compression?: string }).compression : to));
    };
    const all = (value: string) => [value, value, value];
    for (const local of [
      "http://localhost:4318",
      "http://127.0.0.1:4318",
      "http://[::1]:4318",
    ]) {
      expect(of(local)).toEqual(all("none"));
    }
    for (const remote of [
      "https://nestrix.example.com",
      "http://otel-collector:4318",
      "http://10.0.0.5:4318",
      "http://localhost.example.com",
      "not a url",
    ]) {
      expect(of(remote)).toEqual(all("gzip"));
    }
    const generic = "OTEL_EXPORTER_OTLP_COMPRESSION";
    expect(of("http://e", { [generic]: "none" })).toEqual(all("none"));
    expect(of("http://localhost", { [generic]: " gzip " })).toEqual(
      all("gzip"),
    );
    // A blank or unknown value counts as unset.
    expect(of("http://e", { [generic]: "" })).toEqual(all("gzip"));
    expect(of("http://e", { [generic]: "zstd" })).toEqual(all("gzip"));
    expect(
      of("http://e", {
        [generic]: "none",
        OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: "gzip",
      }),
    ).toEqual(["none", "gzip", "none"]);
    expect(
      of("http://e", {
        OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: "none",
        OTEL_EXPORTER_OTLP_METRICS_COMPRESSION: "none",
      }),
    ).toEqual(["none", "gzip", "none"]);
    expect(of("http://e", { [generic]: "gzip" }, "none")).toEqual(all("none"));
    expect(() => of("http://e", {}, "br" as "gzip")).toThrow(/compression/);
  });

  it("NESTRIX_ENABLED false or 0 (any case) disables; other values do not", () => {
    for (const v of ["false", "FALSE", " False ", "0"]) {
      expect(isDisabledByEnv({ NESTRIX_ENABLED: v })).toBe(true);
      expect(resolveOptions({}, { NESTRIX_ENABLED: v }).enabled).toBe(false);
    }
    for (const v of ["true", "1", "", "no", undefined]) {
      expect(isDisabledByEnv({ NESTRIX_ENABLED: v })).toBe(false);
      expect(resolveOptions({}, { NESTRIX_ENABLED: v }).enabled).toBe(true);
    }
  });

  it("enabled: false disables; NESTRIX_ENABLED=false beats enabled: true", () => {
    expect(resolveOptions({ enabled: false }, none).enabled).toBe(false);
    expect(
      resolveOptions({ enabled: true }, { NESTRIX_ENABLED: "false" }).enabled,
    ).toBe(false);
    expect(
      resolveOptions({ enabled: false }, { NESTRIX_ENABLED: "true" }).enabled,
    ).toBe(false);
  });
});

describe("resolveOptions validation", () => {
  it.each([-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects sampleRate %s",
    (sampleRate) => {
      expect(() => resolveOptions({ sampleRate }, none)).toThrow(/sampleRate/);
    },
  );

  it.each([0, 0.5, 1])("accepts sampleRate %s", (sampleRate) => {
    expect(resolveOptions({ sampleRate }, none).sampleRate).toBe(sampleRate);
  });

  // Issue #43, D-100.
  it.each([
    ["0.1", 0.1],
    [" 0.25 ", 0.25],
    ["1", 1],
    ["0", 0],
    [".5", 0.5],
  ])("reads NESTRIX_SAMPLE_RATE=%j when sampleRate is not set", (raw, rate) => {
    expect(
      resolveOptions(undefined, { NESTRIX_SAMPLE_RATE: raw }).sampleRate,
    ).toBe(rate);
  });

  it("ignores NESTRIX_SAMPLE_RATE, even an invalid one, when sampleRate is set in code", () => {
    expect(
      resolveOptions({ sampleRate: 0.5 }, { NESTRIX_SAMPLE_RATE: "0.1" })
        .sampleRate,
    ).toBe(0.5);
    expect(
      resolveOptions({ sampleRate: 0.5 }, { NESTRIX_SAMPLE_RATE: "lots" })
        .sampleRate,
    ).toBe(0.5);
  });

  it("treats a blank NESTRIX_SAMPLE_RATE as unset", () => {
    expect(
      resolveOptions(undefined, { NESTRIX_SAMPLE_RATE: "  " }).sampleRate,
    ).toBe(1);
  });

  it.each(["abc", "1.5", "-0.1", "10%", "0x1", "1e-1", "NaN", "Infinity"])(
    "rejects NESTRIX_SAMPLE_RATE=%j at startup, naming the variable",
    (raw) => {
      expect(() =>
        resolveOptions(undefined, { NESTRIX_SAMPLE_RATE: raw }),
      ).toThrow(/NESTRIX_SAMPLE_RATE must be a number from 0 to 1/);
    },
  );

  it("does not read OTEL_TRACES_SAMPLER or OTEL_TRACES_SAMPLER_ARG (D-69 (5))", () => {
    expect(
      resolveOptions(undefined, {
        OTEL_TRACES_SAMPLER: "traceidratio",
        OTEL_TRACES_SAMPLER_ARG: "0.1",
      }).sampleRate,
    ).toBe(1);
  });

  it("resolves sampling with defaults and validates it", () => {
    expect(resolveOptions({ sampling: {} }, none).sampling).toEqual({
      keepErrors: true,
      keepSlowerThanMs: false,
    });
    expect(
      resolveOptions(
        { sampling: { keepErrors: false, keepSlowerThanMs: 250 } },
        none,
      ).sampling,
    ).toEqual({ keepErrors: false, keepSlowerThanMs: 250 });
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "500"]) {
      expect(() =>
        resolveOptions(
          { sampling: { keepSlowerThanMs: bad as unknown as number } },
          none,
        ),
      ).toThrow(/sampling.keepSlowerThanMs/);
    }
    expect(() =>
      resolveOptions(
        { sampling: { keepErrors: "yes" as unknown as boolean } },
        none,
      ),
    ).toThrow(/sampling.keepErrors/);
    expect(() =>
      resolveOptions({ sampling: 1 as unknown as object }, none),
    ).toThrow(/sampling must be an object/);
  });

  it.each([
    99,
    0,
    -1,
    100.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true,
    "1000",
  ])("rejects maxSpansPerTrace %s", (maxSpansPerTrace) => {
    expect(() => resolveOptions({ maxSpansPerTrace } as never, none)).toThrow(
      /maxSpansPerTrace must be false or an integer of at least 100/,
    );
  });

  it.each([100, 10_000, 1_000_000, false] as const)(
    "accepts maxSpansPerTrace %s",
    (maxSpansPerTrace) => {
      expect(resolveOptions({ maxSpansPerTrace }, none).maxSpansPerTrace).toBe(
        maxSpansPerTrace,
      );
    },
  );

  it("defaults maxSpansPerTrace to 10,000", () => {
    expect(resolveOptions(undefined, none).maxSpansPerTrace).toBe(10_000);
  });

  it.each([
    ["maxQueueSize", 0],
    ["maxQueueSize", -1],
    ["maxQueueSize", 1.5],
    ["maxQueueSize", Number.NaN],
    ["maxExportBatchSize", 0],
    ["maxExportBatchSize", 2.5],
    ["scheduledDelayMillis", 0],
    ["scheduledDelayMillis", -5],
  ] as const)("rejects queue.%s = %s", (key, value) => {
    expect(() =>
      resolveOptions(
        { export: { queue: { maxQueueSize: 4096, [key]: value } } },
        none,
      ),
    ).toThrow(new RegExp(`export\\.queue\\.${key}`));
  });

  it("rejects maxExportBatchSize above maxQueueSize, accepts equal", () => {
    expect(() =>
      resolveOptions(
        { export: { queue: { maxQueueSize: 10, maxExportBatchSize: 11 } } },
        none,
      ),
    ).toThrow(/maxExportBatchSize.*must not exceed.*maxQueueSize/);
    expect(
      resolveOptions(
        { export: { queue: { maxQueueSize: 10, maxExportBatchSize: 10 } } },
        none,
      ).export.queue.maxExportBatchSize,
    ).toBe(10);
  });

  it("a small maxQueueSize alone conflicts with the default batch size", () => {
    expect(() =>
      resolveOptions({ export: { queue: { maxQueueSize: 100 } } }, none),
    ).toThrow(/maxExportBatchSize \(512\)/);
  });

  it("rejects a non-positive OTLP timeout", () => {
    expect(() =>
      resolveOptions(
        { export: { otlp: { endpoint: "http://e", timeoutMillis: 0 } } },
        none,
      ),
    ).toThrow(/timeoutMillis/);
  });

  it("validates even when disabled, so a typo fails everywhere", () => {
    expect(() =>
      resolveOptions({ enabled: false, sampleRate: 2 }, none),
    ).toThrow(/sampleRate/);
  });

  it("prefixes every error so it is recognisable in a startup crash", () => {
    expect(() => resolveOptions({ sampleRate: 5 }, none)).toThrow(
      /^Invalid Nestrix options:/,
    );
  });
});

describe("OTLP headers from a secret file (#62, D-111)", () => {
  const dir = mkdtempSync(join(tmpdir(), "nestrix-headers-"));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    resetDiagnosticsForTests();
  });
  const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318" };
  const headersOf = (otlp: { headers: object } | false) =>
    otlp === false ? undefined : otlp.headers;

  it("reads each *_HEADERS_FILE once, trimmed, in the variable's format, for traces, logs and metrics", () => {
    const r = resolveOptions(
      { logs: { export: true } },
      {
        ...endpoint,
        OTEL_EXPORTER_OTLP_HEADERS_FILE: file("generic", "x-key=s3cret,a=1\n"),
        OTEL_EXPORTER_OTLP_TRACES_HEADERS_FILE: file("traces", " a=traces "),
        OTEL_EXPORTER_OTLP_LOGS_HEADERS_FILE: file("logs", "a=logs"),
        OTEL_EXPORTER_OTLP_METRICS_HEADERS_FILE: file("metrics", "a=metrics"),
      },
    );
    expect(headersOf(r.export.otlp)).toEqual({
      "x-key": "s3cret",
      a: "traces",
    });
    expect(headersOf(r.logs.otlp)).toEqual({
      "x-key": "s3cret",
      a: "logs",
    });
    expect(headersOf(r.metrics === false ? false : r.metrics.export)).toEqual({
      "x-key": "s3cret",
      a: "metrics",
    });
  });

  it("the variable wins over its file, and the option wins over both", () => {
    const read = vi.fn(() => "a=file");
    expect(
      withHeaderFiles(
        {
          OTEL_EXPORTER_OTLP_HEADERS: "a=var",
          OTEL_EXPORTER_OTLP_HEADERS_FILE: "/x",
        },
        read,
      ).OTEL_EXPORTER_OTLP_HEADERS,
    ).toBe("a=var");
    expect(read).not.toHaveBeenCalled();
    const r = resolveOptions(
      { export: { otlp: { headers: { a: "option" } } } },
      {
        ...endpoint,
        OTEL_EXPORTER_OTLP_HEADERS_FILE: file("opt", "a=file,b=2"),
      },
    );
    expect(headersOf(r.export.otlp)).toEqual({
      a: "option",
      b: "2",
    });
  });

  it("a missing or empty file logs one error, without the content, and exports without those headers", () => {
    const error = vi
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => {});
    const env = {
      ...endpoint,
      OTEL_EXPORTER_OTLP_HEADERS_FILE: join(dir, "does-not-exist"),
      OTEL_EXPORTER_OTLP_TRACES_HEADERS_FILE: file("empty", " \n"),
    };
    const r = resolveOptions({}, env);
    resolveOptions({}, env);
    expect(headersOf(r.export.otlp)).toEqual({});
    const lines = error.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^OTEL_EXPORTER_OTLP_HEADERS_FILE names ".*does-not-exist", which could not be read \(ENOENT\)/,
    );
    expect(lines[1]).toMatch(
      /OTEL_EXPORTER_OTLP_TRACES_HEADERS_FILE .* is empty/,
    );
  });

  it("is not read while Nestrix is disabled or export is off", () => {
    const error = vi
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => {});
    const env = {
      ...endpoint,
      OTEL_EXPORTER_OTLP_HEADERS_FILE: join(dir, "does-not-exist"),
    };
    resolveOptions({ enabled: false }, env);
    resolveOptions({ export: { otlp: false } }, env);
    resolveOptions({}, { ...env, NESTRIX_ENABLED: "false" });
    expect(error).not.toHaveBeenCalled();
  });
});
