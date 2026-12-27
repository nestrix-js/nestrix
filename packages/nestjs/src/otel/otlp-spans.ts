/**
 * Writes spans as an OTLP `ExportTraceServiceRequest` in protobuf, the bytes
 * `@opentelemetry/otlp-transformer` 0.301.1 makes from the same spans, minus the fields that hold
 * their default (a reader sees no difference). First-party because the upstream writer walks every
 * span twice and costs about four times as much (REFERENCE.md, "Cost of a request").
 *
 * In two steps (D-141): `encodeSpan` when a span has ended, `writeBatch` when a batch leaves. What
 * waits in between is bytes outside V8's heap, so the garbage collector never moves the span.
 */
import {
  type Attributes,
  type HrTime,
  type Link,
  type SpanContext,
  TraceFlags,
} from "@opentelemetry/api";
import type { ReadableSpan, TimedEvent } from "@opentelemetry/sdk-trace";
import { sharedAttributes } from "../shared-attributes.js";

/** Encoded spans share buffers of this size. */
const CHUNK_BYTES = 256 * 1024;
/** With less than this left in a chunk, the next span starts a new one. */
const SPAN_BYTES = 4 * 1024;
const TWO_32 = 2 ** 32;
const TWO_63 = 2 ** 63;

/** Where the functions below write. */
let out = Buffer.allocUnsafeSlow(0);
let at = 0;

/** Makes room for `bytes` more. */
function room(bytes: number): void {
  if (at + bytes <= out.length) return;
  const larger = Buffer.allocUnsafeSlow(
    Math.max(SPAN_BYTES, out.length * 2, at + bytes),
  );
  out.copy(larger, 0, 0, at);
  out = larger;
}

function varint(value: number): void {
  let rest = value;
  while (rest > 127) {
    out[at++] = (rest % 128) + 128;
    rest = Math.floor(rest / 128);
  }
  out[at++] = rest;
}

/** A field whose value is 0 is left out, as protobuf does. `tag` is one byte. */
function count(tag: number, value: number): void {
  if (!(value > 0)) return;
  room(12);
  out[at++] = tag;
  varint(value);
}

/** The API's types ask for a text; an app without them may have passed anything. */
function text(tag: number, given: unknown): void {
  const value = typeof given === "string" ? given : String(given ?? "");
  const { length } = value;
  room(length * 3 + 12);
  out[at++] = tag;
  if (length < 128) {
    // Short and ASCII, as nearly every name and value is: cheaper than a call into C++.
    let to = at + 1;
    let i = 0;
    for (; i < length; i++) {
      const code = value.charCodeAt(i);
      if (code > 127) break;
      out[to++] = code;
    }
    if (i === length) {
      out[at] = length;
      at = to;
      return;
    }
  }
  varint(Buffer.byteLength(value));
  at += out.write(value, at);
}

/**
 * Starts a nested message, whose length comes before it and is known after it: `reserved` bytes
 * are kept for the length. Returns what `close` takes.
 */
function open(tag: number, reserved: number): number {
  room(16);
  out[at++] = tag;
  const start = at;
  at += reserved;
  return start;
}

function close(start: number, reserved: number): void {
  const size = at - start - reserved;
  let needed = 1;
  for (let rest = size; rest > 127; rest = Math.floor(rest / 128)) needed++;
  if (needed !== reserved) {
    room(8);
    out.copyWithin(start + needed, start + reserved, at);
  }
  at = start;
  varint(size);
  at += size;
}

/** Character code to hex digit. */
const DIGITS = new Uint8Array(128);
for (let i = 0; i < 16; i++) {
  DIGITS[i.toString(16).charCodeAt(0)] = i;
  DIGITS[i.toString(16).toUpperCase().charCodeAt(0)] = i;
}

/** A trace or span id: hex text to bytes. What cannot be one is left out. */
function id(tag: number, hex: string): void {
  if (typeof hex !== "string" || hex.length % 2 !== 0) return;
  const bytes = hex.length / 2;
  room(bytes + 8);
  out[at++] = tag;
  varint(bytes);
  for (let i = 0; i < hex.length; i += 2) {
    out[at++] =
      ((DIGITS[hex.charCodeAt(i)] as number) << 4) |
      (DIGITS[hex.charCodeAt(i + 1)] as number);
  }
}

