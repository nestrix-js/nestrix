/**
 * Rows of the alert tables, their API shapes (`@nestrix-js/protocol`, types only), the webhook
 * payload, and strict validation of API input.
 */
import { randomBytes } from "node:crypto";
import type {
  AlertErrorGroup,
  AlertEvent,
  AlertMetric,
  AlertRule,
  AlertRuleCreate,
  AlertWebhookPayload,
} from "@nestrix-js/protocol";
import type { Pool } from "pg";
import { routeText } from "../slos/store.js";
import { UNSET_ENVIRONMENT } from "../storage/derive.js";
import { webhookUrlProblem } from "./webhook.js";

export type EventKind = "firing" | "resolved" | "test";

/** `SELECT * FROM alert_rules` as pg returns it (bigint as string). */
export interface AlertRuleRow {
  id: string;
  name: string;
  /** NULL only for `new_error_group`: every service. */
  service_name: string | null;
  /** `null` every environment, `unset` the rows without one (D-101). */
  environment: string | null;
  route: string | null;
  metric: AlertMetric;
  slo_id: string | null;
  comparator: ">";
  threshold: number;
  window_minutes: number;
  for_minutes: number;
  min_requests: number;
  webhook_url: string;
  secret: string;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface AlertStateRow {
  state: "ok" | "pending" | "firing";
  since: Date;
  last_value: number | null;
  last_evaluated_at: Date;
  last_notified_at: Date | null;
}

export interface AlertEventRow {
  id: string;
  rule_id: string;
  created_at: Date;
  kind: EventKind;
  value: number | null;
  threshold: number;
  delivery: AlertEvent["delivery"];
  attempts: number;
  response_status: number | null;
  error: string | null;
}

/** A new rule's signing secret: 32 random bytes, base64url, with a recognisable prefix. */
export function generateSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function toApiRule(
  rule: AlertRuleRow,
  state: Partial<AlertStateRow> | undefined,
): AlertRule {
  const ms = (d: Date | null | undefined) =>
    d === null || d === undefined ? null : d.getTime();
  return {
    id: String(rule.id),
    name: rule.name,
    service: rule.service_name,
    environment: rule.environment,
    route: rule.route,
    metric: rule.metric,
    sloId: rule.slo_id === null ? null : String(rule.slo_id),
    comparator: rule.comparator,
    threshold: rule.threshold,
    windowMinutes: rule.window_minutes,
    forMinutes: rule.for_minutes,
    minRequests: rule.min_requests,
    webhookUrl: rule.webhook_url,
    enabled: rule.enabled,
    createdAtUnixMs: rule.created_at.getTime(),
    updatedAtUnixMs: rule.updated_at.getTime(),
    state: {
      state: state?.state ?? "ok",
      sinceUnixMs: ms(state?.since),
      lastValue: state?.last_value ?? null,
      lastEvaluatedAtUnixMs: ms(state?.last_evaluated_at),
      lastNotifiedAtUnixMs: ms(state?.last_notified_at),
    },
  };
}

export function toApiEvent(row: AlertEventRow): AlertEvent {
  return {
    id: String(row.id),
    ruleId: String(row.rule_id),
    atUnixMs: row.created_at.getTime(),
    kind: row.kind,
    value: row.value,
    threshold: row.threshold,
    delivery: row.delivery,
    attempts: row.attempts,
    responseStatus: row.response_status,
    error: row.error,
  };
}

/**
 * A `slo_burn_rate` rule is evaluated against its SLO, which can be edited after the rule was
 * saved, so its payload names the SLO's service, environment and route, not the copy stored on
 * the rule (D-101). Other rules, and a rule whose SLO is gone, come back unchanged.
 */
export async function withSloScope<T extends AlertRuleRow>(
  db: { query: Pool["query"] },
  rule: T,
): Promise<T> {
  if (rule.slo_id === null || rule.slo_id === undefined) return rule;
  const { rows } = await db.query<{
    service_name: string;
    environment: string | null;
    route: string | null;
  }>("SELECT service_name, environment, route FROM slos WHERE id = $1", [
    rule.slo_id,
  ]);
  const slo = rows[0];
  if (slo === undefined) return rule;
  return {
    ...rule,
    service_name: slo.service_name,
    environment: slo.environment,
    route: slo.route,
  };
}

export function buildPayload(
  rule: Pick<
    AlertRuleRow,
    | "id"
    | "name"
    | "metric"
    | "comparator"
    | "threshold"
    | "window_minutes"
    | "service_name"
    | "environment"
    | "route"
  >,
  eventId: number,
  kind: EventKind,
  value: number | null,
  startedAtMs: number,
  nowMs: number,
  publicUrl: string | undefined,
  errorGroup?: AlertErrorGroup,
): AlertWebhookPayload {
  return {
    eventId: String(eventId),
    rule: {
      id: String(rule.id),
      name: rule.name,
      metric: rule.metric,
      comparator: rule.comparator,
    },
    state: kind,
    value,
    threshold: rule.threshold,
    window: { minutes: rule.window_minutes },
    service: errorGroup?.service ?? rule.service_name,
    environment:
      errorGroup === undefined
        ? rule.environment
        : (errorGroup.environment ?? UNSET_ENVIRONMENT),
    route: errorGroup === undefined ? rule.route : errorGroup.route,
    ...(errorGroup === undefined ? {} : { errorGroup }),
    startedAt: new Date(startedAtMs).toISOString(),
    sentAt: new Date(nowMs).toISOString(),
    url: publicUrl === undefined ? null : `${publicUrl}/`,
  };
}

/** Validated rule fields, in column names. */
export interface RuleFields {
  name?: string;
  service_name?: string | null;
  environment?: string | null;
  route?: string | null;
  metric?: AlertMetric;
  slo_id?: number | null;
  threshold?: number;
  window_minutes?: number;
  for_minutes?: number;
  min_requests?: number;
  webhook_url?: string;
  enabled?: boolean;
}

export type Validation =
  | { ok: true; fields: RuleFields }
  | { ok: false; message: string };

const KEYS = new Set<keyof AlertRuleCreate>([
  "name",
  "service",
  "environment",
  "route",
  "metric",
  "sloId",
  "comparator",
  "threshold",
  "windowMinutes",
  "forMinutes",
  "minRequests",
  "webhookUrl",
  "enabled",
]);
const REQUIRED: (keyof AlertRuleCreate)[] = [
  "name",
  "metric",
  "threshold",
  "windowMinutes",
  "webhookUrl",
];
/** A `new_error_group` rule has no threshold or window: they are stored as these. */
const NEW_GROUP_STORED = {
  threshold: 0,
  window_minutes: 5,
  for_minutes: 0,
  min_requests: 1,
} as const;
const NEW_GROUP_REFUSED = [
  "threshold",
  "windowMinutes",
  "forMinutes",
  "minRequests",
  "sloId",
  "comparator",
] as const;

/** True for text without control characters (C0, DEL, C1) and lone surrogates. */
function cleanText(s: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
  return !/[\u0000-\u001f\u007f-\u009f]/.test(s) && s.isWellFormed();
}

function text(
  value: unknown,
  field: string,
  max: number,
): string | { error: string } {
  if (typeof value !== "string") return { error: `${field} must be a string.` };
  const v = value.trim();
  if (v.length === 0 || v.length > max) {
    return { error: `${field} must have 1 to ${max} characters.` };
  }
  if (!cleanText(v)) return { error: `${field} contains control characters.` };
  return v;
}

function int(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | { error: string } {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    return { error: `${field} must be a whole number from ${min} to ${max}.` };
  }
  return value;
}

/**
 * Checks a create (`partial` false) or update (`partial` true) body. Unknown fields, wrong types
 * and out-of-range values are refused. For an update, `metric` and `threshold` are checked
 * together against `existing` when only one of them is given.
 */
export function validateRuleInput(
  body: unknown,
  partial: boolean,
  allowedHosts: readonly string[],
  existing?: Pick<AlertRuleRow, "metric" | "threshold"> & {
    slo_id?: string | null;
    service_name?: string | null;
  },
): Validation {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "The body must be a JSON object." };
  }
  const input = body as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!KEYS.has(key as keyof AlertRuleCreate)) {
      return { ok: false, message: `Unknown field: ${key.slice(0, 64)}.` };
    }
  }
  if (!partial) {
    for (const key of REQUIRED) {
      if (
        input.metric === "new_error_group" &&
        (key === "threshold" || key === "windowMinutes")
      ) {
        continue;
      }
      if (input[key] === undefined) {
        return { ok: false, message: `${key} is required.` };
      }
    }
  } else if (Object.keys(input).length === 0) {
    return { ok: false, message: "Nothing to update." };
  }
  const fields: RuleFields = {};
  const fail = (message: string): Validation => ({ ok: false, message });
  const has = (k: string) => Object.hasOwn(input, k) && input[k] !== undefined;

  if (has("name")) {
    const v = text(input.name, "name", 200);
    if (typeof v !== "string") return fail(v.error);
    fields.name = v;
  }
  if (Object.hasOwn(input, "service") && input.service === null) {
    // Only a `new_error_group` rule may have no service; checked below.
    fields.service_name = null;
  } else if (has("service")) {
    const v = text(input.service, "service", 256);
    if (typeof v !== "string") return fail(v.error);
    fields.service_name = v;
  }
  if (Object.hasOwn(input, "environment")) {
    if (input.environment === null || input.environment === undefined) {
      fields.environment = null;
    } else {
      const v = text(input.environment, "environment", 256);
      if (typeof v !== "string") return fail(v.error);
      fields.environment = v;
    }
  }
  if (has("route") || Object.hasOwn(input, "route")) {
    if (input.route === null || input.route === undefined) {
      fields.route = null;
    } else {
      const v = routeText(input.route);
      if (typeof v !== "string") return fail(v.error);
      fields.route = v;
    }
  }
  if (has("metric")) {
    if (
      input.metric !== "error_rate" &&
      input.metric !== "p95_ms" &&
      input.metric !== "slo_burn_rate" &&
      input.metric !== "new_error_group"
    ) {
      return fail(
        'metric must be "error_rate", "p95_ms", "slo_burn_rate" or "new_error_group".',
      );
    }
    fields.metric = input.metric;
  }
  if (has("sloId")) {
    if (
      typeof input.sloId !== "string" ||
      !/^[1-9][0-9]{0,15}$/.test(input.sloId)
    ) {
      return fail("sloId must be the decimal id of an SLO.");
    }
    fields.slo_id = Number(input.sloId);
  }
  if (has("comparator") && input.comparator !== ">") {
    return fail('comparator must be ">".');
  }
  if (has("threshold")) {
    if (
      typeof input.threshold !== "number" ||
      !Number.isFinite(input.threshold)
    ) {
      return fail("threshold must be a number.");
    }
    fields.threshold = input.threshold;
  }
  if (has("windowMinutes")) {
    const v = int(input.windowMinutes, "windowMinutes", 5, 60);
    if (typeof v !== "number") return fail(v.error);
    fields.window_minutes = v;
  }
  if (has("forMinutes")) {
    const v = int(input.forMinutes, "forMinutes", 0, 60);
    if (typeof v !== "number") return fail(v.error);
    fields.for_minutes = v;
  }
  if (has("minRequests")) {
    const v = int(input.minRequests, "minRequests", 1, 1_000_000);
    if (typeof v !== "number") return fail(v.error);
    fields.min_requests = v;
  }
  if (has("webhookUrl")) {
    if (
      typeof input.webhookUrl !== "string" ||
      input.webhookUrl.length > 2048
    ) {
      return fail("webhookUrl must be a string of at most 2048 characters.");
    }
    const problem = webhookUrlProblem(input.webhookUrl, allowedHosts);
    if (problem !== undefined) return fail(problem);
    fields.webhook_url = new URL(input.webhookUrl).href;
  }
  if (has("enabled")) {
    if (typeof input.enabled !== "boolean")
      return fail("enabled must be true or false.");
    fields.enabled = input.enabled;
  }

  const metric = fields.metric ?? existing?.metric;
  const threshold = fields.threshold ?? existing?.threshold;
  if (metric === "new_error_group") {
    for (const key of NEW_GROUP_REFUSED) {
      if (has(key)) {
        return fail(`${key} does not apply to a new_error_group rule.`);
      }
    }
    Object.assign(fields, NEW_GROUP_STORED);
    if (partial && existing?.slo_id != null) fields.slo_id = null;
    return { ok: true, fields };
  }
  if (fields.service_name === null) {
    return fail("service can be null only for a new_error_group rule.");
  }
  if (
    partial &&
    existing?.metric === "new_error_group" &&
    fields.metric !== undefined &&
    fields.service_name === undefined &&
    metric !== "slo_burn_rate" &&
    existing.service_name == null
  ) {
    return fail("service is required for this metric.");
  }
  if (metric === "slo_burn_rate") {
    if (fields.slo_id === undefined && existing?.slo_id == null) {
      return fail("sloId is required for slo_burn_rate.");
    }
    if (
      fields.service_name !== undefined ||
      fields.environment !== undefined ||
      fields.route !== undefined
    ) {
      return fail(
        "service, environment and route of a slo_burn_rate rule come from its SLO.",
      );
    }
  } else {
    if (fields.slo_id !== undefined) {
      return fail("sloId is only for slo_burn_rate.");
    }
    if (!partial && fields.service_name === undefined) {
      return fail("service is required.");
    }
    if (partial && existing?.metric === "slo_burn_rate") {
      fields.slo_id = null;
    }
  }
  if (metric === "slo_burn_rate" && threshold !== undefined) {
    if (!(threshold > 0 && threshold <= 1000)) {
      return fail(
        "threshold of slo_burn_rate is a burn-rate multiple above 0 and at most 1000, e.g. 14.4.",
      );
    }
  }
  if (metric !== undefined && threshold !== undefined) {
    if (metric === "error_rate" && !(threshold >= 0 && threshold < 1)) {
      return fail(
        "threshold of error_rate is a fraction from 0 (inclusive) to 1 (exclusive), e.g. 0.05 for 5%.",
      );
    }
    if (metric === "p95_ms" && !(threshold > 0 && threshold <= 3_600_000)) {
      return fail(
        "threshold of p95_ms is in milliseconds, above 0 and at most 3600000.",
      );
    }
  }
  return { ok: true, fields };
}
