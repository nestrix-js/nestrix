import {
  ATTRIBUTE_FILTER_KEY_PATTERN,
  ATTRIBUTE_FILTER_PREFIX,
  errorListParams,
  MAX_ATTRIBUTE_FILTER_VALUE_LENGTH,
  standaloneRangeParams,
  traceListParams,
} from "@nestrix-js/protocol";
import { createParser, type inferParserType, parseAsStringLiteral } from "nuqs";

/**
 * nuqs parsers built from the protocol's parameter specs, so the UI accepts exactly what the
 * API accepts. A value that does not meet its spec parses as `null` (unset) instead of being
 * sent to the server and answered with a 400.
 */
export function numberParser(spec: {
  min: number;
  max: number;
  oneOf?: readonly number[];
  integer?: boolean;
}) {
  return createParser<number>({
    parse(raw) {
      if (raw.trim() === "") return null;
      const value = Number(raw);
      if (!Number.isFinite(value)) return null;
      if (spec.integer && !Number.isInteger(value)) return null;
      if (value < spec.min || value > spec.max) return null;
      if (spec.oneOf && !spec.oneOf.includes(value)) return null;
      return value;
    },
    serialize: String,
    eq: (a, b) => a === b,
  });
}

export function stringParser(spec: { maxLength: number; pattern?: string }) {
  const pattern = spec.pattern ? new RegExp(spec.pattern) : null;
  return createParser<string>({
    parse(raw) {
      if (raw === "" || raw.length > spec.maxLength) return null;
      if (pattern && !pattern.test(raw)) return null;
      return raw;
    },
    serialize: (value) => value,
  });
}

/**
 * One attribute filter (issue #27, D-102) in the URL: `attrKey` and `attrValue`, sent as
 * `attr.<attrKey>=<attrValue>`. The API takes up to four; the pages offer one.
 */
export const attributeFilterParsers = {
  attrKey: stringParser({
    maxLength: 128,
    pattern: ATTRIBUTE_FILTER_KEY_PATTERN,
  }),
  attrValue: stringParser({ maxLength: MAX_ATTRIBUTE_FILTER_VALUE_LENGTH }),
};

/** `{ "attr.<key>": value }` when both are set, else nothing. */
export function attributeParams(
  key: string | null,
  value: string | null,
): Record<string, string> {
  return key !== null && value !== null
    ? { [`${ATTRIBUTE_FILTER_PREFIX}${key}`]: value }
    : {};
}

/** Filters of the request list; limits and cursors are the data layer's business, not the URL's. */
export const requestFilterParsers = {
  route: stringParser(traceListParams.route),
  method: stringParser(traceListParams.method),
  status: parseAsStringLiteral(traceListParams.status.values),
  minDurationMs: numberParser(traceListParams.minDurationMs),
  maxDurationMs: numberParser(traceListParams.maxDurationMs),
  search: stringParser(traceListParams.search),
  type: parseAsStringLiteral(traceListParams.type.values),
  release: stringParser(traceListParams.release),
  user: stringParser(traceListParams.user),
  // D-94: any span failed (a failed job, an error recorded below the root).
  hasErrors: parseAsStringLiteral(traceListParams.hasErrors.values),
  // The time range the request timeline sets.
  fromUnixMs: numberParser({ ...traceListParams.fromUnixMs, integer: true }),
  toUnixMs: numberParser({ ...traceListParams.toUnixMs, integer: true }),
  ...attributeFilterParsers,
};
export type RequestFilters = inferParserType<typeof requestFilterParsers>;

/**
 * Whether a search object (the router's parsed one) carries a request-list parameter. The
 * Overview, which is home since phase 11, only knows `windowMinutes` and `service`; anything
 * else from the old home page (the request list) belongs to `/requests`.
 */
export function isRequestListLink(search: Record<string, unknown>): boolean {
  return Object.keys(requestFilterParsers).some(
    (key) => search[key] !== undefined,
  );
}

/** For P2-10: the error list filters by route only. */
export const errorFilterParsers = {
  route: stringParser(errorListParams.route),
  // P12-02: the exception type. The list API has no such parameter, so the page filters the
  // errors it has loaded.
  type: stringParser({ maxLength: 256 }),
  ...attributeFilterParsers,
};

/** Errors of one exception type; all of them for none. */
export function filterErrorsByType<T extends { errorType?: string | null }>(
  items: readonly T[],
  type: string | null,
): T[] {
  return type === null ? [...items] : items.filter((i) => i.errorType === type);
}

/** P9-04: the errors page shows groups (default) or every occurrence. */
export const viewParser = parseAsStringLiteral([
  "grouped",
  "all",
] as const).withDefault("grouped");

/** Which stored triage states the groups show: `active` is everything but the ignored ones. */
export const triageParser = parseAsStringLiteral([
  "active",
  "resolved",
  "ignored",
  "all",
] as const).withDefault("active");

/** The service the standalone server's views are narrowed to; absent means all services. */
export const serviceParser = stringParser({ maxLength: 256 });

/** The routes view's window: any the standalone server offers (the page lists those `meta` names; D-107). */
export const routeWindowParser = numberParser({
  ...standaloneRangeParams.windowMinutes,
  integer: true,
});
