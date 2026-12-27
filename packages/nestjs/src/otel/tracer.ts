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
import { hasIds } from "../trace-limit.js";
import { copySpan } from "./queue-losses.js";

/** The SDK's default for attributes, events and links, and for the attributes of each of those. */
const COUNT_LIMIT = 128;
const LIMITS = {
  attributeCountLimit: COUNT_LIMIT,
  attributeValueLengthLimit: Number.POSITIVE_INFINITY,
};

// Shared until a span has its own: most have neither events nor links, and end unset.
const NO_EVENTS: TimedEvent[] = [];
const NO_LINKS: Link[] = [];
const UNSET: SpanStatus = Object.freeze({ code: SpanStatusCode.UNSET });
const NOT_ENDED: HrTime = [0, 0];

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
function countPlain(values: Attributes): number {
  let count = 0;
  hasList = false;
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
  attributes: Attributes;
  links = NO_LINKS;
  events = NO_EVENTS;
  status = UNSET;
  readonly startTime: HrTime;
  endTime = NOT_ENDED;
  ended = false;
  droppedAttributesCount = 0;
  droppedEventsCount = 0;
  droppedLinksCount = 0;
  private readonly tracer: NestrixTracer;
  private readonly context: SpanContext;
  private attributesCount: number;
  /** `attributes` belongs to the caller, who froze it. */
  private shared: boolean;
  /** The monotonic clock at the start; `undefined` when the caller gave the start time. */
  private readonly t0: number | undefined;

  constructor(
    tracer: NestrixTracer,
    name: string,
    kind: SpanKind,
    spanContext: SpanContext,
    parent: SpanContext | undefined,
    attributes: Attributes | undefined,
    links: Link[] | undefined,
    startTime: TimeInput | undefined,
  ) {
    this.tracer = tracer;
    this.name = name;
    this.kind = kind;
    this.context = spanContext;
    this.parentSpanContext = parent;
    if (startTime == null) {
      this.t0 = performance.now();
      this.startTime = millisToHrTime(Date.now());
    } else {
      this.t0 = undefined;
      this.startTime = timeOf(startTime);
    }
    const count = attributes === undefined ? 0 : countPlain(attributes);
    if (attributes === undefined || count < 0) {
      const clean = cleanAttributes(attributes, LIMITS);
      this.attributes = clean.attributes ?? {};
      this.droppedAttributesCount = clean.droppedAttributesCount ?? 0;
      this.attributesCount = Object.keys(this.attributes).length;
      this.shared = false;
    } else {
      const lists = hasList;
      this.shared = !lists && Object.isFrozen(attributes);
      this.attributes = this.shared ? attributes : { ...attributes };
      this.attributesCount = count;
      if (lists) {
        for (const key in this.attributes) {
          const value = this.attributes[key];
          if (isTexts(value)) this.attributes[key] = value.slice();
        }
      }
    }
    if (links !== undefined) this.addLinks(links);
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
    if (!Object.hasOwn(this.attributes, key)) {
      if (this.attributesCount >= COUNT_LIMIT) {
        if (this.droppedAttributesCount++ === 0) {
          diag.warn("Dropping extra attributes.");
        }
        return this;
      }
      this.attributesCount++;
    }
    if (this.shared) {
      this.attributes = { ...this.attributes };
      this.shared = false;
    }
    this.attributes[key] = own as AttributeValue;
    return this;
  }

  setAttributes(attributes: Attributes): this {
    for (const key of Object.keys(attributes)) {
      this.setAttribute(key, attributes[key]);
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
    if (this.events === NO_EVENTS) this.events = [];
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
    if (this.links === NO_LINKS) this.links = [];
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
      const type = exception.code?.toString() || exception.name;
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
  private time(given: TimeInput | undefined): HrTime {
    if (given != null) return timeOf(given);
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

/** A number up to `performance.now()` counts from the process's start, as in the SDK. */
function timeOf(given: TimeInput): HrTime {
  if (isTimeInputHrTime(given)) return given;
  if (typeof given !== "number") return millisToHrTime(given.getTime());
  const now = performance.now();
  // Corrected for how far the two clocks have drifted apart since the process started.
  return given <= now
    ? hrTime(given + Date.now() - now - performance.timeOrigin)
    : millisToHrTime(given);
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
    const active = trace.getSpanContext(from);
    // What came over the network is checked whole; a local span's ids were made or checked before.
    const parent =
      hasIds(active) && (!active.isRemote || trace.isSpanContextValid(active))
        ? active
        : undefined;
    const traceId = parent === undefined ? randomHex(32) : parent.traceId;
    const kind = options.kind ?? SpanKind.INTERNAL;
    const { sampler, processors } = this.parts;
    const { decision } = sampler.shouldSample(
      from,
      traceId,
      name,
      kind,
      options.attributes ?? {},
      options.links ?? NO_LINKS,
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
      return trace.wrapSpanContext(spanContext);
    }
    const span = new RecordedSpan(
      this,
      name,
      kind,
      spanContext,
      parent,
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
    const parent = rest.length > 2 ? (rest[1] as Context) : context.active();
    const span = this.startSpan(name, options, parent);
    return context.with(
      setActiveSpan(parent, span),
      fn as (span: ApiSpan) => ReturnType<F>,
      undefined,
      span,
    );
  }
}
