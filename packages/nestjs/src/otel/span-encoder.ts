/**
 * What the export chain does with a span that ended: Nestrix's redaction (`scrub`), the user's
 * `redact` hook, and its bytes (otlp-spans.ts). The exporter only ever sees those bytes.
 *
 * Why not a span processor's `onEnding` (where the span is still writable): it is marked
 * experimental in SDK 3.1.1, can only `setAttribute` (no delete, no event edits) and cannot drop a
 * span (`sdk-trace/dist/SpanProcessor.d.mts`, `Span.mjs:188`). Here a span the hooks may change is
 * copied into a plain object first, because the dashboard's store has the same span.
 */

import type { Attributes, Link } from "@opentelemetry/api";
import type { ReadableSpan, TimedEvent } from "@opentelemetry/sdk-trace";
import type { RedactableSpan, RedactHook } from "../options.js";
import {
  type AttributeFilter,
  type EncodedSpan,
  encodeSpan,
} from "./otlp-spans.js";
import { copySpan, takeCounts } from "./queue-losses.js";
import {
  copyAttributes,
  isAttributeValue,
  type RedactedFields,
  redactSpan,
} from "./redaction.js";
import type { TelemetryDiagnostics } from "./types.js";

export interface RedactionCounters {
  exportedSpans: number;
  exportFailedSpans: number;
  redactDroppedSpans: number;
  redactFailedSpans: number;
}

export interface SpanEncoderOptions {
  scrub: ((span: RedactableSpan) => void) | undefined;
  /** What `scrub` makes of one attribute; absent: every span goes through `scrub` in a copy. */
  scrubAttribute?: AttributeFilter | undefined;
  redact: RedactHook | undefined;
  counters: RedactionCounters;
  diagnostics: TelemetryDiagnostics;
}

/** `undefined`: the span is not exported, which is counted. Never throws. */
export type SpanEncoder = (span: ReadableSpan) => EncodedSpan | undefined;

export function createSpanEncoder(options: SpanEncoderOptions): SpanEncoder {
  const { counters, diagnostics, redact, scrub, scrubAttribute } = options;
  const none = scrub === undefined && redact === undefined;
  /** Writing is all that is left to do with nearly every span: no event, no link, no hook. */
  const direct: AttributeFilter | undefined = none
    ? undefined
    : scrubAttribute === undefined || redact !== undefined
      ? undefined
      : (name, value) => {
          const scrubbed = scrubAttribute(name, value);
          // As `redactSpan`: a value that is no attribute's is left out.
          return typeof scrubbed !== "object" || isAttributeValue(scrubbed)
            ? scrubbed
            : undefined;
        };

  return (span) => {
    let safe = span;
    let filter: AttributeFilter | undefined;
    try {
      if (
        direct !== undefined &&
        span.events.length === 0 &&
        span.links.length === 0
      ) {
        filter = direct;
      } else if (!none) {
        const result = redactSpan(span, options);
        if (result.outcome === "drop") {
          counters.redactDroppedSpans++;
          return undefined;
        }
        if (result.outcome === "fail") throw result.error;
        safe = toExportedSpan(span, result, scrub, diagnostics);
      }
    } catch (error) {
      // Fail closed: a span whose redaction did not finish is not exported.
      counters.redactFailedSpans++;
      diagnostics.countFailure("otel.redact", error);
      return undefined;
    }
    try {
      const carried = takeCounts(safe);
      return carried === undefined
        ? encodeSpan(safe, filter)
        : encodeSpan(carried.span, filter, carried.counts);
    } catch (error) {
      // One that a hook or an app left unreadable must not take its batch with it.
      diagnostics.countFailure("otel.exporter.write", error);
      return undefined;
    }
  };
}

/**
 * Each link's attributes through the scrub step (D-112): the hook does not see links, but the
 * built-in rule still applies. Fail closed: a scrub that throws leaves the link no attributes;
 * attributes that cannot be copied throw, and the caller drops the span (counted).
 */
function scrubbedLinks(
  links: readonly Link[],
  scrub: SpanEncoderOptions["scrub"],
  diagnostics: SpanEncoderOptions["diagnostics"],
): Link[] {
  if (scrub === undefined || links.length === 0) return links as Link[];
  return links.map((link) => {
    if (link.attributes === undefined) return link;
    const view: RedactableSpan = {
      name: "",
      kind: 0,
      status: { code: 0 },
      attributes: copyAttributes(link.attributes),
      events: [],
    };
    let attributes: Attributes = {};
    try {
      scrub(view);
      for (const key of Object.keys(view.attributes)) {
        const value = view.attributes[key];
        if (isAttributeValue(value)) attributes[key] = value;
      }
    } catch (error) {
      attributes = {};
      try {
        diagnostics.countFailure("otel.redact.link", error);
      } catch {
        // Counting must not undo the fail-closed result.
      }
    }
    return { ...link, attributes };
  });
}

function toExportedSpan(
  span: ReadableSpan,
  fields: RedactedFields,
  scrub: SpanEncoderOptions["scrub"],
  diagnostics: SpanEncoderOptions["diagnostics"],
): ReadableSpan {
  const events: TimedEvent[] = span.events.map((event, i) => ({
    name: event.name,
    time: event.time,
    droppedAttributesCount: event.droppedAttributesCount,
    attributes: fields.eventAttributes[i] ?? {},
  }));
  return {
    ...copySpan(span),
    status: fields.status,
    attributes: fields.attributes,
    links: scrubbedLinks(span.links, scrub, diagnostics),
    events,
  };
}
