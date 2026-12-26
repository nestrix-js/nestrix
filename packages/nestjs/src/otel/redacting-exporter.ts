/**
 * Wraps the OTLP exporter so that Nestrix's redaction (`scrub`) and the user's `redact`
 * hook run on every span before the exporter sees it. How many exports run at a time is
 * the export gate's part (export-gate.ts).
 *
 * Why an exporter wrapper and not a span processor: in `onEnd` the span is a read-only
 * `ReadableSpan`, and SDK 3.1.1's `onEnding` (where the span is still writable) is marked
 * experimental, can only `setAttribute` (no delete, no event edits) and cannot drop a span
 * (`sdk-trace/dist/SpanProcessor.d.mts`, `Span.mjs:188`). Here each span is copied into a
 * plain object the hooks may change freely, and the copy is what gets exported.
 */

import type { Attributes, Link } from "@opentelemetry/api";
import type {
  ReadableSpan,
  SpanExporter,
  TimedEvent,
} from "@opentelemetry/sdk-trace";
import type { RedactableSpan, RedactHook } from "../options.js";
import { createExportGate, type ExportGate } from "./export-gate.js";
import { copySpan, type QueueLosses } from "./queue-losses.js";
import {
  copyAttributes,
  isAttributeValue,
  type RedactedFields,
  redactSpan,
} from "./redaction.js";
import type { TelemetryDiagnostics } from "./types.js";

export { settle } from "./export-gate.js";

export interface RedactionCounters {
  exportedSpans: number;
  exportFailedSpans: number;
  redactDroppedSpans: number;
  redactFailedSpans: number;
}

export interface RedactingExporterOptions {
  scrub: ((span: RedactableSpan) => void) | undefined;
  /** Whether `scrub` can change an attribute of this name; absent: any. */
  scrubs?: ((name: string) => boolean) | undefined;
  redact: RedactHook | undefined;
  counters: RedactionCounters;
  /** Marks the traces that lost spans, after redaction so that no hook removes the mark. */
  losses?: QueueLosses;
  diagnostics: TelemetryDiagnostics;
}

export function createRedactingExporter(
  inner: SpanExporter,
  options: RedactingExporterOptions,
): ExportGate<ReadableSpan> {
  const { counters, diagnostics, losses, scrub, redact } = options;
  return createExportGate(inner, {
    diagnostics,
    transform: (spans) => {
      const redacted =
        scrub === undefined && redact === undefined
          ? spans
          : applyRedaction(spans, options);
      return losses === undefined ? redacted : losses.mark(redacted);
    },
    onExported: (count) => {
      counters.exportedSpans += count;
    },
    onFailed: (spans) => {
      counters.exportFailedSpans += spans.length;
      losses?.carry(spans);
    },
  });
}

function applyRedaction(
  spans: ReadableSpan[],
  options: RedactingExporterOptions,
): ReadableSpan[] {
  const out: ReadableSpan[] = [];
  for (const span of spans) {
    if (options.redact === undefined && isClean(span, options.scrubs)) {
      out.push(span);
      continue;
    }
    const result = redactSpan(span, options);
    if (result.outcome === "fail") {
      // Fail closed: a span whose redaction did not finish is not exported.
      options.counters.redactFailedSpans++;
      options.diagnostics.countFailure("otel.redact", result.error);
      continue;
    }
    if (result.outcome === "drop") {
      options.counters.redactDroppedSpans++;
      continue;
    }
    if (
      result.attributes === span.attributes &&
      result.status === span.status &&
      span.links.length === 0
    ) {
      out.push(span);
      continue;
    }
    try {
      out.push(
        toExportedSpan(span, result, options.scrub, options.diagnostics),
      );
    } catch (error) {
      options.counters.redactFailedSpans++;
      options.diagnostics.countFailure("otel.redact", error);
    }
  }
  return out;
}

/**
 * Most spans (a method, a query): nothing in it for the scrub step to change, and no value that
 * `redactSpan` would leave out.
 */
function isClean(
  span: ReadableSpan,
  scrubs: RedactingExporterOptions["scrubs"],
): boolean {
  try {
    if (scrubs === undefined || span.events.length + span.links.length > 0) {
      return false;
    }
    for (const name in span.attributes) {
      if (typeof span.attributes[name] === "object" || scrubs(name)) {
        return false;
      }
    }
    return true;
  } catch {
    return false; // `redactSpan` fails on it too, counts it and drops the span
  }
}

/**
 * Each link's attributes through the scrub step (D-112): the hook does not see links, but the
 * built-in rule still applies. Fail closed: a scrub that throws leaves the link no attributes;
 * attributes that cannot be copied throw, and the caller drops the span (counted).
 */
function scrubbedLinks(
  links: readonly Link[],
  scrub: RedactingExporterOptions["scrub"],
  diagnostics: RedactingExporterOptions["diagnostics"],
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
  scrub: RedactingExporterOptions["scrub"],
  diagnostics: RedactingExporterOptions["diagnostics"],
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
