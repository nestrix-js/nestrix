/**
 * The two histograms that take a value or more per request, `http.server.request.duration` and
 * `db.client.connection.wait_time`, added up by Nestrix itself for the `MeterProvider` it owns
 * (D-143). The SDK sorts and serializes the attributes of every single recording to find the series
 * they belong to; here a comparison or two find it. The reader collects them as an extra producer
 * (`export.ts`) and exports what its own histograms would have given.
 */
import {
  type Attributes,
  type HrTime,
  type Meter,
  type MeterProvider,
  ValueType,
} from "@opentelemetry/api";
import {
  ATTR_DB_CLIENT_CONNECTION_POOL_NAME,
  type HistogramDefinition,
  HTTP_DURATION,
  METER_NAME,
  POOL_WAIT,
} from "./constants.js";

/** What the duration of a request is told apart by. */
export interface RequestFacts {
  readonly method: string;
  readonly scheme: string | undefined;
  readonly route: string | undefined;
  readonly status: number | undefined;
  readonly errorType: string | undefined;
}

/** Takes one measured time, in seconds, and what it is told apart by. */
export interface DurationRecorder<Facts> {
  record(seconds: number, facts: Facts): void;
}

/** The SDK's own limit: what comes after it shares one series. */
const MAX_SERIES = 2000;
const OVERFLOW: Attributes = { "otel.metric.overflow": true };
// `AggregationTemporality.CUMULATIVE` and `DataPointType.HISTOGRAM` of the optional SDK package.
const CUMULATIVE = 1;
const HISTOGRAM = 0;

const now = (): HrTime => {
  const millis = Date.now();
  return [Math.floor(millis / 1000), (millis % 1000) * 1e6];
};

/** The values of one set of attributes. */
class Series {
  private readonly attributes: Attributes;
  private readonly buckets: readonly number[];
  private readonly startTime = now();
  private readonly counts: number[];
  private count = 0;
  private sum = 0;
  private min = Number.POSITIVE_INFINITY;
  private max = Number.NEGATIVE_INFINITY;

  constructor(attributes: Attributes, buckets: readonly number[]) {
    this.attributes = attributes;
    this.buckets = buckets;
    this.counts = new Array(buckets.length + 1).fill(0);
  }

  add(value: number): void {
    let bucket = 0;
    while (value > (this.buckets[bucket] as number)) bucket++;
    (this.counts[bucket] as number)++;
    this.count++;
    this.sum += value;
    if (value < this.min) this.min = value;
    if (value > this.max) this.max = value;
  }

  dataPoint(endTime: HrTime): unknown {
    const { attributes, buckets, count, counts, max, min, startTime, sum } =
      this;
    return {
      startTime,
      endTime,
      attributes,
      value: {
        buckets: { boundaries: [...buckets], counts: [...counts] },
        count,
        sum,
        min,
        max,
      },
    };
  }
}

class OwnHistogram {
  private readonly definition: HistogramDefinition;
  private readonly all: Series[] = [];
  private overflow: Series | undefined;

  constructor(definition: HistogramDefinition) {
    this.definition = definition;
  }

  /** For a set of attributes that has none yet; `undefined`: it belongs to the shared series. */
  protected newSeries(attributes: Attributes): Series | undefined {
    if (this.all.length >= MAX_SERIES - 1) return undefined;
    const series = new Series(attributes, this.definition.buckets);
    this.all.push(series);
    return series;
  }

  protected shared(): Series {
    this.overflow ??= new Series(OVERFLOW, this.definition.buckets);
    return this.overflow;
  }

  /** The SDK's `MetricData`; `undefined` without a value. */
  metric(): unknown {
    if (this.all.length === 0) return undefined;
    const { name, description, unit } = this.definition;
    const endTime = now();
    const series = this.overflow ? [...this.all, this.overflow] : this.all;
    return {
      descriptor: { name, description, unit, valueType: ValueType.DOUBLE },
      aggregationTemporality: CUMULATIVE,
      dataPointType: HISTOGRAM,
      dataPoints: series.map((one) => one.dataPoint(endTime)),
    };
  }
}

