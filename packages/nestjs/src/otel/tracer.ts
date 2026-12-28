/**
 * The tracer and span of a Nestrix-owned provider (D-138): what `@opentelemetry/sdk-trace` 3.1.1
 * does in `Tracer.mjs` and `Span.mjs`, with its default limits, for every caller of the API. The
 * SDK's copies and checks each span's attributes twice, checks every digit of its parent's ids,
 * and reads the clock and allocates more than a method call needs: about half of what Nestrix added
 * to a request. `tracer.test.ts` runs both side by side.
 *
 * The provider, the processors and the exporter are the SDK's as before.
 */
import { randomFillSync } from "node:crypto";
import {
  type Span as ApiSpan,
  type Attributes,
  type AttributeValue,
  type Context,
  context,
  diag,
  type Exception,
  type HrTime,
  INVALID_SPAN_CONTEXT,
  type Link,
  SamplingDecision,
  type SpanContext,
  SpanKind,
  type SpanOptions,
  type SpanStatus,
  SpanStatusCode,
  type TimeInput,
  TraceFlags,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import {
  cleanAttributes,
  cleanSimpleAttributes,
  hrTime,
  hrTimeDuration,
  isTimeInput,
  isTimeInputHrTime,
  isTracingSuppressed,
  millisToHrTime,
} from "@opentelemetry/core";
import type {
  ReadableSpan,
  Sampler,
  SpanProcessor,
  TimedEvent,
} from "@opentelemetry/sdk-trace";
import {
  ATTR_EXCEPTION_MESSAGE,
  ATTR_EXCEPTION_STACKTRACE,
  ATTR_EXCEPTION_TYPE,
} from "@opentelemetry/semantic-conventions";
import { setActiveSpan } from "../context/active-span.js";
import { type LocalRoot, localRootNoted } from "../local-root.js";
import { hasIds } from "../trace-limit.js";
import { copySpan } from "./queue-losses.js";

/** The SDK's default for attributes, events and links, and for the attributes of each of those. */
const COUNT_LIMIT = 128;
const LIMITS = {
  attributeCountLimit: COUNT_LIMIT,
  attributeValueLengthLimit: Number.POSITIVE_INFINITY,
};

const NOT_ENDED: HrTime = [0, 0];

/** What starts this long after its trace's local root ended is a trace of its own (D-146). */
const LATE_SECONDS = 10;

const random = Buffer.allocUnsafeSlow(4096);
let digits = "";
let used = 0;

/** `length` random hex digits, cut from 8,192 made at once. */
function randomHex(length: number): string {
  if (used + length > digits.length) {
    digits = randomFillSync(random).toString("hex");
    used = 0;
  }
  used += length;
  return digits.slice(used - length, used);
}

const isPlain = (value: unknown): boolean =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

/** A list of texts, as a header is: the SDK takes it as it is, in a copy. */
const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Whether the values `countPlain` last went through had a list, which must be copied. */
let hasList = false;

/** How many attributes `values` has when the SDK would take them all as they are, else -1. */
function countPlain(values: Attributes | null | undefined): number {
  let count = 0;
  hasList = false;
  if (typeof values !== "object" || values === null) return -1;
  for (const key in values) {
    const value = values[key];
    if (key === "") return -1;
    if (!isPlain(value)) {
      if (!isTexts(value)) return -1;
      hasList = true;
    }
    count++;
  }
  return count <= COUNT_LIMIT ? count : -1;
}

export interface TracerParts {
  readonly resource: ReadableSpan["resource"];
  /** Nestrix's own: it adds no attributes and no trace state. */
  readonly sampler: Sampler;
  /** Each guarded: none throws. */
  readonly processors: readonly SpanProcessor[];
}

class RecordedSpan implements ApiSpan, ReadableSpan {
  // Plain fields, not `#private` ones: a kept span is read through `Object.create(span)`
  // (tail-sampling.ts).
  name: string;
  readonly kind: SpanKind;
  readonly parentSpanContext: SpanContext | undefined;
  readonly localRoot: LocalRoot;
  links: Link[] = [];
  events: TimedEvent[] = [];
  status: SpanStatus = { code: SpanStatusCode.UNSET };
  readonly startTime: HrTime;
  endTime = NOT_ENDED;
  ended = false;
  droppedAttributesCount = 0;
  droppedEventsCount = 0;
  droppedLinksCount = 0;
  private readonly tracer: NestrixTracer;
  private readonly context: SpanContext;
  private values: Attributes;
  private attributesCount: number;
  /** `values` belongs to the caller, who froze it. */
  private shared: boolean;
  /** The monotonic clock at the start; `undefined` when the caller gave the start time. */
  private readonly t0: number | undefined;

  constructor(
    tracer: NestrixTracer,
    name: string,
    kind: SpanKind,
    spanContext: SpanContext,
    parent: SpanContext | undefined,
    localRoot: LocalRoot | undefined,
    attributes: Attributes | null | undefined,
    links: Link[] | null | undefined,
    startTime: TimeInput | null | undefined,
  ) {
    this.tracer = tracer;
    this.name = name;
    this.kind = kind;
    this.context = spanContext;
    this.parentSpanContext = parent;
    this.localRoot = localRoot ?? this;
    this.t0 = startTime == null ? performance.now() : undefined;
    this.startTime = timeOf(startTime) ?? millisToHrTime(Date.now());
    const count = countPlain(attributes);
    if (!attributes || count < 0) {
      const clean = cleanAttributes(attributes ?? undefined, LIMITS);
      this.values = clean.attributes ?? {};
      this.droppedAttributesCount = clean.droppedAttributesCount ?? 0;
      this.attributesCount = Object.keys(this.values).length;
      this.shared = false;
    } else {
      const lists = hasList;
      this.shared = !lists && Object.isFrozen(attributes);
      this.values = this.shared ? attributes : { ...attributes };
      this.attributesCount = count;
      if (lists) {
        for (const key in this.values) {
          const value = this.values[key];
          if (isTexts(value)) this.values[key] = value.slice();
        }
      }
    }
    if (links != null) this.addLinks(links);
  }

  /** While the span runs, the app may write to what it gets here, as it could with the SDK's. */
  get attributes(): Attributes {
    return this.ended ? this.values : this.ownValues();
  }

  private ownValues(): Attributes {
    if (this.shared) {
      this.values = { ...this.values };
      this.shared = false;
    }
    return this.values;
  }

  get resource(): ReadableSpan["resource"] {
    return this.tracer.parts.resource;
  }

  get instrumentationScope(): ReadableSpan["instrumentationScope"] {
    return this.tracer.instrumentationScope;
  }

  get duration(): HrTime {
    return this.endTime === NOT_ENDED
      ? [-1, -1]
      : hrTimeDuration(this.startTime, this.endTime);
  }

  spanContext(): SpanContext {
    return this.context;
  }

  isRecording(): boolean {
    return !this.ended;
  }

  setAttribute(key: string, value: AttributeValue | undefined): this {
    if (value === undefined || this.isOver()) return this;
    let own: unknown = value;
    if (key === "" || !isPlain(value)) {
      // Copied, or refused with the SDK's own warning.
      own =
        key !== "" && isTexts(value)
          ? value.slice()
          : cleanAttributes({ [key]: value }, LIMITS).attributes?.[key];
      if (own === undefined) return this;
    }
    if (!Object.hasOwn(this.values, key)) {
      if (this.attributesCount >= COUNT_LIMIT) {
        if (this.droppedAttributesCount++ === 0) {
          diag.warn("Dropping extra attributes.");
        }
        return this;
      }
      this.attributesCount++;
    }
    this.ownValues()[key] = own as AttributeValue;
    return this;
  }

  setAttributes(attributes: Attributes): this {
    for (const key in attributes) {
      if (Object.hasOwn(attributes, key)) {
        this.setAttribute(key, attributes[key]);
      }
    }
    return this;
  }

  addEvent(
    name: string,
    attributesOrTime?: Attributes | TimeInput,
    time?: TimeInput,
  ): this {
    if (this.isOver()) return this;
    let attributes = attributesOrTime as Attributes | undefined;
    let at = time;
    if (isTimeInput(attributesOrTime)) {
      if (!isTimeInput(time)) at = attributesOrTime;
      attributes = undefined;
    }
    if (this.events.length >= COUNT_LIMIT) {
      this.events.shift();
      this.droppedEventsCount++;
    }
    this.events.push({
      name,
      time: this.time(at),
      ...cleanSimpleAttributes(attributes, LIMITS),
    });
    return this;
  }

  addLink(link: Link): this {
    if (this.isOver()) return this;
    if (this.links.length >= COUNT_LIMIT) {
      this.links.shift();
      this.droppedLinksCount++;
    }
    this.links.push({
      context: link.context,
      ...cleanAttributes(link.attributes, LIMITS),
    });
    return this;
  }

  addLinks(links: Link[]): this {
    for (const link of links) this.addLink(link);
    return this;
  }

  setStatus(status: SpanStatus): this {
    if (
      this.isOver() ||
      status.code === SpanStatusCode.UNSET ||
      this.status.code === SpanStatusCode.OK
    ) {
      return this;
    }
    const next: SpanStatus = { code: status.code };
    if (status.code === SpanStatusCode.ERROR) {
      if (typeof status.message === "string") next.message = status.message;
      else if (status.message != null) {
        diag.warn(
          `Dropping invalid status.message of type '${typeof status.message}', expected 'string'`,
        );
      }
    }
    this.status = next;
    return this;
  }

  updateName(name: string): this {
    if (!this.isOver()) this.name = name;
    return this;
  }

  recordException(exception: Exception, time?: TimeInput): void {
    const attributes: Attributes = {};
    if (typeof exception === "string") {
      attributes[ATTR_EXCEPTION_MESSAGE] = exception;
    } else if (exception) {
      const type = exception.code ? exception.code.toString() : exception.name;
      if (type) attributes[ATTR_EXCEPTION_TYPE] = type;
      if (exception.message) {
        attributes[ATTR_EXCEPTION_MESSAGE] = exception.message;
      }
      if (exception.stack) {
        attributes[ATTR_EXCEPTION_STACKTRACE] = exception.stack;
      }
    }
    if (attributes[ATTR_EXCEPTION_TYPE] || attributes[ATTR_EXCEPTION_MESSAGE]) {
      this.addEvent("exception", attributes, time);
    } else diag.warn(`Failed to record an exception ${exception}`);
  }

  end(endTime?: TimeInput): void {
    if (this.isOver()) return;
    this.endTime = this.time(endTime);
    if (this.duration[0] < 0) {
      diag.warn(
        "Inconsistent start and end time, startTime > endTime. Setting span duration to 0ms.",
        this.startTime,
        this.endTime,
      );
      this.endTime = [...this.startTime];
    }
    const { processors } = this.tracer.parts;
    for (const processor of processors) processor.onEnding?.(this);
    this.ended = true;
    for (const processor of processors) processor.onEnd(this);
  }

  /** As the SDK: from the monotonic clock, unless the caller gave the start time. */
  private time(given: TimeInput | null | undefined): HrTime {
    const time = timeOf(given);
    if (time !== undefined) return time;
    if (this.t0 === undefined) return millisToHrTime(Date.now());
    const [seconds, nanos] = this.startTime;
    const now = nanos + Math.round((performance.now() - this.t0) * 1e6);
    return now < 1e9
      ? [seconds, now]
      : [seconds + Math.floor(now / 1e9), now % 1e9];
  }

  private isOver(): boolean {
    if (this.ended) {
      const { traceId, spanId } = this.context;
      diag.warn(
        `Cannot execute the operation on ended Span {traceId: ${traceId}, spanId: ${spanId}}`,
      );
    }
    return this.ended;
  }

  /** `console.log(span)`: the span, without the tracer behind it. */
  [Symbol.for("nodejs.util.inspect.custom")](): object {
    const { resource, ...fields } = copySpan(this);
    return { ...fields, spanContext: this.context };
  }
}

/**
 * As in the SDK, a number up to `performance.now()` counts from the process's start, and what is no
 * time at all (`undefined` here) stands for now.
 */
function timeOf(given: TimeInput | null | undefined): HrTime | undefined {
  if (given == null) return undefined;
  if (isTimeInputHrTime(given)) return given;
  if (given instanceof Date) return millisToHrTime(given.getTime());
  if (typeof given !== "number") return undefined;
  const now = performance.now();
  // Corrected for how far the two clocks have drifted apart since the process started.
  return given <= now
    ? hrTime(given + Date.now() - now - performance.timeOrigin)
    : millisToHrTime(given);
}

/** Whether a span with this start time starts long after `root` ended. No clock while it runs. */
function isLate(
  root: LocalRoot | undefined,
  startTime: TimeInput | null | undefined,
): boolean {
  if (root === undefined || !root.ended) return false;
  const start = timeOf(startTime) ?? millisToHrTime(Date.now());
  return hrTimeDuration(root.endTime, start)[0] >= LATE_SECONDS;
}

/** A span that records nothing. It still notes its local root, and when it ends if it is one. */
function unrecorded(
  spanContext: SpanContext,
  localRoot: LocalRoot | undefined,
): ApiSpan {
  const span = trace.wrapSpanContext(spanContext);
  if (localRoot !== undefined) return Object.assign(span, { localRoot });
  const own = { ended: false, endTime: NOT_ENDED };
  span.end = (endTime) => {
    if (own.ended) return;
    own.ended = true;
    own.endTime = timeOf(endTime) ?? millisToHrTime(Date.now());
  };
  return Object.assign(span, { localRoot: own });
}

export class NestrixTracer implements Tracer {
  readonly instrumentationScope: ReadableSpan["instrumentationScope"];
  readonly parts: TracerParts;

  constructor(
    instrumentationScope: ReadableSpan["instrumentationScope"],
    parts: TracerParts,
  ) {
    this.instrumentationScope = instrumentationScope;
    this.parts = parts;
  }

  startSpan(
    name: string,
    options: SpanOptions = {},
    ctx: Context = context.active(),
  ): ApiSpan {
    if (isTracingSuppressed(ctx)) {
      return trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    }
    const from = options.root ? trace.deleteSpan(ctx) : ctx;
    const above = trace.getSpan(from);
    const active = above?.spanContext();
    // A running span's ids were made or checked before; any other context is checked whole.
    const parent =
      hasIds(active) &&
      ((!active.isRemote && above?.isRecording()) ||
        trace.isSpanContextValid(active))
        ? active
        : undefined;
    // A remote parent notes no local root: the span is the first of its trace here.
    const localRoot = parent === undefined ? undefined : localRootNoted(above);
    if (parent !== undefined && isLate(localRoot, options.startTime)) {
      const links = [...(options.links ?? []), { context: parent }];
      return this.startSpan(name, { ...options, root: true, links }, ctx);
    }
    const traceId = parent === undefined ? randomHex(32) : parent.traceId;
    const kind = options.kind ?? SpanKind.INTERNAL;
    const { sampler, processors } = this.parts;
    const { decision } = sampler.shouldSample(
      from,
      traceId,
      name,
      kind,
      options.attributes ?? {},
      options.links ?? [],
    );
    const spanContext: SpanContext = {
      traceId,
      spanId: randomHex(16),
      traceFlags:
        decision === SamplingDecision.RECORD_AND_SAMPLED
          ? TraceFlags.SAMPLED
          : TraceFlags.NONE,
      traceState: parent?.traceState,
    };
    if (decision === SamplingDecision.NOT_RECORD) {
      return unrecorded(spanContext, localRoot);
    }
    const span = new RecordedSpan(
      this,
      name,
      kind,
      spanContext,
      parent,
      localRoot,
      options.attributes,
      options.links,
      options.startTime,
    );
    for (const processor of processors) processor.onStart(span, from);
    return span;
  }

  startActiveSpan<F extends (span: ApiSpan) => unknown>(
    name: string,
    ...rest: [F] | [SpanOptions, F] | [SpanOptions, Context, F]
  ): ReturnType<F> {
    const fn = rest.at(-1) as F;
    const options = rest.length > 1 ? (rest[0] as SpanOptions) : undefined;
    const given =
      rest.length > 2 ? (rest[1] as Context | undefined) : undefined;
    const parent = given ?? context.active();
    const span = this.startSpan(name, options, parent);
    return context.with(
      setActiveSpan(parent, span),
      fn as (span: ApiSpan) => ReturnType<F>,
      undefined,
      span,
    );
  }
}