/** The trace id field written last: the spans of a trace come together. */
let lastTrace = "";
let lastTraceField = new Uint8Array(0);

function traceId(hex: string): void {
  if (hex === lastTrace) {
    room(lastTraceField.length);
    for (const byte of lastTraceField) out[at++] = byte;
    return;
  }
  const start = at;
  id(0x0a, hex);
  lastTrace = hex;
  lastTraceField = Uint8Array.prototype.slice.call(out, start, at);
}

function uint32(value: number): void {
  out[at++] = value;
  out[at++] = value >>> 8;
  out[at++] = value >>> 16;
  out[at++] = value >>> 24;
}

/** The last second written and its nanoseconds in two halves: a batch spans a few seconds. */
let second = 0;
let secondHigh = 0;
let secondLow = 0;

/** Nanoseconds since 1970 as fixed64, without a BigInt. */
function time(tag: number, [seconds, nanos]: HrTime): void {
  if (seconds !== second) {
    // 1e9 * seconds passes 2^53, so in two parts of 16 bits and the rest.
    const upper = Math.floor(seconds / 65_536) * 1e9;
    const lower = (upper % 65_536) * 65_536 + (seconds % 65_536) * 1e9;
    second = seconds;
    secondHigh = Math.floor(upper / 65_536) + Math.floor(lower / TWO_32);
    secondLow = lower % TWO_32;
  }
  const low = secondLow + nanos;
  room(16);
  out[at++] = tag;
  uint32(low % TWO_32);
  uint32(secondHigh + Math.floor(low / TWO_32));
}

/** An `AnyValue` in field 2 of a `KeyValue`, or in field 1 of an array. */
function anyValue(tag: number, value: unknown): void {
  const start = open(tag, 1);
  if (typeof value === "string") {
    text(0x0a, value);
  } else if (typeof value === "boolean") {
    out[at++] = 0x10;
    out[at++] = value ? 1 : 0;
  } else if (typeof value === "number") {
    const whole = Number.isInteger(value) && Math.abs(value) < TWO_63;
    if (whole && value >= 0) {
      out[at++] = 0x18;
      varint(value);
    } else if (whole) {
      out[at++] = 0x18;
      let rest = BigInt.asUintN(64, BigInt(value));
      for (; rest > 127n; rest >>= 7n) out[at++] = Number(rest & 127n) | 128;
      out[at++] = Number(rest);
    } else {
      out[at++] = 0x21;
      at = out.writeDoubleLE(value, at);
    }
  } else if (value instanceof Uint8Array) {
    room(value.length + 12);
    out[at++] = 0x3a;
    varint(value.length);
    out.set(value, at);
    at += value.length;
  } else if (Array.isArray(value)) {
    const list = open(0x2a, 1);
    for (const item of value) anyValue(0x0a, item);
    close(list, 1);
  } else if (typeof value === "object" && value !== null) {
    const list = open(0x32, 1);
    attributes(0x0a, value as Record<string, unknown>);
    close(list, 1);
  }
  close(start, 1);
}

function attributes(
  tag: number,
  values: Record<string, unknown>,
  filter?: AttributeFilter,
): void {
  for (const key of Object.keys(values)) {
    let value = values[key];
    if (filter !== undefined) {
      value = filter(key, value);
      if (value === undefined) continue;
    }
    const start = open(tag, 1);
    text(0x0a, key);
    anyValue(0x12, value);
    close(start, 1);
  }
}

/** What to write for an attribute of a span; `undefined`: nothing. */
export type AttributeFilter = (name: string, value: unknown) => unknown;

/** The attributes of a span; those that many spans share are written once and copied after. */
function spanAttributes(values: Attributes, filter?: AttributeFilter): void {
  const shared = sharedAttributes.get(values);
  if (shared === undefined) {
    attributes(0x4a, values, filter);
    return;
  }
  if (shared.bytes === undefined) {
    const start = at;
    attributes(0x4a, values);
    shared.bytes = Uint8Array.prototype.slice.call(out, start, at);
    return;
  }
  room(shared.bytes.length);
  out.set(shared.bytes, at);
  at += shared.bytes.length;
}

/** The W3C flags, plus "remote is known" and whether `remote`. */
const flags = (context: SpanContext, remote: boolean | undefined): number =>
  (context.traceFlags & 255) | (remote ? 768 : 256);

