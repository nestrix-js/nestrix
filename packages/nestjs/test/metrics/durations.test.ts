// D-143: the histogram Nestrix adds up itself exports what the SDK's own would have.
// Global state in the last block: no host SDK; Nestrix registers its own providers.
import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  type MetricData,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasGlobalMeterProvider,
  MeterBinding,
} from "../../src/metrics/binding.js";
import { POOL_WAIT } from "../../src/metrics/constants.js";
import {
  type DurationRecorder,
  OwnHistograms,
  ownHistograms,
  poolAttributes,
  RequestDurations,
  type RequestFacts,
  recorderOn,
} from "../../src/metrics/durations.js";
import { bootInstrumented } from "../methods/helpers.js";
import { recordingDiagnostics } from "../otel-helpers.js";
import { metricsModule } from "./fixture.js";
import { requestCount, startMetricsReceiver } from "./receiver.js";

afterEach(() => {
  metrics.disable();
  vi.unstubAllEnvs();
});

const facts = (overrides: Partial<RequestFacts> = {}): RequestFacts => ({
  method: "GET",
  scheme: "http",
  route: "/a/:id",
  status: 200,
  errorType: undefined,
  ...overrides,
});

/** What a reader exports after `load`, by the SDK's histogram or by Nestrix's. */
async function exported(
  own: boolean,
  load: (recorder: DurationRecorder<RequestFacts>) => void,
): Promise<MetricData | undefined> {
  const histograms = new OwnHistograms();
  const exporter = new InMemoryMetricExporter(
    AggregationTemporality.CUMULATIVE,
  );
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 60_000,
    ...(own && { metricProducers: [histograms as never] }),
  });
  const provider = new MeterProvider({ readers: [reader] });
  if (own) ownHistograms.set(provider, histograms);
  metrics.setGlobalMeterProvider(provider);
  const binding = new MeterBinding(false, recordingDiagnostics() as never);
  const recorder = binding.requestDuration();
  expect(recorder === histograms.requests).toBe(own);
  load(recorder as DurationRecorder<RequestFacts>);
  await reader.forceFlush();
  const all = exporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics.map((metric) => ({ scope: s.scope, metric })));
  binding.close();
  await provider.shutdown();
  metrics.disable();
  expect(all.length).toBeLessThanOrEqual(1);
  expect(all[0]?.scope.name ?? "@nestrix-js/nestjs").toBe("@nestrix-js/nestjs");
  return all[0]?.metric;
}

/** Without the times, and in an order of its own. */
function comparable(metric: MetricData | undefined) {
  const points = (metric?.dataPoints ?? []).map(({ attributes, value }) => ({
    attributes,
    value,
  }));
  const key = (p: { attributes: object }) =>
    JSON.stringify(Object.entries(p.attributes).sort());
  points.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  const { name, description, unit, valueType } = metric?.descriptor ?? {};
  return {
    descriptor: { name, description, unit, valueType },
    dataPointType: metric?.dataPointType,
    aggregationTemporality: metric?.aggregationTemporality,
    points,
  };
}

describe("RequestDurations", () => {
  it("exports what the SDK's histogram exports for the same requests", async () => {
    const load = (recorder: DurationRecorder<RequestFacts>) => {
      // On a boundary, below the first, above the last, and between.
      const seconds = [0, 0.005, 0.0051, 0.07, 0.3, 1, 9.99, 10, 42];
      const kinds = [
        facts(),
        facts({ status: 404, route: undefined }),
        facts({ status: 500, errorType: "TypeError" }),
        facts({ status: 500, errorType: "500" }),
        facts({ method: "POST", status: 201 }),
        facts({ scheme: "https" }),
        facts({ status: undefined, errorType: "Error" }),
      ];
      kinds.forEach((kind, i) => {
        for (const s of seconds.slice(i)) recorder.record(s, { ...kind });
      });
    };
    const own = comparable(await exported(true, load));
    expect(own.points).toHaveLength(7);
    expect(own).toEqual(comparable(await exported(false, load)));
  });

  it("keeps the SDK's limit of series; what comes after shares one", async () => {
    const load = (recorder: DurationRecorder<RequestFacts>) => {
      for (let i = 0; i < 2100; i++)
        recorder.record(0.1, facts({ route: `/r${i}` }));
      recorder.record(0.1, facts({ route: "/r0" }));
    };
    const own = comparable(await exported(true, load));
    expect(own).toEqual(comparable(await exported(false, load)));
    expect(own.points).toHaveLength(2000);
  });

  it("exports pool waits as the SDK's histogram does", async () => {
    const provider = new MeterProvider();
    const theirs = vi.fn();
    vi.spyOn(provider, "getMeter").mockReturnValue({
      createHistogram: () => ({ record: theirs }),
    } as never);
    const host = recorderOn(provider.getMeter("x"), POOL_WAIT, poolAttributes);
    const own = new OwnHistograms();
    for (const [seconds, pool] of [
      [0.0005, "a:5432/x"],
      [0.02, "a:5432/x"],
      [11, "b:5432/y"],
    ] as const) {
      host.record(seconds, pool);
      own.poolWaits.record(seconds, pool);
    }
    expect(theirs.mock.calls).toEqual([
      [0.0005, { "db.client.connection.pool.name": "a:5432/x" }],
      [0.02, { "db.client.connection.pool.name": "a:5432/x" }],
      [11, { "db.client.connection.pool.name": "b:5432/y" }],
    ]);
    expect(own.requests.metric()).toBeUndefined();
    expect(own.poolWaits.metric()).toMatchObject({
      descriptor: { name: "db.client.connection.wait_time", unit: "s" },
      dataPoints: [
        {
          attributes: { "db.client.connection.pool.name": "a:5432/x" },
          value: { count: 2, sum: 0.0205, min: 0.0005, max: 0.02 },
        },
        {
          attributes: { "db.client.connection.pool.name": "b:5432/y" },
          value: { count: 1, sum: 11, min: 11, max: 11 },
        },
      ],
    });
  });

  it("exports nothing before the first request", async () => {
    expect(await exported(true, () => {})).toBeUndefined();
  });
});

describe("the provider Nestrix owns", () => {
  it.each([
    [undefined, true],
    ["delta", false],
  ])(
    "temporality %s: own histogram %s, and the requests are exported either way",
    async (preference, own) => {
      if (preference !== undefined) {
        vi.stubEnv(
          "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
          preference,
        );
      }
      const receiver = await startMetricsReceiver();
      const record = vi.spyOn(RequestDurations.prototype, "record");
      try {
        const { app, get } = await bootInstrumented(
          "express",
          metricsModule({
            export: { otlp: { endpoint: receiver.base, timeoutMillis: 2000 } },
          }),
        );
        await expect.poll(hasGlobalMeterProvider).toBe(true);
        expect(ownHistograms.has(metrics.getMeterProvider())).toBe(own);
        for (let i = 0; i < 3; i++) await get("/m/ok/1");
        await app.close();
        expect(requestCount(receiver.metricPosts(), "/m/ok/:id")).toBe(3);
        expect(record.mock.calls.length).toBe(own ? 3 : 0);
      } finally {
        record.mockRestore();
        await receiver.close();
      }
    },
  );
});
