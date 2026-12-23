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
import type { TimeCategory } from "@/lib/trace-time";
import { formatShare, insightHref } from "@/views/overview/overview-format";
import {
  type RouteDetailScope,
  routeDetailHref,
} from "@/views/route/route-detail";
import { describeRoute } from "@/views/routes/route-stats";

/** An error seen fewer times than this is not a problem to put on the first page yet. */
const MIN_ERROR_EVENTS = 3;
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
  routes: readonly RouteCompareRow[];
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

function failingItems(input: FixListInput): FixItem[] {
  const out: FixItem[] = [];
  const seen = new Set<string>();
  const groups = [...(input.errors ?? [])]
    .filter(
      (g) =>
        g.count >= MIN_ERROR_EVENTS &&
        g.state !== "quiet" &&
        g.triage?.state !== "ignored" &&
        g.triage?.state !== "resolved",
    )
    .sort((a, b) => b.count - a.count);
  for (const g of groups) {
    const topic = g.route ?? `error:${g.key}`;
    if (seen.has(topic)) continue;
    seen.add(topic);
    const message = g.latestMessage || g.pattern;
    const known = explainError(g.errorType, message);
    const why =
      known ?? (message || g.errorType || "An error without a message");
    const rows = input.routes.filter((r) => r.route === g.route);
    const errors = rows.reduce((n, r) => n + r.after.errors, 0);
    const count = rows.reduce((n, r) => n + r.after.count, 0);
    const name =
      g.route === undefined
        ? undefined
        : routeName(rows.length === 1 ? rows[0]?.method : undefined, g.route);
    const failing = name !== undefined && errors > 0;
    const always = failing && errors / count >= 0.99;
    out.push({
      id: `error:${topic}`,
      kind: failing ? "failing" : "look",
      title: always
        ? `${name} fails every time`
        : failing
          ? `${name} fails ${formatShare(errors / count)} of the time`
          : name !== undefined
            ? `${name} works, but something inside it fails`
            : `${g.errorType ?? "An error"} keeps happening`,
      reason: `${/[.!?]$/.test(why) ? why : `${why}.`} ${
        failing
          ? `${errors.toLocaleString("en")} of ${times(count, "request", "requests")} failed.`
          : `Seen ${times(g.count, "time", "times")}.`
      }`,
      ...(known && g.errorType ? { code: g.errorType } : {}),
      action: {
        label: "See the error",
        href: withScope(
          g.route === undefined
            ? "/errors"
            : `/errors?${new URLSearchParams({ route: g.route })}`,
          input.scope,
        ),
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
  const out = failingItems(input);
  const failing = new Set(
    (input.errors ?? []).flatMap((g) => (g.route ? [g.route] : [])),
  );
  const slower = new Set<string>();
  for (const i of input.attention) {
    const isErrorGroup =
      i.kind === "error-group-new" || i.kind === "error-group-spike";
    if (isErrorGroup && input.errors !== undefined) continue;
    const route = i.link.view === "route" ? i.link.params.route : undefined;
    if (i.kind === "route-errors" && route && failing.has(route)) continue;
    if (i.kind === "route-latency")
      slower.add(`${i.link.params.method ?? "*"} ${route}`);
    out.push(worseItem(i, input.scope));
  }

  const repeating = new Set<string>();
  const repeated = input.queries
    .filter((q) => q.kind === "database" && q.repeatedIn !== undefined)
    .sort((a, b) => (b.repeatedIn?.times ?? 0) - (a.repeatedIn?.times ?? 0));
  for (const q of repeated) {
    const at = q.repeatedIn;
    if (at === undefined) continue;
    const topic = at.route ?? q.statement;
    if (repeating.has(topic)) continue;
    repeating.add(topic);
    out.push({
      id: `repeat:${topic}`,
      kind: "faster",
      title: `${at.route === undefined ? "Something" : routeName(at.method, at.route)} runs one query ${at.times} times in one request`,
      reason: /^\s*select\b/i.test(q.statement)
        ? "One query could fetch them all."
        : "One statement could do them all.",
      code: q.statement,
      action: {
        label: "Open a request",
        href: withScope(`/traces/${at.traceId}`, input.scope),
      },
    });
  }

  const slow = input.routes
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
