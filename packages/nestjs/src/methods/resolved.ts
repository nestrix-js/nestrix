import type { ClassMatcher, NestrixEnhancerKind } from "../options.js";

/** `methods` options with defaults applied (`resolveMethods` in `resolve-options.ts`). Frozen. */
export interface ResolvedMethods {
  readonly enabled: boolean;
  /** `methods: 'entry'`: spans only for the methods that start work of their own (D-139). */
  readonly entriesOnly: boolean;
  readonly include: readonly ClassMatcher[];
  readonly exclude: readonly ClassMatcher[];
  readonly enhancers: readonly NestrixEnhancerKind[];
  /** `0`: every call gets a span (D-119). */
  readonly minDurationMs: number;
}

export const DEFAULT_METHODS: ResolvedMethods = Object.freeze({
  enabled: true,
  entriesOnly: false,
  include: Object.freeze([]) as readonly ClassMatcher[],
  exclude: Object.freeze([]) as readonly ClassMatcher[],
  enhancers: Object.freeze([]) as readonly NestrixEnhancerKind[],
  minDurationMs: 0,
});

/** `methods: false`. */
export const DISABLED_METHODS: ResolvedMethods = Object.freeze({
  enabled: false,
  entriesOnly: false,
  include: Object.freeze([]) as readonly ClassMatcher[],
  exclude: Object.freeze([]) as readonly ClassMatcher[],
  enhancers: Object.freeze([]) as readonly NestrixEnhancerKind[],
  minDurationMs: 0,
});

/** `methods: 'entry'`. */
export const ENTRY_METHODS: ResolvedMethods = Object.freeze({
  ...DEFAULT_METHODS,
  entriesOnly: true,
});
