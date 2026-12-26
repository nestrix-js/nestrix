import type {
  ErrorGroup,
  Insight,
  OverviewRouteTime,
  QueryStatement,
  RouteCompareRow,
} from "@nestrix-js/protocol";

import { timeParts } from "@/components/kit/time-strip";
import { explainError } from "@/lib/explain-error";
import { formatDuration } from "@/lib/format";
import { isTransactionControl } from "@/lib/trace-insights";
import type { TimeCategory } from "@/lib/trace-time";
import { formatShare, insightHref } from "@/views/overview/overview-format";
import {
  type RouteDetailScope,
  routeDetailHref,
} from "@/views/route/route-detail";
import { describeRoute } from "@/views/routes/route-stats";

/** An error seen fewer times than this is not a problem to put on the first page yet. */
const MIN_ERROR_EVENTS = 3;
/** A route failing less often than this needs a look; it is not called failing. */
const FAILING_SHARE = 0.01;
/** A route needs this many requests before its typical time says anything. */
const MIN_SLOW_REQUESTS = 5;

export interface FixItem {
  id: string;
  /** `failing`: a route's requests fail; `faster`: it could be faster; `look`: anything else. */
  kind: "failing" | "faster" | "look";
  title: string;
  reason: string;
  /** The original error or statement, shown in monospace. */
  code?: string;
  action: { label: string; href: string };
}

export interface FixListInput {
  /** `undefined` when the request failed: the API's own error insights are used then. */
  errors: readonly ErrorGroup[] | undefined;
  /** `undefined` when the request failed: then no sentence says whether requests worked. */
  routes: readonly RouteCompareRow[] | undefined;
  queries: readonly QueryStatement[];
  attention: readonly Insight[];
  routeTimes: readonly OverviewRouteTime[] | undefined;
  apdexMs: number;
  scope: RouteDetailScope;
}

const WHERE: Record<TimeCategory, string> = {
  database: "in the database",
  cache: "in the cache",
  http: "waiting for other services",
  messaging: "in messaging",
  code: "in your code",
  other: "in the framework and code that is not traced",
};

const isActive = (g: ErrorGroup): boolean =>
  g.state !== "quiet" &&
  g.triage?.state !== "ignored" &&
  g.triage?.state !== "resolved";

const times = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

const routeName = (method: string | undefined, route: string): string => {
  const { label } = describeRoute({ method: method ?? "*", route });
  return method === undefined || method === "*" ? label : `${method} ${label}`;
};

