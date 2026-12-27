/**
 * OpenTelemetry setup. SDK packages are imported under `src/otel/` only (AGENTS.md
 * rule 5). Nothing happens at import time; `setupTelemetry` is called from
 * `NestrixCore`'s constructor (architecture §4.2 "Registration timing").
 *
 * Provider ownership (architecture §4.5): Nestrix calls `trace.setGlobalTracerProvider`
 * and accepts its answer. `false` means something else owns the provider; Nestrix then
 * builds nothing more and its instrumentation reports through the host's SDK.
 */
import {
  context,
  propagation,
  SamplingDecision,
  TraceFlags,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  AlwaysOnSampler,
  type Sampler,
  type SpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
  activateExport,
  deactivateExport,
  recordExportDropped,
} from "../export-status.js";
import { createStoreProcessor } from "../store/processor.js";
import { getOrCreateStore, type TraceStore } from "../store/store.js";
import { installTailRegistry, TailRegistry } from "../tail-sampling.js";
import {
  DEFAULT_MAX_SPANS_PER_TRACE,
  hasIds,
  installTraceSpanCounter,
  TraceSpanCounter,
} from "../trace-limit.js";
import {
  contextSurvivesAwait,
  hasContextManager,
  hasPropagator,
} from "./detect.js";
import {
  createPipeline,
  type Pipeline,
  type PipelineCounters,
  spanProcessors,
} from "./pipeline.js";
import { settle } from "./redacting-exporter.js";
import { buildResource } from "./resource.js";
import {
  createLimitingSampler,
  createSpanLimitProcessor,
} from "./span-limit.js";
import {
  createSamplingProcessor,
  createTailSampler,
  type TailRules,
  tailActive,
} from "./tail-sampling.js";
import { NestrixTracer, type TracerParts } from "./tracer.js";
import type {
  TelemetryConfig,
  TelemetryDiagnostics,
  TelemetryHandle,
} from "./types.js";

const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 5_000;

/** The provider Nestrix registered, shared by every app in the process that set up while it was open. */
interface Owned {
  provider: TracerProvider;
  pipeline: Pipeline | undefined;
  /** The dashboard store fed by this provider's store processor, when the first app had the dashboard on. */
  store: TraceStore | undefined;
  counters: PipelineCounters;
  /** The provider's resource attributes, read once at setup (remote profiler identity, P10-01). */
  resourceAttributes: Readonly<Record<string, unknown>>;
  contextManagerRegistered: boolean;
  propagatorRegistered: boolean;
  timeoutMillis: number;
  diagnostics: TelemetryDiagnostics;
  /** Open handles. Only the last one to shut down tears the provider down. */
  refs: number;
  /** Removes the `maxSpansPerTrace` counter (D-78); a no-op when the limit is off. */
  releaseSpanLimit: () => void;
  /** Removes the tail-sampling registry (D-100); a no-op when the tail decision is off. */
  releaseTail: () => void;
}

let owned: Owned | undefined;

/**
 * What `trace.getTracerProvider()` returned right after a lost registration. While it
 * returns the same object the host's provider is still registered, so Nestrix does not
 * try again: each try writes a "duplicate registration" error to the host's diag logger.
 * A host that disables and re-registers gets a new object (api 1.10.0 `trace.disable()`
 * replaces the proxy), and costs one more try and one more line.
 */
let lostTo: unknown;

/**
 * The SDK's `ParentBasedSampler` with its defaults: a child follows its parent, `root` decides on the
 * rest. The SDK's checks every digit of the parent's ids again for every span.
 */
function createParentBasedSampler(root: Sampler): Sampler {
  return {
    shouldSample(ctx, traceId, name, kind, attributes, links) {
      const parent = trace.getSpanContext(ctx);
      if (!hasIds(parent)) {
        return root.shouldSample(ctx, traceId, name, kind, attributes, links);
      }
      return {
        decision:
          (parent.traceFlags & TraceFlags.SAMPLED) !== 0
            ? SamplingDecision.RECORD_AND_SAMPLED
            : SamplingDecision.NOT_RECORD,
      };
    },
    toString: () => `ParentBased{root=${String(root)}}`,
  };
}

