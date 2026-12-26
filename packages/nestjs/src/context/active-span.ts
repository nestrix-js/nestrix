/**
 * `trace.setSpan(ctx, span)` at a fraction of its cost. The API's context copies a `Map` and creates
 * three closures for every span; this one puts the span in front of the context it came from. It
 * never stands on another of its kind, so nested calls build no chain, and a call does not keep its
 * callers' spans.
 */
import { type Context, createContextKey, type Span } from "@opentelemetry/api";

/** The key `trace.getSpan` reads. The API does not export it; `active-span.test.ts` checks it. */
const SPAN_KEY = createContextKey("OpenTelemetry Context Key SPAN");

class ActiveSpanContext implements Context {
  readonly base: Context;
  readonly span: Span;

  constructor(base: Context, span: Span) {
    this.base = base;
    this.span = span;
  }

  getValue(key: symbol): unknown {
    return key === SPAN_KEY ? this.span : this.base.getValue(key);
  }

  setValue(key: symbol, value: unknown): Context {
    return key === SPAN_KEY
      ? new ActiveSpanContext(this.base, value as Span)
      : new ActiveSpanContext(this.base.setValue(key, value), this.span);
  }

  deleteValue(key: symbol): Context {
    const base = this.base.deleteValue(key);
    return key === SPAN_KEY ? base : new ActiveSpanContext(base, this.span);
  }
}

/** `ctx` with `span` as its active span. */
export function setActiveSpan(ctx: Context, span: Span): Context {
  return new ActiveSpanContext(
    ctx instanceof ActiveSpanContext ? ctx.base : ctx,
    span,
  );
}