const withScope = (path: string, scope: RouteDetailScope): string => {
  const [base = path, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  if (scope.service) params.set("service", scope.service);
  if (scope.environment) params.set("environment", scope.environment);
  if (scope.windowMinutes !== undefined && !base.startsWith("/traces/"))
    params.set("windowMinutes", String(scope.windowMinutes));
  return params.size > 0 ? `${base}?${params}` : base;
};

const withDot = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** An error's reason in plain words (then with its code beside it), or its own message. */
function reasonOf(g: ErrorGroup): { why: string; code?: string } {
  const message = g.latestMessage || g.pattern;
  const known = explainError(g.errorType, message);
  if (known === undefined)
    return {
      why: withDot(message || g.errorType || "An error without a message"),
    };
  return { why: known, ...(g.errorType ? { code: g.errorType } : {}) };
}

/** The list of every error of a route: the one errors view that reads the route from its link. */
const errorsHref = (route: string | undefined, scope: RouteDetailScope) =>
  withScope(
    route === undefined
      ? "/errors"
      : `/errors?${new URLSearchParams({ view: "all", route })}`,
    { ...scope, windowMinutes: undefined },
  );

/**
 * Routes whose requests fail. The counts decide (they include every request); the error groups,
 * read from stored traces, only explain. `listed` gets the routes, so nothing repeats them.
 */
function failingItems(input: FixListInput, listed: Set<string>): FixItem[] {
  const groups = [...(input.errors ?? [])].sort((a, b) => b.count - a.count);
  const failed = (input.routes ?? [])
    .filter((r) => r.after.errors > 0)
    .sort((a, b) => b.after.errors - a.after.errors);
  const out: FixItem[] = [];
  for (const { method, route, after } of failed) {
    const own = groups.filter((g) => g.route === route);
    const active = own.filter(isActive);
    const share = after.errors / after.count;
    const known = active.some((g) => g.count >= MIN_ERROR_EVENTS);
    const show =
      known ||
      (after.errors >= MIN_ERROR_EVENTS &&
        // Stopped or resolved: no longer news, unless the API says the route got worse.
        (own.length === 0 || active.length > 0) &&
        share >= FAILING_SHARE);
    if (!show) continue;
    listed.add(`${method} ${route}`);
    // An error seen far more often than the route failed is one the app handles, not the cause.
    const errors = failed
      .filter((r) => r.route === route)
      .reduce((n, r) => n + r.after.errors, 0);
    const cause = active.find((g) => g.count <= errors * 1.2 + 1);
    const reason = cause && reasonOf(cause);
    const name = routeName(method, route);
    out.push({
      id: `failing:${method} ${route}`,
      kind: share >= FAILING_SHARE ? "failing" : "look",
      title:
        share >= 0.99
          ? `${name} fails every time`
          : `${name} fails ${formatShare(share)} of the time`,
      reason: `${reason ? `${reason.why} ` : ""}${after.errors.toLocaleString("en")} of ${times(after.count, "request", "requests")} failed.`,
      ...(reason?.code ? { code: reason.code } : {}),
      action: { label: "See the error", href: errorsHref(route, input.scope) },
    });
  }

  // Errors that failed no request we know of: handled ones, jobs, or no counts to compare with.
  const covered = new Set(failed.map((r) => r.route));
  for (const g of groups) {
    if (!isActive(g) || g.count < MIN_ERROR_EVENTS) continue;
    if (g.route !== undefined) {
      if (covered.has(g.route)) continue;
      covered.add(g.route);
    }
    const reason = reasonOf(g);
    const name = g.route === undefined ? "" : routeName(undefined, g.route);
    out.push({
      id: `error:${g.route ?? g.key}`,
      kind: "look",
      title:
        g.route === undefined
          ? `${g.errorType ?? "An error"} keeps happening`
          : input.routes?.some((r) => r.route === g.route && r.after.count > 0)
            ? `${name} works, but something inside it fails`
            : `${name} has errors`,
      reason: `${reason.why} Seen ${times(g.count, "time", "times")}.`,
      ...(reason.code ? { code: reason.code } : {}),
      action: {
        label: "See the error",
        href: errorsHref(g.route, input.scope),
      },
    });
  }
  return out;
}

/** `POST /orders` out of the insight's title, which starts with the name. */
const subject = (i: Insight): string =>
  i.title.split(/ (?:p95|error rate) /)[0] ?? i.title;

function worseItem(i: Insight, scope: RouteDetailScope): FixItem {
  const href = withScope(insightHref(i.link), scope);
  const base = { id: i.id, title: i.title, reason: i.detail };
  if (i.kind === "route-latency" || i.kind === "dependency-latency")
    return {
      ...base,
      kind: "faster",
      title: `${subject(i)} got slower`,
      reason: `The slowest 5% went from ${formatDuration(i.before ?? 0)} to ${formatDuration(i.after)}.`,
      action: { label: "See what changed", href },
    };
  if (i.kind === "route-errors" || i.kind === "dependency-errors")
    return {
      ...base,
      kind: i.kind === "route-errors" ? "failing" : "look",
      title: `${subject(i)} fails more than before`,
      reason: `Failed calls went from ${formatShare(i.before ?? 0)} to ${formatShare(i.after)}.`,
      action: { label: "See what changed", href },
    };
  return {
    ...base,
    kind: "look",
    action: {
      label: i.kind === "slo-burn" ? "See the SLO" : "See the error",
      href,
    },
  };
}

/**
 * What to fix, most urgent first (docs/backlog/phase-16.md, P16-04): failing routes, what got
 * worse, repeated queries, slow routes. One entry per route and topic.
 */
export function buildFixList(input: FixListInput): FixItem[] {
  const listed = new Set<string>();
  const out = failingItems(input, listed);
  const slower = new Set<string>();
  for (const i of input.attention) {
    const isErrorGroup =
      i.kind === "error-group-new" || i.kind === "error-group-spike";
    if (isErrorGroup && input.errors !== undefined) continue;
    const route = i.link.view === "route" ? i.link.params.route : undefined;
    const key = `${i.link.params.method ?? "*"} ${route}`;
    if (i.kind === "route-errors" && listed.has(key)) continue;
    if (i.kind === "route-latency") slower.add(key);
    out.push(worseItem(i, input.scope));
  }

  const repeating = new Set<string>();
  const repeated = input.queries
    .filter(
      (q) =>
        q.kind === "database" &&
        q.repeatedIn !== undefined &&
        !isTransactionControl(q.statement),
    )
    .sort((a, b) => (b.repeatedIn?.times ?? 0) - (a.repeatedIn?.times ?? 0));
  for (const q of repeated) {
    const at = q.repeatedIn;
    if (at === undefined) continue;
    const topic = at.route ?? q.statement;
    if (repeating.has(topic)) continue;
    repeating.add(topic);
    // A scheduled job, a queue's or a script's has no method.
    const request = at.method !== undefined;
    out.push({
      id: `repeat:${topic}`,
      kind: "faster",
      title: `${at.route === undefined ? (at.name ?? "Something") : routeName(at.method, at.route)} runs one query ${at.times} times in one ${request ? "request" : "run"}`,
      reason: /^\s*select\b/i.test(q.statement)
        ? "One query could fetch them all."
        : "One statement could do them all.",
      code: q.statement,
      action: {
        label: request ? "Open a request" : "Open a run",
        href: withScope(`/traces/${at.traceId}`, input.scope),
      },
    });
  }

  const slow = (input.routes ?? [])
    .filter(
      (r) =>
        r.after.count >= MIN_SLOW_REQUESTS &&
        r.after.p50Ms > input.apdexMs &&
        !slower.has(`${r.method} ${r.route}`),
    )
    .sort((a, b) => b.after.p50Ms - a.after.p50Ms);
  for (const r of slow) {
    const spent = input.routeTimes?.find(
      (t) => t.method === r.method && t.route === r.route,
    );
    const top = timeParts(spent?.timeByKind).sort(
      (a, b) => b.share - a.share,
    )[0];
    const where =
      top && top.share >= 0.5
        ? `, ${top.share >= 0.8 ? "almost all" : "most"} of it ${WHERE[top.category]}`
        : "";
    out.push({
      id: `slow:${r.method} ${r.route}`,
      kind: "faster",
      title: `${routeName(r.method, r.route)} is slow`,
      reason: `Usually ${formatDuration(r.after.p50Ms)}${where}.`,
      action: {
        label: "See the route",
        href: routeDetailHref(r.method, r.route, input.scope),
      },
    });
  }
  return out;
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven"];
const word = (n: number) => WORDS[n] ?? String(n);

/** "One route is failing. Two could be faster." */
export function headline(items: readonly FixItem[]): string {
  const count = (kind: FixItem["kind"]) =>
    items.filter((i) => i.kind === kind).length;
  const [failing, faster, look] = [
    count("failing"),
    count("faster"),
    count("look"),
  ];
  const parts: string[] = [];
  if (failing > 0)
    parts.push(
      `${word(failing)} ${failing === 1 ? "route is" : "routes are"} failing.`,
    );
  if (faster > 0)
    parts.push(
      `${word(faster)} ${failing > 0 ? "" : faster === 1 ? "thing " : "things "}could be faster.`,
    );
  if (look > 0)
    parts.push(
      `${word(look)} ${parts.length > 0 ? "more " : ""}${look === 1 ? "thing needs" : "things need"} a look.`,
    );
  return parts.length === 0 ? "Nothing needs fixing" : parts.join(" ");
}