/** The provider's tracers become Nestrix's own (tracer.ts, D-138), one per name, version and schema. */
function useOwnTracers(provider: TracerProvider, parts: TracerParts): void {
  const tracers = new Map<string, Tracer>();
  provider.getTracer = (name, version, options) => {
    const schemaUrl = options?.schemaUrl;
    // Instrumentation asks for its tracer at every span, usually by name alone.
    const key =
      version === undefined && schemaUrl === undefined
        ? name
        : `${name}@${version ?? ""}:${schemaUrl ?? ""}`;
    let tracer = tracers.get(key);
    if (tracer === undefined) {
      tracer = new NestrixTracer({ name, version, schemaUrl }, parts);
      tracers.set(key, tracer);
    }
    return tracer;
  };
}

function newCounters(): PipelineCounters {
  return {
    droppedSpans: 0,
    tailDroppedSpans: 0,
    exportedSpans: 0,
    exportFailedSpans: 0,
    redactDroppedSpans: 0,
    redactFailedSpans: 0,
  };
}

function inertHandle(
  counters: PipelineCounters,
  attachment: StoreAttachment = NO_STORE,
  releaseSpanLimit: () => void = () => {},
): TelemetryHandle {
  let shutdownPromise: Promise<void> | undefined;
  return {
    store: attachment.store,
    ownsProvider: false,
    registered: {
      tracerProvider: false,
      contextManager: false,
      propagator: false,
    },
    counters,
    detachStore: attachment.detach,
    forceFlush: () => Promise.resolve(),
    shutdown: () => {
      shutdownPromise ??= settle(() => {
        try {
          releaseSpanLimit();
        } finally {
          attachment.detach();
        }
      });
      return shutdownPromise;
    },
  };
}

/** This app's hold on the dashboard store; `detach` is idempotent and never throws. */
interface StoreAttachment {
  readonly store: TraceStore | undefined;
  readonly detach: () => void;
}

const NO_STORE: StoreAttachment = { store: undefined, detach: () => {} };

/**
 * Attaches this app to `store` with its scrub step and `redact` hook, when the dashboard
 * is on (`dashboardStore` set) and there is a store to attach to. Never throws.
 */
function attachStore(
  config: TelemetryConfig,
  store: TraceStore | undefined,
  diagnostics: TelemetryDiagnostics,
): StoreAttachment {
  if (!config.dashboardStore || !store) return NO_STORE;
  try {
    // Limits of a later app: applied while the store is still empty, else logged and ignored.
    getOrCreateStore(config.dashboardStore, diagnostics);
    const detach = store.attach({
      scrub: config.scrub,
      redact: config.redact,
      keepLogs: config.dashboardLogs !== false,
    });
    return { store, detach };
  } catch (error) {
    diagnostics.countFailure("store.attach", error);
    return NO_STORE;
  }
}

/** A frozen copy of a resource's attributes; empty when they cannot be read. Never throws. */
function readAttributes(resource: {
  readonly attributes: Readonly<Record<string, unknown>>;
}): Readonly<Record<string, unknown>> {
  try {
    return Object.freeze({ ...resource.attributes });
  } catch {
    return Object.freeze({});
  }
}

/** Resolves after `ms` without keeping the process alive. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Resolves when `work` settles or `ms` passes, whichever is first; tells which. Never rejects. */
async function bounded(
  work: () => unknown,
  ms: number,
): Promise<"done" | "timeout"> {
  return Promise.race([
    settle(work).then(() => "done" as const),
    delay(ms).then(() => "timeout" as const),
  ]);
}

/**
 * Registers Nestrix's OpenTelemetry pipeline, or steps aside for a host's. Never throws:
 * a failure is counted and the returned handle is inert.
 */
export function setupTelemetry(
  config: TelemetryConfig,
  diagnostics: TelemetryDiagnostics,
): TelemetryHandle {
  try {
    return setup(config, diagnostics);
  } catch (error) {
    diagnostics.countFailure("otel.setup", error);
    return inertHandle(newCounters());
  }
}

