// Level 2 method wrappers (architecture §4.3), ported from the P0-S6 reference wrapper
// (`spikes/p0-s6/src/wrap.ts`, strategy "own").
//
// Imports `@opentelemetry/api` only (AGENTS.md rule 5). Everything that is Nestrix's own work is
// guarded (rule 1): the method runs exactly once, and its result or error reaches the caller
// unchanged. A wrapper belongs to a per-class plan; while the plan is off it calls straight through.
import "reflect-metadata";
import { EventEmitter } from "node:events";
import {
  type Attributes,
  type Context,
  context,
  type Span,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import { setActiveSpan } from "../context/active-span.js";
import { diagnostics } from "../diagnostics.js";
import {
  markLocalRoot,
  recordExceptionEvent,
  withLocalRoot,
} from "../errors/exception.js";
import { flatString } from "../flat-string.js";
import { handlerCalled } from "../http/handled.js";
import { localRootNoted } from "../local-root.js";
import { SUPPRESS_TRACING_KEY } from "../outbound/rules.js";
import { shareAttributes } from "../shared-attributes.js";
import { isTailRecording } from "../tail-sampling.js";
import {
  endNestrixSpan,
  hasIds,
  noteSkippedSpan,
  reserveSpan,
  startNestrixSpan,
} from "../trace-limit.js";
import type { EntryKind } from "./classify.js";
import { LazySpan, undecidedTraceOf } from "./lazy-span.js";
import { type OutboxDelivery, outboxDelivery } from "./outbox.js";
import type { MethodClassKind } from "./sink.js";
import { getMethodCallSink, type MethodCallSink } from "./sink.js";

/** Any callable, called with `Reflect.apply(fn, receiver, args)`. */
// biome-ignore lint/suspicious/noExplicitAny: any callable, whatever its receiver and parameters
export type Fn = (this: any, ...args: any[]) => any;

const TRACER_NAME = "@nestrix-js/nestjs";

/** The class-level switch every wrapper of a class reads at call time. */
export interface PlanSwitch {
  readonly className: string;
  readonly kind: MethodClassKind;
  /** Read on every call. `false`: the wrapper calls straight through and reports nothing. */
  on: boolean;
  /** `methods: 'entry'`: only calls that start work of their own get a span (D-139). */
  entriesOnly: boolean;
  /** Its HTTP handlers tell the request that it reached them (http/handlers.ts). */
  handlers: boolean;
  /** `methods.minDurationMs`; `0`: every call gets a span. */
  minDurationMs: number;
}

/** Names never wrapped: lifecycle hooks and conversions. */
export const SKIPPED_METHOD_NAMES: ReadonlySet<string> = new Set([
  "constructor",
  "onModuleInit",
  "onApplicationBootstrap",
  "onModuleDestroy",
  "beforeApplicationShutdown",
  "onApplicationShutdown",
  "toString",
  "toJSON",
  "valueOf",
]);

/**
 * Prototypes where the method walk stops besides built-ins: `EventEmitter.prototype` is JavaScript,
 * not native code, so without this `on`, `emit` and `listenerCount` of an emitter subclass would be
 * wrapped (P0-S6 Q4).
 */
const STOP_AT: ReadonlySet<object> = new Set([EventEmitter.prototype]);

const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
const AsyncGeneratorFunction = Object.getPrototypeOf(
  async function* () {},
).constructor;

function isNativeFunction(fn: unknown): boolean {
  try {
    return (
      typeof fn === "function" &&
      /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(fn))
    );
  } catch {
    return true;
  }
}

/**
 * Prototype methods from `proto` up to (excluding) `Object.prototype`, any built-in prototype (its
 * constructor is native code) and `STOP_AT`. Accessors, generators, async generators and the names in
 * `SKIPPED_METHOD_NAMES` are left out. Reads descriptors only, so no getter runs.
 */
export function listMethods(proto: object): Array<[string, Fn]> {
  const seen = new Set<string>();
  const out: Array<[string, Fn]> = [];
  for (
    let p: object | null = proto;
    p && p !== Object.prototype && p !== Function.prototype && !STOP_AT.has(p);
    p = Object.getPrototypeOf(p)
  ) {
    const ctor = Object.getOwnPropertyDescriptor(p, "constructor")?.value;
    if (isNativeFunction(ctor)) break;
    for (const name of Object.getOwnPropertyNames(p)) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (SKIPPED_METHOD_NAMES.has(name)) continue;
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (!d || d.get || d.set || typeof d.value !== "function") continue;
      const fn = d.value as Fn;
      // A class or an ordinary function expression stored on the prototype (`proto.Item = Item`)
      // may be used with `new`; concise and async methods have no own `prototype`.
      if (Object.hasOwn(fn, "prototype")) continue;
      if (
        fn instanceof GeneratorFunction ||
        fn instanceof AsyncGeneratorFunction ||
        WRAPPERS.has(fn)
      )
        continue;
      out.push([name, fn]);
    }
  }
  return out;
}

