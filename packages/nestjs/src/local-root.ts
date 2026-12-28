/**
 * Which work is late (D-146). The local root of a trace is its first span in this process. The tracer
 * of the provider Nestrix owns (`otel/tracer.ts`) notes it on every span as `localRoot`, so that work
 * a timer starts long after the trace was over is told apart from the work of the trace. A host's own
 * tracer notes nothing, so nothing there is late. Imports `@opentelemetry/api` only (rule 5).
 */
import type { HrTime, Span } from "@opentelemetry/api";

/** What starts this long after its trace's local root ended is late, unless its parent still runs. */
const LATE_MILLIS = 10_000;

export interface LocalRoot {
  readonly ended: boolean;
  readonly endTime: HrTime;
}

/** What the tracer notes on a span, recorded or not. */
export interface Noted {
  readonly ended: boolean;
  readonly localRoot: LocalRoot;
}

const millis = ([seconds, nanos]: HrTime): number =>
  seconds * 1e3 + nanos / 1e6;

/** Whether `span` and its local root have both ended: what starts under it now may be late. */
export function isOver(span: Span | undefined): span is Span & Noted {
  const noted = span as Partial<Noted> | undefined;
  return noted?.ended === true && noted.localRoot?.ended === true;
}

/** Whether what starts under `span`, which {@link isOver}, is late. `start`: now unless given. */
export function isLate(span: Noted, start?: HrTime): boolean {
  const at = start === undefined ? Date.now() : millis(start);
  return at - millis(span.localRoot.endTime) >= LATE_MILLIS;
}