function setup(
  config: TelemetryConfig,
  diagnostics: TelemetryDiagnostics,
): TelemetryHandle {
  if (owned) {
    owned.refs++;
    diagnostics.logOnce(
      "otel.second-instance",
      "Another Nestrix instance in this process already owns the OpenTelemetry tracer provider; this one reports through it, with that instance's export, sampleRate, resource and redact settings.",
    );
    if (config.dashboardStore && !owned.store) {
      diagnostics.logOnce(
        "store.second-instance",
        "Another Nestrix instance in this process built the OpenTelemetry provider with the dashboard off, so the dashboard store receives no spans in this process.",
      );
    }
    return ownedHandle(
      owned,
      false,
      attachStore(config, owned.store, diagnostics),
    );
  }

  if (lostTo !== undefined && trace.getTracerProvider() === lostTo) {
    return hostHandle(config, diagnostics);
  }

  // Built before registering, because SDK 3's TracerProvider takes processors only in
  // its constructor. Everything here belongs to this provider alone, so shutting it
  // down after a lost race touches nothing of the host's (architecture §4.5).
  const counters = newCounters();
  const pipeline = createPipeline(config, counters, diagnostics);
  let store: TraceStore | undefined;
  let storeProcessor: ReturnType<typeof createStoreProcessor> | undefined;
  try {
    if (config.dashboardStore) {
      store = getOrCreateStore(config.dashboardStore, diagnostics);
      storeProcessor = createStoreProcessor(store);
    }
  } catch (error) {
    diagnostics.countFailure("store.setup", error);
  }
  const resource = buildResource(config, () =>
    diagnostics.logOnce(
      "otel.resource-env-invalid",
      "OTEL_RESOURCE_ATTRIBUTES is malformed and was ignored as a whole (expected key=value pairs separated by commas, with ',' and '=' percent-encoded).",
    ),
  );
  const parentBased = createParentBasedSampler(
    config.sampleRate === 1
      ? new AlwaysOnSampler()
      : new TraceIdRatioBasedSampler(config.sampleRate),
  );
  // D-100: below rate 1, unsampled new roots are recorded and decided when their root ends
  // (tail-sampling.ts); the sampling processor writes the keep probability on every local root.
  const rules = tailRulesOf(config);
  const registry = tailActive(config.sampleRate, rules)
    ? new TailRegistry<unknown>({
        onDropped: (count) => {
          counters.tailDroppedSpans += count;
          recordExportDropped("traces", count);
        },
      })
    : undefined;
  const headSampler = registry
    ? createTailSampler(parentBased, registry, diagnostics)
    : parentBased;
  // D-78: past `maxSpansPerTrace` spans of one trace the sampler answers NOT_RECORD, and the
  // limit processor writes the dropped counts on the local root (span-limit.ts).
  const limit = spanLimitOf(config);
  const counter = limit === false ? undefined : new TraceSpanCounter(limit);
  const processors: SpanProcessor[] = [
    createSamplingProcessor({
      sampleRate: config.sampleRate,
      rules,
      registry,
      inner: spanProcessors(pipeline, storeProcessor),
      diagnostics,
    }),
  ];
  if (counter) {
    processors.unshift(createSpanLimitProcessor(counter, diagnostics));
  }
  const sampler = counter
    ? createLimitingSampler(headSampler, counter, diagnostics)
    : headSampler;
  const provider = new TracerProvider({
    resource,
    sampler,
    spanProcessors: processors,
  });
  useOwnTracers(provider, { resource, sampler, processors });

  // When a host provider exists this writes one "Attempted duplicate registration of
  // API: trace" error, with a stack, to the host's diag logger (if it set one). There
  // is no silent public probe for a provider; see architecture §4.5.
  if (!trace.setGlobalTracerProvider(provider)) {
    void settle(() => provider.shutdown());
    try {
      lostTo = trace.getTracerProvider();
    } catch {
      lostTo = undefined;
    }
    return hostHandle(config, diagnostics);
  }

  if (pipeline) {
    // D-82: getExportStatus().traces reports from here on.
    activateExport("traces", {
      onFailure: config.export.onFailure,
      diagnostics,
    });
  } else {
    diagnostics.logOnce(
      "otel.export-off",
      "OTLP export is off: no endpoint is set (export.otlp.endpoint, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT), or export.otlp is false. Spans are created but not sent anywhere.",
    );
  }

  let contextManagerRegistered = false;
  try {
    if (hasContextManager()) {
      warnIfContextIsSyncOnly(diagnostics);
    } else {
      const manager = new AsyncLocalStorageContextManager().enable();
      contextManagerRegistered = context.setGlobalContextManager(manager);
      if (!contextManagerRegistered) manager.disable();
    }
  } catch (error) {
    diagnostics.countFailure("otel.context-manager", error);
  }
  let propagatorRegistered = false;
  try {
    if (!hasPropagator()) {
      propagatorRegistered = propagation.setGlobalPropagator(
        new W3CTraceContextPropagator(),
      );
    }
  } catch (error) {
    diagnostics.countFailure("otel.propagator", error);
  }

  owned = {
    provider,
    pipeline,
    store,
    counters,
    resourceAttributes: readAttributes(resource),
    contextManagerRegistered,
    propagatorRegistered,
    timeoutMillis:
      config.shutdownTimeoutMillis ?? DEFAULT_SHUTDOWN_TIMEOUT_MILLIS,
    diagnostics,
    refs: 1,
    releaseSpanLimit: counter
      ? installTraceSpanCounter(counter, "provider")
      : () => {},
    releaseTail: registry ? installTailRegistry(registry) : () => {},
  };
  return ownedHandle(owned, true, attachStore(config, store, diagnostics));
}

