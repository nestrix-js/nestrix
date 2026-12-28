// The level 2 instance decorator and the process-wide state behind it (D-58).
//
// Nest calls the decorator for every instance its injector creates, with the instance alone. A
// marked class (controller, injectable, filter, processor) gets one plan. `NestrixCore`'s
// constructor computes the own set and calls `configureMethods`, which switches each plan on or
// off. An instance gets a wrapper only for a method that has a span under a live configuration; one
// decorated earlier waits for it (D-140). While Nestrix is known to be off in this process
// (`switchedOff`), nothing is wrapped or waits (D-99).
import { diagnostics } from "../diagnostics.js";
import {
  isHttpHandler,
  PATTERN_METADATA,
  watchHandler,
} from "../http/handlers.js";
import { isDisabledByEnv } from "../kill-switch.js";
import type { ClassMatcher } from "../options.js";
import {
  classKind,
  type EntryKind,
  entryKind,
  isEnhancerKind,
  isMarkedClass,
} from "./classify.js";
import { computeOwnSet, type ModuleRefLike } from "./own-set.js";
import type { ResolvedMethods } from "./resolved.js";
import type { MethodClassKind } from "./sink.js";
import {
  copyFunctionShape,
  type Fn,
  listMethods,
  makeWrapper,
  type PlanSwitch,
} from "./wrap.js";

interface MethodsConfig {
  readonly enabled: boolean;
  readonly entriesOnly: boolean;
  readonly own: ReadonlySet<unknown>;
  readonly include: readonly ClassMatcher[];
  readonly exclude: readonly ClassMatcher[];
  readonly enhancers: ReadonlySet<string>;
  readonly minDurationMs: number;
}

export interface ClassPlan extends PlanSwitch {
  readonly ctor: unknown;
  readonly methods: ReadonlyArray<
    readonly [
      name: string,
      wrapper: Fn,
      entry: EntryKind | undefined,
      handler: boolean,
    ]
  >;
}

/** One entry per live app (`configureMethods` call that was not disposed), oldest first. */
const configs: MethodsConfig[] = [];
/** The newest active configuration: what the "current" accessors and `planFor` read. */
let config: MethodsConfig | undefined;
let decoratedAny = false;
/**
 * `NestrixModule` definitions seen in this process (`forRoot`/`forRootAsync` calls), by whether
 * they can turn Nestrix on. Not reset for tests: module definitions are evaluated once (D-99).
 */
const moduleDefinitions = { on: 0, off: 0 };
/** Plans by class prototype. A prototype with no wrappable method maps to `null`. */
const plans = new WeakMap<object, ClassPlan | null>();
/** Every plan built, held weakly so classes can be collected; dead refs are pruned on iteration. */
const allPlans = new Set<WeakRef<ClassPlan>>();
/**
 * Instances with a method not wrapped, for the next `configureMethods`: of this app, or of another
 * in the process. Weak, and pruned as it doubles: request-scoped instances come here too.
 */
let waiting: WeakRef<object>[] = [];
const WAITING_MIN = 1_000;
let waitingLimit = WAITING_MIN;

function livePlans(): ClassPlan[] {
  const out: ClassPlan[] = [];
  for (const ref of allPlans) {
    const plan = ref.deref();
    if (plan) out.push(plan);
    else allPlans.delete(ref);
  }
  return out;
}

/**
 * A plan is on when any active configuration decides it on (several apps in one process), with the
 * smallest `minDurationMs` of those, and for all its methods unless each wants entry methods only.
 */
function decideAll(plan: ClassPlan): void {
  const on = configs.filter((c) =>
    decide(c, plan.ctor, plan.className, plan.kind),
  );
  plan.on = on.length > 0;
  plan.handlers = plan.kind === "controller" && configs.some((c) => c.enabled);
  plan.entriesOnly = plan.on && on.every((c) => c.entriesOnly);
  plan.minDurationMs = plan.on
    ? Math.min(...on.map((c) => c.minDurationMs))
    : 0;
}