function writeEvent(event: TimedEvent): void {
  const start = open(0x5a, 2);
  time(0x09, event.time);
  text(0x12, event.name);
  if (event.attributes) attributes(0x1a, event.attributes);
  count(0x20, event.droppedAttributesCount ?? 0);
  close(start, 2);
}

function writeLink(link: Link): void {
  const { context } = link;
  const start = open(0x6a, 1);
  id(0x0a, context.traceId);
  id(0x12, context.spanId);
  const state = context.traceState?.serialize();
  if (state) text(0x1a, state);
  if (link.attributes) attributes(0x22, link.attributes);
  count(0x28, link.droppedAttributesCount ?? 0);
  room(8);
  out[at++] = 0x35;
  uint32(flags(context, context.isRemote));
  close(start, 1);
}

function writeSpan(span: ReadableSpan, filter?: AttributeFilter): void {
  const start = open(0x12, 2);
  const context = span.spanContext();
  const parent = span.parentSpanContext;
  traceId(context.traceId);
  id(0x12, context.spanId);
  const state = context.traceState?.serialize();
  if (state) text(0x1a, state);
  if (parent?.spanId) id(0x22, parent.spanId);
  text(0x2a, span.name);
  count(0x30, (span.kind ?? -1) + 1);
  time(0x39, span.startTime);
  time(0x41, span.endTime);
  spanAttributes(span.attributes, filter);
  count(0x50, span.droppedAttributesCount);
  for (const event of span.events) writeEvent(event);
  count(0x60, span.droppedEventsCount);
  for (const link of span.links) writeLink(link);
  count(0x70, span.droppedLinksCount);
  const { code, message } = span.status;
  if (code !== 0 || message) {
    const status = open(0x7a, 1);
    if (message) text(0x12, message);
    count(0x18, code);
    close(status, 1);
  }
  room(8);
  // Field 16 has a tag of two bytes.
  out[at++] = 0x85;
  out[at++] = 0x01;
  uint32(flags(context, parent?.isRemote));
  close(start, 2);
}

type Resource = ReadableSpan["resource"];
/** With what the SDK's type leaves out and its exporters write. */
type Scope = ReadableSpan["instrumentationScope"] & {
  attributes?: Attributes;
  droppedAttributesCount?: number;
};

/** Counts that go on a span as attributes when its batch is written (queue-losses.ts). */
export type SpanCounts = Record<string, number>;

const SAMPLED = { traceFlags: TraceFlags.SAMPLED };

/** A finished sampled span as its bytes in a shared buffer: what waits for an export. */
export class EncodedSpan {
  readonly traceId: string;
  readonly resource: Resource;
  readonly scope: Scope;
  readonly chunk: Buffer;
  readonly start: number;
  readonly end: number;
  readonly counts: SpanCounts | undefined;

  constructor(
    traceId: string,
    resource: Resource,
    scope: Scope,
    chunk: Buffer,
    start: number,
    end: number,
    counts?: SpanCounts,
  ) {
    this.traceId = traceId;
    this.resource = resource;
    this.scope = scope;
    this.chunk = chunk;
    this.start = start;
    this.end = end;
    this.counts = counts;
  }

  /** For the SDK's batch processor. */
  spanContext(): Pick<SpanContext, "traceFlags"> {
    return SAMPLED;
  }

  with(counts: SpanCounts): EncodedSpan {
    const { traceId, resource, scope, chunk, start, end } = this;
    return new EncodedSpan(traceId, resource, scope, chunk, start, end, counts);
  }
}

let chunk = Buffer.allocUnsafeSlow(0);
let chunkUsed = 0;

/** Throws when the span cannot be read; nothing of it is kept then. */
export function encodeSpan(
  span: ReadableSpan,
  filter?: AttributeFilter,
  counts?: SpanCounts,
): EncodedSpan {
  if (chunk.length - chunkUsed < SPAN_BYTES) {
    chunk = Buffer.allocUnsafeSlow(CHUNK_BYTES);
    chunkUsed = 0;
  }
  const start = chunkUsed;
  out = chunk;
  at = start;
  writeSpan(span, filter);
  const { resource, instrumentationScope: scope } = span;
  const { traceId } = span.spanContext();
  if (out !== chunk) {
    // It outgrew the chunk, which goes on as if it had not been here.
    const own = Buffer.from(out.subarray(start, at));
    return new EncodedSpan(
      traceId,
      resource,
      scope,
      own,
      0,
      at - start,
      counts,
    );
  }
  chunkUsed = at;
  return new EncodedSpan(traceId, resource, scope, chunk, start, at, counts);
}