function hostHandle(
  config: TelemetryConfig,
  diagnostics: TelemetryDiagnostics,
): TelemetryHandle {
  diagnostics.logOnce(
    "otel.host-provider",
    "An OpenTelemetry tracer provider is already registered, so Nestrix uses it: Nestrix's spans go to that SDK's exporters, and Nestrix's export, sampleRate, resource and redact options are ignored.",
  );
  if (!hasContextManager()) {
    diagnostics.logOnce(
      "otel.host-no-context-manager",
      "The registered OpenTelemetry SDK has no context manager, so spans will not be parented across calls. Register one (for example AsyncLocalStorageContextManager from @opentelemetry/context-async-hooks) with context.setGlobalContextManager().",
    );
  }
  if (!hasPropagator()) {
    diagnostics.logOnce(
      "otel.host-no-propagator",
      "The registered OpenTelemetry SDK has no propagator, so no traceparent is read or sent. Register one (for example W3CTraceContextPropagator from @opentelemetry/core) with propagation.setGlobalPropagator().",
    );
  }
  let store: TraceStore | undefined;
  try {
    if (config.dashboardStore) {
      store = getOrCreateStore(config.dashboardStore, diagnostics);
      if (store.stats().processors === 0) {
        diagnostics.logOnce(
          "store.host-processor-hint",
          "The dashboard shows only spans that reach its store. Your application registered its own OpenTelemetry provider, so add Nestrix's processor to it: spanProcessors: [..., nestrixSpanProcessor()] (imported from @nestrix-js/nestjs).",
        );
      }
    }
  } catch (error) {
    diagnostics.countFailure("store.setup", error);
  }
  // D-78 with a host-owned SDK: only Nestrix's own spans are limited (trace-limit.ts).
  let releaseSpanLimit: () => void = () => {};
  try {
    const limit = spanLimitOf(config);
    if (limit !== false) {
      releaseSpanLimit = installTraceSpanCounter(
        new TraceSpanCounter(limit),
        "host",
      );
    }
  } catch (error) {
    diagnostics.countFailure("trace-limit.setup", error);
  }
  return inertHandle(
    newCounters(),
    attachStore(config, store, diagnostics),
    releaseSpanLimit,
  );
}

/** `sampling`, defaulted (validated in resolve-options.ts): errors kept, no slow threshold. */
function tailRulesOf(config: TelemetryConfig): TailRules {
  return {
    keepErrors: config.sampling?.keepErrors ?? true,
    keepSlowerThanMs: config.sampling?.keepSlowerThanMs ?? false,
  };
}

