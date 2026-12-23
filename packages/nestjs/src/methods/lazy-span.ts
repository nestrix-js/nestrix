// A method span that starts only when something needs it (`methods.minDurationMs`, D-119, and every
// ordinary method in a trace whose tail decision is open, D-120).
//
// It stands in the context as the active span. The first use of it (a child span or a log line
// reading its context, the app setting an attribute) starts the real span with the call's own start
// time. A call that ends sooner than the minimum with nothing having used it never starts one, so
// there is no span to drop: the sampler, the span limit and the processors never see it. In an
// undecided trace an unused call is held as this object, and starts and ends its span only if the
// trace is kept.
//
// Imports `@opentelemetry/api` only (rule 5).
import {
  type Attributes,
  type Context,
  INVALID_SPAN_CONTEXT,
  ROOT_CONTEXT,
  type Span,
  type SpanContext,
  SpanKind,
  trace,
} from "@opentelemetry/api";
import { diagnostics } from "../diagnostics.js";
import { SUPPRESS_TRACING_KEY } from "../outbound/rules.js";
import { type HeldCall, holdTailCall } from "../tail-sampling.js";
import {
  endNestrixSpan,
  startNestrixSpan,
  startReserved,
  unreserveSpan,
} from "../trace-limit.js";

/**
 * Unstarted callers in a row before a call starts them. Work that calls itself again before it ends
 * (`async poll() { await tick(); void this.poll(); }`) would otherwise keep every call before it.
 */
const MAX_DEPTH = 100;

/** Set while a stand-in starts its span: the context of that span's parent. */
let starting: SpanContext | undefined;

export class LazySpan implements Span, HeldCall {
  /**
   * The trace id, when the tail decision on the trace was open at the call (D-120). Its place under
   * `maxSpansPerTrace` is then already reserved.
   */
  readonly undecidedTrace: string | undefined;
  #reserved: boolean;
  readonly #tracerName: string;
  readonly #name: string;
  readonly #attributes: Attributes;
  /** The context of the call; `undefined` once the call is over or its span started. */
  #parent: Context | undefined;
  /** After an unused call: its caller's span, all that is needed to start the span later. */
  #caller: Span | undefined;
  readonly #depth: number;
  readonly #minDurationMs: number;
  // As the SDK does: the wall clock at the start, the monotonic clock for the duration.
  readonly #startTime = Date.now();
  readonly #t0 = performance.now();
  #endTime: number | undefined;
  #span: Span | undefined;

  constructor(
    tracerName: string,
    name: string,
    attributes: Attributes,
    parent: Context,
    minDurationMs: number,
    undecidedTrace: string | undefined,
    caller: LazySpan | undefined,
  ) {
    this.#depth = caller === undefined ? 0 : caller.#depth + 1;
    this.undecidedTrace = undecidedTrace;
    this.#reserved = undecidedTrace !== undefined;
    this.#tracerName = tracerName;
    this.#name = name;
    this.#attributes = attributes;
    this.#parent = parent;
    this.#minDurationMs = minDurationMs;
  }

  /**
   * The call is running and nothing has used the span, so a call under it can stand in too. Reading
   * this does not start it. False once the call is over, and at every {@link MAX_DEPTH}th in a row:
   * the next call then starts it and those above, which lets go of them.
   */
  get pending(): boolean {
    return (
      this.#span === undefined &&
      this.#endTime === undefined &&
      this.#depth < MAX_DEPTH
    );
  }

  /** Whether the real span was started. */
  get started(): boolean {
    return this.#span !== undefined;
  }

  /** The trace is kept: starts the real span, and ends it when the call is over. Never throws. */
  start(): void {
    this.#real();
  }

  /**
   * The real span, started on first use, after the unstarted callers above it. A loop, outermost
   * first: letting each start its own parent would recurse as deep as the app's calls. Never throws.
   */
  #real(): Span {
    if (this.#span !== undefined) return this.#span;
    // Something that runs while a span starts (a processor's onStart, a sampler) asked for the
    // active one: a span that records nothing, in the right place in the trace.
    if (starting !== undefined) return trace.wrapSpanContext(starting);
    try {
      const chain: LazySpan[] = [];
      let up: Span | undefined = this;
      while (up instanceof LazySpan && up.#span === undefined) {
        chain.push(up);
        up = up.#callerSpan();
      }
      starting = up?.spanContext() ?? INVALID_SPAN_CONTEXT;
      for (let next = chain.pop(); next !== undefined; next = chain.pop()) {
        starting = next.#start(starting);
      }
    } catch (error) {
      diagnostics.countFailure("methods.start-span", error);
    } finally {
      starting = undefined;
    }
    return this.#span ?? trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
  }

