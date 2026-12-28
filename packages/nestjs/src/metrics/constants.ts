import { METRIC_HTTP_SERVER_REQUEST_DURATION } from "@opentelemetry/semantic-conventions";

/** Meter name, the same as the tracer's (`TRACER_NAME` in outbound/rules.ts). */
export const METER_NAME = "@nestrix-js/nestjs";

export interface HistogramDefinition {
  readonly name: string;
  readonly description: string;
  readonly unit: string;
  readonly buckets: readonly number[];
}

export const HTTP_DURATION: HistogramDefinition = {
  name: METRIC_HTTP_SERVER_REQUEST_DURATION,
  description: "Duration of HTTP server requests.",
  unit: "s",
  // What the HTTP semantic conventions advise.
  buckets: [
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
  ],
};

/** Semantic-convention names (incubating; 1.45.0), as those in integrations/pg-pool.ts. */
export const ATTR_DB_CLIENT_CONNECTION_POOL_NAME =
  "db.client.connection.pool.name";

export const POOL_WAIT: HistogramDefinition = {
  name: "db.client.connection.wait_time",
  description: "The time it took to obtain an open connection from the pool.",
  unit: "s",
  // Pool waits are bimodal: sub-millisecond with a free client, then from a few milliseconds (a
  // new connection) to the connection timeout under exhaustion.
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
};