/** `maxSpansPerTrace`, defaulted (the option itself is validated in resolve-options.ts). */
function spanLimitOf(config: TelemetryConfig): number | false {
  const limit = config.maxSpansPerTrace;
  return limit === undefined ? DEFAULT_MAX_SPANS_PER_TRACE : limit;
}

/**
 * A handle on the shared owned provider. `first` is the handle that registered the
 * globals; later ones registered nothing (their `registered` flags are false).
 */
function ownedHandle(
  state: Owned,
  first: boolean,
  attachment: StoreAttachment,
): TelemetryHandle {
  let shutdownPromise: Promise<void> | undefined;
  const forceFlush = (): Promise<void> =>
    settle(() =>
      state.provider.forceFlush({ timeoutMillis: state.timeoutMillis }),
    );
  return {
    ownsProvider: true,
    resourceAttributes: state.resourceAttributes,
    registered: {
      tracerProvider: first,
      contextManager: first && state.contextManagerRegistered,
      propagator: first && state.propagatorRegistered,
    },
    counters: state.counters,
    store: attachment.store,
    detachStore: attachment.detach,
    forceFlush: () => (shutdownPromise ? Promise.resolve() : forceFlush()),
    shutdown: () => {
      shutdownPromise ??= settle(async () => {
        try {
          state.refs--;
          if (state.refs > 0) {
            // Other apps still serve: flush what is buffered, keep everything registered.
            await bounded(forceFlush, state.timeoutMillis);
            return;
          }
          await teardown(state);
        } finally {
          // After the flush, so spans ending during it still reach the store.
          attachment.detach();
        }
      });
      return shutdownPromise;
    },
  };
}

/**
 * The last handle closed: flush and shut down the provider within the bound, then remove
 * the globals Nestrix registered so a later app in the process can own them again.
 */
async function teardown(state: Owned): Promise<void> {
  const { diagnostics } = state;
  if (owned === state) owned = undefined;
  try {
    state.releaseSpanLimit();
  } catch (error) {
    diagnostics.countFailure("otel.shutdown", error);
  }
  try {
    state.releaseTail();
  } catch (error) {
    diagnostics.countFailure("otel.shutdown", error);
  }
  try {
    // New spans become no-ops from here on; spans already queued are still exported.
    trace.disable();
  } catch (error) {
    diagnostics.countFailure("otel.shutdown", error);
  }
  const outcome = await bounded(
    () => state.provider.shutdown(),
    state.timeoutMillis,
  );
  // Before abort(): exports it cuts off are not failures of the endpoint.
  if (state.pipeline) deactivateExport("traces");
  if (outcome === "timeout") {
    // Without this the batch processor's export timer, the exporter's socket and its
    // retries keep the process alive after the app closed.
    try {
      state.pipeline?.abort();
    } catch (error) {
      diagnostics.countFailure("otel.shutdown", error);
    }
    diagnostics.logOnce(
      "otel.shutdown-timeout",
      `Flushing spans on shutdown took longer than ${state.timeoutMillis} ms; the rest were dropped.`,
    );
  }
  // Last, so the exporter's in-flight requests kept their suppressed context.
  try {
    if (state.contextManagerRegistered) context.disable();
  } catch (error) {
    diagnostics.countFailure("otel.shutdown", error);
  }
  try {
    if (state.propagatorRegistered) propagation.disable();
  } catch (error) {
    diagnostics.countFailure("otel.shutdown", error);
  }
}

/**
 * A context manager is registered but may be sync-only (`StackContextManager`): its slot
 * is taken and cannot be replaced, so all Nestrix can do is say so. Fire and forget.
 */
function warnIfContextIsSyncOnly(diagnostics: TelemetryDiagnostics): void {
  contextSurvivesAwait().then(
    (survives) => {
      try {
        if (survives) return;
        diagnostics.logOnce(
          "otel.context-sync-only",
          "The registered OpenTelemetry context manager does not carry context across await, so spans after an await lose their parent. Register AsyncLocalStorageContextManager from @opentelemetry/context-async-hooks instead.",
        );
      } catch {
        // Never an unhandled rejection.
      }
    },
    () => undefined,
  );
}