const SKIP_OWN_KEYS: ReadonlySet<PropertyKey> = new Set([
  "length",
  "name",
  "prototype",
  "arguments",
  "caller",
]);

/**
 * Copies every own reflect-metadata key, every other own property, then `name` and `length` from
 * `from` to `to` (D-34). Throws if the metadata copy is incomplete, so a wrapper that lost metadata
 * (a method guard that would silently stop applying) is never installed.
 */
export function copyFunctionShape(from: Fn, to: Fn): void {
  for (const key of Reflect.getOwnMetadataKeys(from)) {
    Reflect.defineMetadata(key, Reflect.getOwnMetadata(key, from), to);
  }
  if (
    Reflect.getOwnMetadataKeys(to).length !==
    Reflect.getOwnMetadataKeys(from).length
  ) {
    throw new Error("metadata copy incomplete");
  }
  for (const key of Reflect.ownKeys(from)) {
    if (SKIP_OWN_KEYS.has(key)) continue;
    const d = Object.getOwnPropertyDescriptor(from, key);
    if (d) Object.defineProperty(to, key, d);
  }
  for (const key of ["name", "length"] as const) {
    const d = Object.getOwnPropertyDescriptor(from, key);
    if (d) Object.defineProperty(to, key, d);
  }
}

const WRAPPERS = new WeakSet<object>();

/** Whether `fn` is a level 2 wrapper. */
export function isWrapper(fn: unknown): boolean {
  return typeof fn === "function" && WRAPPERS.has(fn);
}

// Captured at load so a later patch of `Promise.prototype.then`, or an own `then` on a promise,
// cannot reach Nestrix's own code (as in `span.ts`).
const promiseThen = Promise.prototype.then;

function isNativePromise(value: unknown): value is Promise<unknown> {
  try {
    return (
      value !== null &&
      typeof value === "object" &&
      Object.getPrototypeOf(value) === Promise.prototype
    );
  } catch {
    return false;
  }
}

function endSpan(span: Span): void {
  try {
    if (span instanceof LazySpan) span.finish();
    else endNestrixSpan(span);
  } catch (error) {
    diagnostics.countFailure("methods.span-end", error);
  }
}

/**
 * Records `error` and sets error status, each guarded on its own so a recording that fails still
 * leaves the span failed. `entry`: a job's or scheduled tick's method failed, which is never an
 * expected answer, whatever the exception's status (D-94).
 */
function failSpan(span: Span, error: unknown, entry = false): void {
  try {
    // Marked propagated when a deeper span already recorded the same error (D-93).
    recordExceptionEvent(span, error, entry ? { expected: false } : undefined);
  } catch (e) {
    diagnostics.countFailure("methods.span-status", e);
  }
  try {
    span.setStatus({ code: SpanStatusCode.ERROR });
  } catch (e) {
    diagnostics.countFailure("methods.span-status", e);
  }
  endSpan(span);
}

function report(
  sink: MethodCallSink | undefined,
  plan: PlanSwitch,
  method: string,
  t0: number,
  error: boolean,
): void {
  if (!sink) return;
  try {
    sink.record(
      plan.className,
      plan.kind,
      method,
      performance.now() - t0,
      error,
    );
  } catch (e) {
    diagnostics.countFailure("methods.sink", e);
  }
}

/**
 * Whether to skip the span: `sc`, the active one, is a valid span context without the SAMPLED
 * flag (an unsampled trace). `isRecording()` is not the test: in SDK 3 it is false once a sampled
 * parent ends, which would drop spans for work that outlives the request (architecture §4.3).
 * A trace still recorded for the tail decision (D-100) has flags `00` but is not skipped.
 */
function underUnsampledParent(sc: SpanContext | undefined): boolean {
  return (
    hasIds(sc) &&
    (sc.traceFlags & TraceFlags.SAMPLED) === 0 &&
    !isTailRecording(sc.traceId)
  );
}

/**
 * What a wrapper knows of its method. The functions below are shared by every wrapper and take this:
 * with functions of their own per method, an app with hundreds of methods calls hundreds of different
 * functions from one place, which V8 cannot make fast.
 */
interface Wrapped {
  readonly plan: PlanSwitch;
  readonly proto: object;
  readonly method: string;
  readonly original: Fn;
  readonly entry: EntryKind | undefined;
  readonly handler: boolean;
  readonly spanName: string;
  readonly attributes: Attributes;
}