/** The bytes of encoded spans, those that lie side by side in one copy. */
function encoded(spans: readonly EncodedSpan[]): void {
  let from: Buffer | undefined;
  let start = 0;
  let end = 0;
  const copy = (): void => {
    if (from === undefined) return;
    room(end - start);
    at += from.copy(out, at, start, end);
    from = undefined;
  };
  for (const span of spans) {
    if (span.counts !== undefined) {
      copy();
      withCounts(span, span.counts);
    } else if (span.chunk === from && span.start === end) end = span.end;
    else {
      copy();
      from = span.chunk;
      start = span.start;
      end = span.end;
    }
  }
  copy();
}

/** The span again, longer by the attributes that hold `counts`. */
function withCounts(span: EncodedSpan, counts: SpanCounts): void {
  let body = span.start + 1;
  while ((span.chunk[body++] as number) > 127);
  const start = open(0x12, 2);
  room(span.end - body);
  at += span.chunk.copy(out, at, body, span.end);
  attributes(0x4a, counts);
  close(start, 2);
}

function writeScope(scope: Scope, spans: readonly EncodedSpan[]): void {
  const start = open(0x12, 3);
  const about = open(0x0a, 1);
  text(0x0a, scope.name);
  if (scope.version) text(0x12, scope.version);
  if (scope.attributes) attributes(0x1a, scope.attributes);
  count(0x20, scope.droppedAttributesCount ?? 0);
  close(about, 1);
  encoded(spans);
  if (scope.schemaUrl) text(0x1a, scope.schemaUrl);
  close(start, 3);
}

/** The export request that holds `spans`, in a buffer of its own. */
export function writeBatch(spans: readonly EncodedSpan[]): Buffer {
  const resources = new Map<Resource, Map<Scope, EncodedSpan[]>>();
  let bytes = 0;
  for (const span of spans) {
    bytes += span.end - span.start;
    let scopes = resources.get(span.resource);
    if (!scopes) {
      scopes = new Map();
      resources.set(span.resource, scopes);
    }
    const list = scopes.get(span.scope);
    if (list) list.push(span);
    else scopes.set(span.scope, [span]);
  }
  out = Buffer.allocUnsafeSlow(bytes + SPAN_BYTES);
  at = 0;
  for (const [resource, scopes] of resources) {
    const start = open(0x0a, 3);
    const about = open(0x0a, 2);
    attributes(0x0a, resource.attributes);
    close(about, 2);
    for (const [scope, list] of scopes) writeScope(scope, list);
    if (resource.schemaUrl) text(0x1a, resource.schemaUrl);
    close(start, 3);
  }
  const request = out.subarray(0, at);
  out = chunk;
  return request;
}

/**
 * An `ExportTraceServiceResponse`: what the backend refused of a batch it took, which the exporter
 * writes to OpenTelemetry's diagnostics log. Anything else (`{}` from a JSON backend) is nothing.
 */
export function readResponse(data: Uint8Array): {
  partialSuccess?: { rejectedSpans?: number; errorMessage?: string };
} {
  let read = 0;
  const number = (): number => {
    let value = 0;
    for (let scale = 1; read < data.length; scale *= 128) {
      const byte = data[read++] ?? 0;
      value += (byte & 127) * scale;
      if (byte < 128) break;
    }
    return value;
  };
  if (data[read++] !== 0x0a) return {};
  const end = Math.min(number() + read, data.length);
  const partialSuccess: { rejectedSpans?: number; errorMessage?: string } = {};
  while (read < end) {
    const tag = data[read++];
    if (tag === 0x08) partialSuccess.rejectedSpans = number();
    else if (tag === 0x12) {
      const size = number();
      partialSuccess.errorMessage = Buffer.from(
        data.subarray(read, read + size),
      ).toString();
      read += size;
    } else break;
  }
  return { partialSuccess };
}
