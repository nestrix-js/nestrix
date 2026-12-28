/**
 * The local root of a trace: its first span in this process. The tracer of the provider Nestrix
 * owns (`otel/tracer.ts`) notes it on every span as `localRoot`, so that work a timer starts long
 * after that span ended is told apart from the work of the trace (D-146). A host's own tracer notes
 * nothing. Imports `@opentelemetry/api` only (rule 5).
 */
import type { HrTime, Span } from "@opentelemetry/api";

export interface LocalRoot {
  readonly ended: boolean;
  readonly endTime: HrTime;
}

/** `undefined` for a span of another tracer. */
export function localRootNoted(span: Span | undefined): LocalRoot | undefined {
  return (span as { localRoot?: LocalRoot } | undefined)?.localRoot;
}
