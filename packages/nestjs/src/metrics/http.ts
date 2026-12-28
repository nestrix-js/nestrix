/**
 * `http.server.request.duration` (P6-02, D-66): recorded by the HTTP request hook at the raw
 * response's `close`, for every request that has a server-span state, recording or not (D-35),
 * so it is right at any sample rate and under a host-owned sampler.
 *
 * Attributes: `http.request.method` (`_OTHER` outside the conventions' list, as on the span),
 * `url.scheme`, `http.route` when a handler matched (the 404 rule of http/server.ts already applied),
 * `http.response.status_code` when a response was sent, and `error.type` on the same outcome
 * rule as the span's error status. Nothing is allocated while no real `MeterProvider` is registered.
 *
 * Imports `@opentelemetry/api` only (AGENTS.md rule 5). `record` never throws.
 */
import type { Diagnostics } from "../diagnostics.js";
import type { RequestState } from "../http/request-state.js";
import type { MeterBinding } from "./binding.js";

export class HttpRequestMetrics {
  constructor(
    private readonly binding: MeterBinding,
    private readonly diagnostics: Diagnostics,
  ) {}

  /**
   * Records one finished request. `status` is the status sent (undefined when nothing was sent);
   * `route` is the matched route template or undefined. Never throws.
   */
  record(
    state: RequestState,
    status: number | undefined,
    route: string | undefined,
  ): void {
    try {
      const recorder = this.binding.requestDuration();
      if (recorder === undefined) return;
      const startedAt = state.startedAt;
      if (startedAt === undefined || startedAt === 0) return;
      const seconds = Math.max(0, performance.now() - startedAt) / 1000;
      const exception = state.exception;
      const thrown = exception !== undefined && exception.status >= 500;
      const isError = status !== undefined ? status >= 500 : thrown;
      recorder.record(seconds, {
        method: state.baseName === "HTTP" ? "_OTHER" : state.method,
        scheme: state.scheme,
        route,
        status,
        errorType: !isError
          ? undefined
          : thrown
            ? exception.type
            : String(status),
      });
    } catch (error) {
      this.diagnostics.countFailure("metrics.http-record", error);
    }
  }
}