function redecideAll(): void {
  for (const plan of livePlans()) decideAll(plan);
}

/** Wraps the HTTP handlers and the methods that get spans now. `false`: it left some out. */
function install(instance: object, plan: ClassPlan): boolean {
  if ((plan.on || plan.handlers) && Object.isExtensible(instance)) {
    for (const [method, w, entry, handler] of plan.methods) {
      const traced = plan.on && !(plan.entriesOnly && entry === undefined);
      if (!traced && !(handler && plan.handlers)) continue;
      // A class field of that name, or an earlier decoration (the same instance arrives again for
      // `useExisting`): leave it.
      if (Object.hasOwn(instance, method)) continue;
      Object.defineProperty(instance, method, {
        value: w,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  }
  return plan.on && !plan.entriesOnly;
}

function wait(instance: object): void {
  if (waiting.length >= waitingLimit) {
    waiting = waiting.filter((ref) => ref.deref() !== undefined);
    waitingLimit = Math.max(WAITING_MIN, waiting.length * 2);
  }
  waiting.push(new WeakRef(instance));
}

function installWaiting(): void {
  waiting = waiting.filter((ref) => {
    const instance = ref.deref();
    if (!instance) return false;
    try {
      const plan = plans.get(Object.getPrototypeOf(instance) as object);
      return plan ? !install(instance, plan) : false;
    } catch (error) {
      diagnostics.countFailure("methods.decorate", error);
      return false;
    }
  });
}
/** Unmarked classes known not to be included under the current config; replaced on configure. */
let notIncluded = new WeakSet<object>();
/** Nestrix's own classes (`NestrixCore`, `NestrixInterceptor`): never wrapped. */
const internal = new WeakSet<object>();
/** Instances of those that came through the decorator: their app uses it. */
const decoratedOwn = new WeakSet<object>();

/** Registers Nestrix's own classes, which are never wrapped. Never throws. */
export function markNestrixInternal(...classes: unknown[]): void {
  for (const c of classes) {
    try {
      if (typeof c === "function") internal.add(c);
    } catch {
      // nothing to mark
    }
  }
}

function className(ctor: unknown): string {
  try {
    const n = (ctor as { name?: unknown } | undefined)?.name;
    return typeof n === "string" && n ? n : "anonymous";
  } catch {
    return "anonymous";
  }
}

function matches(
  matchers: readonly ClassMatcher[],
  ctor: unknown,
  name: string,
): boolean {
  for (const m of matchers) {
    try {
      if (typeof m === "function") {
        if (m === ctor) return true;
      } else if (typeof m === "string") {
        if (m === name) return true;
      } else if (m instanceof RegExp) {
        m.lastIndex = 0;
        if (m.test(name)) return true;
      }
    } catch (error) {
      diagnostics.countFailure("methods.matcher", error);
    }
  }
  return false;
}

/**
 * Whether a class is traced under `c`: never Nestrix's own; `exclude` wins; then `include`; an
 * enhancer follows `methods.enhancers`; otherwise the own set decides (D-57, D-58).
 */
function decide(
  c: MethodsConfig,
  ctor: unknown,
  name: string,
  kind: MethodClassKind,
): boolean {
  try {
    if (!c.enabled) return false;
    if (typeof ctor === "function" && internal.has(ctor)) return false;
    if (matches(c.exclude, ctor, name)) return false;
    if (matches(c.include, ctor, name)) return true;
    if (isEnhancerKind(kind)) return c.enhancers.has(kind);
    return c.own.has(ctor);
  } catch (error) {
    diagnostics.countFailure("methods.decide", error);
    return false;
  }
}

function buildPlan(proto: object, ctor: unknown): ClassPlan | null {
  const name = className(ctor);
  const kind = classKind(ctor, proto, name);
  const methods: Array<ClassPlan["methods"][number]> = [];
  const plan: ClassPlan = {
    ctor,
    className: name,
    kind,
    on: false,
    entriesOnly: false,
    handlers: false,
    minDurationMs: 0,
    methods,
  };
  for (const [method, fn] of listMethods(proto)) {
    try {
      const entry = entryKind(kind, method, fn);
      const handler = kind === "controller" && isHttpHandler(fn);
      const w = makeWrapper(plan, proto, method, fn, entry, handler);
      copyFunctionShape(fn, w);
      if (handler) watchHandler(proto, method, w, `${name}.${method}`);
      methods.push([method, w, entry, handler]);
    } catch (error) {
      // Leave this method unwrapped rather than install a wrapper that lost metadata.
      diagnostics.countFailure("methods.wrap", error);
    }
  }
  if (methods.length === 0) return null;
  decideAll(plan);
  allPlans.add(new WeakRef(plan));
  return plan;
}

function constructorOf(proto: object): unknown {
  const own = Object.getOwnPropertyDescriptor(proto, "constructor");
  return own ? own.value : (proto as { constructor?: unknown }).constructor;
}

/**
 * The plan for `proto`, building it on first sight. Unmarked classes get a plan only when the
 * current config includes them by name or class (they cannot be planned before the config exists).
 */
function planFor(proto: object): ClassPlan | null {
  const cached = plans.get(proto);
  if (cached !== undefined) return cached;
  if (notIncluded.has(proto)) return null;
  const ctor = constructorOf(proto);
  if (typeof ctor === "function" && internal.has(ctor)) {
    plans.set(proto, null);
    return null;
  }
  if (!isMarkedClass(ctor)) {
    const name = className(ctor);
    if (!configs.some((c) => c.enabled && matches(c.include, ctor, name))) {
      // Not cached before a config exists: an `include` may name it.
      if (configs.length > 0) notIncluded.add(proto);
      return null;
    }
  }
  const plan = buildPlan(proto, ctor);
  plans.set(proto, plan);
  return plan;
}

/**
 * `instrument.instanceDecorator` for `NestFactory.create(AppModule, { instrument })`. Returns the
 * instance it was given, always; never throws (Nest would log a warning and carry on, but rule 1).
 * Leaves every instance untouched (no own properties) while Nestrix is known to be off in this
 * process (`switchedOff`, D-99).
 */
export function nestrixInstanceDecorator(instance: unknown): unknown {
  try {
    if (configs.length === 0 && switchedOff()) return instance;
    decoratedAny = true;
    if (configs.length > 0 && !configs.some((c) => c.enabled)) return instance;
    // Functions (plain middleware, factory results) and primitives pass untouched.
    if (instance === null || typeof instance !== "object") return instance;
    const proto = Object.getPrototypeOf(instance) as object | null;
    // Plain objects (value providers, `{ ... }` factory results) have no class to wrap.
    if (proto === null || proto === Object.prototype) return instance;
    if (internal.has(instance.constructor)) decoratedOwn.add(instance);
    const plan = planFor(proto);
    if (plan === null) return instance;
    // "Off now" is not "off for good": a second app's own class can be decorated before that app's
    // `NestrixCore` computes its own set, while only the first app's configuration is live.
    if (!install(instance, plan)) wait(instance);
    return instance;
  } catch (error) {
    diagnostics.countFailure("methods.decorate", error);
    return instance;
  }
}

/**
 * Nestrix is known to be off for every app this process builds (D-99, #41): no `NestrixModule`
 * that can turn it on has been defined, and either one that cannot has been (`enabled: false`, or
 * `NESTRIX_ENABLED=false` when `forRoot` ran) or `NESTRIX_ENABLED` is false now. A module defined
 * as on keeps the earlier behaviour, since its app will configure the wrappers. Only consulted
 * while no configuration is live, so the environment is not read per instance once an app runs.
 */
function switchedOff(): boolean {
  if (moduleDefinitions.on > 0) return false;
  return moduleDefinitions.off > 0 || isDisabledByEnv(process.env);
}

/**
 * Called by `NestrixModule.forRoot`/`forRootAsync`: `on` is false when the returned module is the
 * disabled one (no providers), true otherwise (including a `forRootAsync` whose factory may still
 * say `enabled: false`). Never throws.
 */
export function noteModuleDefinition(on: boolean): void {
  if (on) moduleDefinitions.on++;
  else moduleDefinitions.off++;
}

/**
 * Computes the own set from `modules` (a `ModulesContainer`'s values) and switches every plan.
 * Returns a disposer that switches them all off again (the app closed). Never throws.
 */
export function configureMethods(
  options: ResolvedMethods,
  modules: Iterable<ModuleRefLike> | undefined,
): () => void {
  let mine: MethodsConfig | undefined;
  try {
    const own = options.enabled
      ? computeOwnSet(modules ?? []).classes
      : new Set<unknown>();
    mine = {
      enabled: options.enabled,
      entriesOnly: options.entriesOnly,
      own,
      include: options.include,
      exclude: options.exclude,
      enhancers: new Set(options.enhancers),
      minDurationMs: options.minDurationMs,
    };
    configs.push(mine);
    config = mine;
    notIncluded = new WeakSet();
    redecideAll();
    installWaiting();
  } catch (error) {
    diagnostics.countFailure("methods.configure", error);
  }
  return () => {
    try {
      if (!mine) return;
      const at = configs.indexOf(mine);
      if (at === -1) return;
      configs.splice(at, 1);
      config = configs[configs.length - 1];
      notIncluded = new WeakSet();
      redecideAll();
    } catch (error) {
      diagnostics.countFailure("methods.dispose", error);
    }
  };
}

/**
 * Whether every HTTP handler of the app has a wrapper that does the interceptor's work, and nothing
 * else needs the interceptor: a message handler does (`microservices/server.ts`). `core` is the
 * app's own `NestrixCore`. Never throws.
 */
export function handlersWatched(
  core: object,
  modules: Iterable<{ controllers: ReadonlyMap<unknown, unknown> }>,
): boolean {
  try {
    if (!decoratedOwn.has(core) || config?.enabled !== true) return false;
    for (const { controllers } of modules) {
      for (const controller of controllers.keys()) {
        if (typeof controller !== "function") return false;
        if (!isWatched(controller.prototype as object)) return false;
      }
    }
    return true;
  } catch (error) {
    diagnostics.countFailure("methods.handlers", error);
    return false;
  }
}

function isWatched(prototype: object): boolean {
  const plan = planFor(prototype);
  const watched = new Set<string>();
  for (const [name, , , handler] of plan?.methods ?? []) {
    if (handler) watched.add(name);
  }
  for (
    let p: object | null = prototype;
    p !== null && p !== Object.prototype;
    p = Object.getPrototypeOf(p)
  ) {
    for (const name of Object.getOwnPropertyNames(p)) {
      const value = Object.getOwnPropertyDescriptor(p, name)?.value as unknown;
      if (name === "constructor" || typeof value !== "function") continue;
      if (Reflect.getMetadata(PATTERN_METADATA, value) !== undefined) {
        return false;
      }
      if (isHttpHandler(value) && !watched.has(name)) return false;
    }
  }
  return true;
}

/**
 * For the class statistics (P3-04): true when `NestrixInstrument` has decorated at least one
 * instance and the current configuration has `methods` not set to `false`.
 */
export function methodsEnabled(): boolean {
  return decoratedAny && config?.enabled === true;
}

/** Internal, for tests only: the classes the current config traces by the own-set rule. */
export function currentOwnClasses(): ReadonlySet<unknown> | undefined {
  return config?.own;
}

/** Internal, for tests only: the plan of a class, if one was built. */
export function planOf(ctor: { prototype: object }): ClassPlan | undefined {
  return plans.get(ctor.prototype) ?? undefined;
}

/** Internal, for tests only: forget the configuration and the "decorated" flag (plans stay). */
export function resetMethodsForTests(): void {
  configs.length = 0;
  config = undefined;
  decoratedAny = false;
  notIncluded = new WeakSet();
  waiting = [];
  for (const plan of livePlans()) plan.on = false;
}