  #callerSpan(): Span | undefined {
    return this.#parent === undefined
      ? this.#caller
      : trace.getSpan(this.#parent);
  }

  /** Starts this one span, whose parent has started, and returns its context. */
  #start(parent: SpanContext): SpanContext {
    try {
      const start = () =>
        startNestrixSpan(
          trace.getTracer(this.#tracerName),
          this.#name,
          {
            kind: SpanKind.INTERNAL,
            attributes: this.#attributes,
            startTime: this.#startTime,
          },
          this.#parent ??
            (this.#caller === undefined
              ? ROOT_CONTEXT
              : trace.setSpan(ROOT_CONTEXT, this.#caller)),
        );
      this.#span = this.#reserved ? startReserved(start) : start();
    } catch (error) {
      // The app's own stack is full: leave this one unstarted, a caller further up tries again.
      if (error instanceof RangeError) throw error;
      // A broken tracer: a span that records nothing, whose children hang from this call's parent.
      diagnostics.countFailure("methods.start-span", error);
      this.#span = trace.wrapSpanContext(parent);
    }
    // Both hold the caller's span.
    this.#parent = undefined;
    this.#caller = undefined;
    if (this.#endTime !== undefined) endNestrixSpan(this.#span, this.#endTime);
    return this.#span.spanContext();
  }

  /**
   * The call is over: ends the span. When nothing used it: starts none if the call was short, holds
   * the call while its trace is undecided, else starts and ends it.
   */
  finish(): void {
    const duration = performance.now() - this.#t0;
    this.#endTime = this.#startTime + duration;
    if (this.#span !== undefined) {
      endNestrixSpan(this.#span, this.#endTime);
      return;
    }
    const traceId = this.undecidedTrace;
    if (duration < this.#minDurationMs) {
      if (traceId !== undefined) unreserveSpan(traceId);
      this.#reserved = false; // used after all, it asks for a place like any span
    } else if (
      traceId === undefined ||
      holdTailCall(traceId, this) !== "held"
    ) {
      // Starts and ends it. In a dropped trace it records nothing and lets go of the caller.
      this.#real();
      return;
    }
    this.#letGo();
  }

  /** Keeps the caller's span and not the context, which may hold the app's own values. */
  #letGo(): void {
    const parent = this.#parent;
    // Under suppressed tracing the span must record nothing, which only the context says.
    if (parent === undefined || parent.getValue(SUPPRESS_TRACING_KEY) === true)
      return;
    this.#caller = trace.getSpan(parent);
    this.#parent = undefined;
  }

  /** What `recordExceptionEvent` reads from an SDK span to follow an error upwards. */
  get parentSpanContext(): SpanContext | undefined {
    return (this.#real() as { parentSpanContext?: SpanContext })
      .parentSpanContext;
  }

  /** An SDK span's own field: a host's span processor may copy a parent's attributes to its children. */
  get attributes(): Attributes | undefined {
    return (this.#real() as { attributes?: Attributes }).attributes;
  }

  spanContext(): SpanContext {
    return this.#real().spanContext();
  }
  isRecording(): boolean {
    return this.#real().isRecording();
  }
  setAttribute(...args: Parameters<Span["setAttribute"]>): this {
    this.#real().setAttribute(...args);
    return this;
  }
  setAttributes(...args: Parameters<Span["setAttributes"]>): this {
    this.#real().setAttributes(...args);
    return this;
  }
  addEvent(...args: Parameters<Span["addEvent"]>): this {
    this.#real().addEvent(...args);
    return this;
  }
  addLink(...args: Parameters<Span["addLink"]>): this {
    this.#real().addLink(...args);
    return this;
  }
  addLinks(...args: Parameters<Span["addLinks"]>): this {
    this.#real().addLinks(...args);
    return this;
  }
  setStatus(...args: Parameters<Span["setStatus"]>): this {
    this.#real().setStatus(...args);
    return this;
  }
  updateName(...args: Parameters<Span["updateName"]>): this {
    this.#real().updateName(...args);
    return this;
  }
  recordException(...args: Parameters<Span["recordException"]>): void {
    this.#real().recordException(...args);
  }
  end(...args: Parameters<Span["end"]>): void {
    this.#real().end(...args);
  }
}