/**
 * The method the prototype holds at call time, so a `vi.spyOn(Class.prototype, m)` after decoration
 * applies.
 */
function target({ proto, method, original }: Wrapped): Fn {
  try {
    const f = (proto as Record<string, unknown>)[method];
    if (f === original) return original;
    if (typeof f === "function" && !WRAPPERS.has(f)) return f as Fn;
  } catch (error) {
    diagnostics.countFailure("methods.lookup", error);
  }
  return original;
}

/** No span: calls the method, reporting to the sink when one is installed. */
function untraced(
  wrapped: Wrapped,
  fn: Fn,
  self: unknown,
  args: unknown[],
  sink: MethodCallSink | undefined,
  t0: number,
): unknown {
  if (!sink) return Reflect.apply(fn, self, args);
  const { plan, method } = wrapped;
  let result: unknown;
  try {
    result = Reflect.apply(fn, self, args);
  } catch (error) {
    report(sink, plan, method, t0, true);
    throw error;
  }
  if (isNativePromise(result)) {
    try {
      return Reflect.apply(promiseThen, result, [
        (value: unknown) => {
          report(sink, plan, method, t0, false);
          return value;
        },
        (error: unknown) => {
          report(sink, plan, method, t0, true);
          throw error;
        },
      ]);
    } catch (error) {
      diagnostics.countFailure("methods.promise", error);
      return result;
    }
  }
  report(sink, plan, method, t0, false);
  return result;
}

/** Whether the call starts work of its own: a tick, a job, or a message the outbox delivers. */
function isEntry({ entry }: Wrapped, args: unknown[]): boolean {
  if (entry !== "message") return entry !== undefined;
  try {
    return outboxDelivery(args[1]) !== undefined;
  } catch {
    return true; // `invoke` reads it again, and counts the failure
  }
}