interface RequestSeries {
  readonly facts: RequestFacts;
  readonly series: Series;
}

export class RequestDurations
  extends OwnHistogram
  implements DurationRecorder<RequestFacts>
{
  private readonly routes = new Map<string | undefined, RequestSeries[]>();

  constructor() {
    super(HTTP_DURATION);
  }

  record(seconds: number, facts: RequestFacts): void {
    this.find(facts).add(seconds);
  }

  private find(facts: RequestFacts): Series {
    const ofRoute = this.routes.get(facts.route);
    if (ofRoute !== undefined) {
      for (const { facts: known, series } of ofRoute) {
        if (
          known.status === facts.status &&
          known.method === facts.method &&
          known.scheme === facts.scheme &&
          known.errorType === facts.errorType
        ) {
          return series;
        }
      }
    }
    const series = this.newSeries(attributesOf(facts));
    if (series === undefined) return this.shared();
    const entry = { facts: { ...facts }, series };
    if (ofRoute === undefined) this.routes.set(facts.route, [entry]);
    else ofRoute.push(entry);
    return series;
  }
}

/** By the pool's name. */
export class PoolWaits
  extends OwnHistogram
  implements DurationRecorder<string>
{
  private readonly pools = new Map<string, Series>();

  constructor() {
    super(POOL_WAIT);
  }

  record(seconds: number, pool: string): void {
    let series = this.pools.get(pool);
    if (series === undefined) {
      series = this.newSeries(poolAttributes(pool));
      if (series !== undefined) this.pools.set(pool, series);
    }
    (series ?? this.shared()).add(seconds);
  }
}

/** The SDK's `MetricProducer` of both. */
export class OwnHistograms {
  readonly requests = new RequestDurations();
  readonly poolWaits = new PoolWaits();
  /** Whether a reader ever asked: it is an experimental option of the SDK's. */
  collected = false;

  async collect(): Promise<unknown> {
    this.collected = true;
    const metrics = [this.requests.metric(), this.poolWaits.metric()].filter(
      (metric) => metric !== undefined,
    );
    return {
      resourceMetrics: {
        // The reader takes the provider's.
        resource: undefined,
        scopeMetrics:
          metrics.length === 0
            ? []
            : [{ scope: { name: METER_NAME }, metrics }],
      },
      errors: [],
    };
  }
}

/** The attributes of the metric, as the HTTP semantic conventions name them. */
export function attributesOf(facts: RequestFacts): Attributes {
  const attributes: Attributes = { "http.request.method": facts.method };
  if (facts.scheme !== undefined) attributes["url.scheme"] = facts.scheme;
  if (facts.route !== undefined) attributes["http.route"] = facts.route;
  if (facts.status !== undefined) {
    attributes["http.response.status_code"] = facts.status;
  }
  if (facts.errorType !== undefined) attributes["error.type"] = facts.errorType;
  return attributes;
}

export const poolAttributes = (pool: string): Attributes => ({
  [ATTR_DB_CLIENT_CONNECTION_POOL_NAME]: pool,
});

/** A histogram of the provider's own: a host's `MeterProvider`, with its views and readers. */
export function recorderOn<Facts>(
  meter: Meter,
  { name, description, unit, buckets }: HistogramDefinition,
  attributesOf: (facts: Facts) => Attributes,
): DurationRecorder<Facts> {
  const histogram = meter.createHistogram(name, {
    description,
    unit,
    advice: { explicitBucketBoundaries: [...buckets] },
  });
  return {
    record: (seconds, facts) => histogram.record(seconds, attributesOf(facts)),
  };
}

/** The provider Nestrix owns, with what its reader collects besides. */
export const ownHistograms = new WeakMap<MeterProvider, OwnHistograms>();