function invoke(wrapped: Wrapped, self: unknown, args: unknown[]): unknown {
  const { plan, method, spanName, attributes } = wrapped;
  const fn = target(wrapped);
  if (wrapped.handler && plan.handlers) handlerCalled(spanName);
  if (!plan.on || (plan.entriesOnly && !isEntry(wrapped, args))) {
    return Reflect.apply(fn, self, args);
  }

  let sink: MethodCallSink | undefined;
  let t0 = 0;
  let span: Span | undefined;
  let ctx: Context | undefined;
  let entry = wrapped.entry;
  try {
    sink = getMethodCallSink();
    if (sink) t0 = performance.now();
    const active = context.active();
    let delivery: OutboxDelivery | undefined;
    if (entry === "message") {
      // Called by the application instead of the outbox: an ordinary method call (D-133).
      entry = undefined;
      delivery = outboxDelivery(args[1]);
      if (delivery) entry = "message";
    }
    // D-119, D-120: a caller's span that has not started is inside a recorded trace, and asking for
    // its context would start it.
    // Suppressed tracing gets no span whatever happens, so no stand-in either.
    const canWait =
      entry === undefined && active.getValue(SUPPRESS_TRACING_KEY) !== true;
    const caller = canWait ? trace.getSpan(active) : undefined;
    const inPending = caller instanceof LazySpan && caller.pending;
    const sc = inPending ? undefined : trace.getSpanContext(active);
    let undecided: string | undefined;
    if (inPending) undecided = caller.undecidedTrace;
    else if (canWait) undecided = undecidedTraceOf(sc);
    if (entry === "scheduled") {
      // A scheduled tick always starts its own trace, linked to whatever was active (D-62): a
      // timer callback can inherit the context of whatever registered it.
      span = startNestrixSpan(
        trace.getTracer(TRACER_NAME),
        spanName,
        {
          kind: SpanKind.INTERNAL,
          attributes,
          root: true,
          links: hasIds(sc) ? [{ context: sc }] : undefined,
        },
        active,
      );
    } else if (delivery) {
      // Its own trace too (D-133). Not linked: the relay runs in the context it was started in,
      // which has nothing to do with the message.
      span = startNestrixSpan(
        trace.getTracer(TRACER_NAME),
        delivery.name,
        {
          kind: SpanKind.CONSUMER,
          attributes: { ...attributes, ...delivery.attributes },
          root: true,
        },
        active,
      );
    } else if (
      !inPending &&
      underUnsampledParent(sc) &&
      // After that the call may be late, and a trace of its own (D-146): the tracer decides.
      localRootNoted(trace.getSpan(active))?.ended !== true
    ) {
      // No span; if the parent was dropped by maxSpansPerTrace, count this one too (D-78).
      noteSkippedSpan(active, SpanKind.INTERNAL, attributes);
    } else if (
      (inPending ||
        undecided !== undefined ||
        (plan.minDurationMs > 0 &&
          canWait &&
          hasIds(sc) &&
          sc.isRemote !== true)) &&
      // At the limit the call goes to the sampler, which counts it as dropped.
      (undecided === undefined ||
        plan.minDurationMs > 0 ||
        reserveSpan(undecided))
    ) {
      // The first span of the trace in this process is never left out, so not under a remote one.
      span = new LazySpan(
        TRACER_NAME,
        spanName,
        SpanKind.INTERNAL,
        attributes,
        active,
        plan.minDurationMs,
        undecided,
        inPending ? caller : undefined,
      );
    } else if (
      entry === "job" ||
      hasIds(inPending ? trace.getSpanContext(active) : sc)
    ) {
      // Ordinary methods: a child of the active span; with no valid active span they get none
      // (D-67). BullMQ `process` starts a root when there is none (D-62).
      span = startNestrixSpan(
        trace.getTracer(TRACER_NAME),
        spanName,
        { kind: SpanKind.INTERNAL, attributes },
        active,
      );
    }
    // A job's or scheduled tick's root is where `recordError` writes (D-93).
    if (span) {
      const withSpan = setActiveSpan(active, span);
      if (entry === "scheduled" || delivery)
        ctx = markLocalRoot(withSpan, span);
      else if (span instanceof LazySpan) ctx = withSpan;
      else ctx = withLocalRoot(active, span, withSpan);
    }
  } catch (error) {
    diagnostics.countFailure("methods.start-span", error);
    if (span) endSpan(span);
    span = undefined;
    ctx = undefined;
  }
  if (!span || !ctx) return untraced(wrapped, fn, self, args, sink, t0);

  // 0: not entered, 1: returned, 2: threw. The method's own throw is captured and rethrown below,
  // so a failure of the context manager can be told apart from a failure of the method.
  let state = 0;
  let result: unknown;
  let thrown: unknown;
  try {
    context.with(ctx, () => {
      try {
        result = Reflect.apply(fn, self, args);
        state = 1;
      } catch (error) {
        thrown = error;
        state = 2;
      }
    });
  } catch (error) {
    diagnostics.countFailure("methods.context", error);
  }
  if (state === 0) {
    // The context manager failed before running the method: run it once, untraced.
    endSpan(span);
    return untraced(wrapped, fn, self, args, sink, t0);
  }
  if (state === 2) {
    failSpan(span, thrown, entry !== undefined);
    report(sink, plan, method, t0, true);
    throw thrown;
  }
  // Only plain native promises are followed. A Promise subclass may be lazy or carry its own API;
  // other thenables and Observables are returned untouched and the span ends now (§4.3).
  if (isNativePromise(result)) {
    const s = span;
    try {
      return Reflect.apply(promiseThen, result, [
        (value: unknown) => {
          endSpan(s);
          report(sink, plan, method, t0, false);
          return value;
        },
        (error: unknown) => {
          failSpan(s, error, entry !== undefined);
          report(sink, plan, method, t0, true);
          throw error;
        },
      ]);
    } catch (error) {
      diagnostics.countFailure("methods.promise", error);
      endSpan(s);
      report(sink, plan, method, t0, false);
      return result;
    }
  }
  endSpan(span);
  report(sink, plan, method, t0, false);
  return result;
}

/**
 * Builds the wrapper for one method of a class. The wrapper is a concise method, like the
 * original, so it has no `prototype` and is not constructible.
 */
export function makeWrapper(
  plan: PlanSwitch,
  proto: object,
  method: string,
  original: Fn,
  entry: EntryKind | undefined,
  handler: boolean,
): Fn {
  const spanName = flatString(`${plan.className}.${method}`);
  const attributes: Attributes = {
    "code.function.name": spanName,
    "nestrix.class": plan.className,
    "nestrix.method": method,
    "nestrix.component": plan.kind,
  };
  // An outbox handler gets it per delivery: the application may call it as an ordinary method.
  if (entry && entry !== "message") attributes["nestrix.entry"] = entry;
  const of: Wrapped = {
    plan,
    proto,
    method,
    original,
    entry,
    handler,
    spanName,
    // Frozen: every span of the method shares it instead of copying it (otel/tracer.ts).
    attributes: shareAttributes(attributes),
  };
  const wrapped = {
    wrapped(this: unknown, ...args: unknown[]): unknown {
      return invoke(of, this, args);
    },
  }.wrapped;
  WRAPPERS.add(wrapped);
  return wrapped;
}
