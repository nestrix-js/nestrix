/**
 * `GET /api/v1/overview` (phase 11, P11-01): gathers the inputs of the shared computation
 * (`overview-compute.ts`) from the rollup tables (route minutes, counted from the stored spans),
 * the stored traces and spans (status mix, time by kind, releases), the error groups and
 * dependencies queries, and the SLO statuses. Same shape as the embedded dashboard's.
 */
import { Inject, Injectable } from "@nestjs/common";
import type { OverviewResponse, OverviewStatusMix } from "@nestrix-js/protocol";
import type pg from "pg";
import { SlosService } from "../slos/slos.service.js";
import { UNMATCHED_ROUTE } from "../storage/derive.js";
import { STORAGE_READ_POOL } from "../storage/storage.module.js";
import { type FactsRow, factsOfRow, factsSql } from "./kind-sql.js";
import {
  computeOverview,
  type KindRow,
  type MinuteRow,
  type RouteKinds,
  type SloBurnInput,
  seriesStepMinutes,
} from "./overview-compute.js";
import { QueryService } from "./query.service.js";
import { routeRollups } from "./rollup-sql.js";
import { type Scope, scopeSql, scopeWhere } from "./scope.js";

const MINUTE_MS = 60_000;
/** Clock skew allowed between a span and a child on another host. */
const SKEW_MS = MINUTE_MS;

/** Placeholders for one statement: `add` returns `$n` for the value. */
class Params {
  readonly values: unknown[] = [];
  /** An arrow function, so `params.add` can be passed on (`scopeSql`). */
  readonly add = (value: unknown): string => {
    this.values.push(value);
    return `$${this.values.length}`;
  };
}

interface KindSqlRow extends FactsRow {
  own_ms: number | string;
}

/** `method` is set on the spans of the current window's HTTP traces, when routes are asked for. */
interface WindowKindSqlRow extends KindSqlRow {
  counted: boolean;
  method: string | null;
  route: string | null;
}

@Injectable()
export class OverviewService {
  constructor(
    @Inject(STORAGE_READ_POOL) private readonly pool: pg.Pool,
    private readonly query: QueryService,
    private readonly slos: SlosService,
  ) {}

  private async rows<T>(
    text: string,
    params: readonly unknown[],
  ): Promise<T[]> {
    const result = await this.pool.query(text, params as unknown[]);
    return result.rows as T[];
  }

  async overview(
    windowMinutes: number,
    apdexMs: number,
    scope: Scope,
    now: number = Date.now(),
  ): Promise<OverviewResponse> {
    const last = Math.floor(now / MINUTE_MS);
    const curFirst = last - windowMinutes + 1;
    const prevFirst = curFirst - windowMinutes;
    const curFromMs = curFirst * MINUTE_MS;
    const prevFromMs = prevFirst * MINUTE_MS;

    const [
      minuteRows,
      since,
      status,
      { kinds, routeKinds },
      { kinds: previousKinds },
      releases,
      errorGroups,
      previousErrorGroups,
      dependencies,
      previousDependencies,
      slos,
    ] = await Promise.all([
      this.routeMinutes(
        prevFromMs,
        curFromMs,
        last * MINUTE_MS,
        seriesStepMinutes(windowMinutes),
        scope,
      ),
      this.statisticsSince(scope),
      this.statusMix(curFromMs, now + 1, scope),
      this.kindRows(curFromMs, now + 1, scope, true),
      this.kindRows(prevFromMs, curFromMs, scope),
      this.newReleases(curFromMs, now, scope),
      this.query.errorGroups(windowMinutes, scope, now),
      this.query.errorGroups(windowMinutes, scope, curFromMs - 1),
      this.query.dependencies(windowMinutes, scope, now),
      this.query.dependencies(windowMinutes, scope, curFromMs - 1),
      this.sloBurns(scope),
    ]);

    const previousCovered = since !== undefined && since <= prevFromMs;
    return computeOverview({
      nowUnixMs: now,
      windowMinutes,
      apdexMs,
      previousCovered,
      note: previousCovered
        ? null
        : "Statistics start less than two windows ago, so the previous window is only partly counted or empty.",
      rows: minuteRows,
      status,
      kinds,
      previousKinds: previousKinds.length === 0 ? null : previousKinds,
      routeKinds,
      releases,
      errorGroups: {
        current: errorGroups.groups,
        previous: previousErrorGroups.groups,
      },
      dependencies: {
        current: dependencies.dependencies,
        previous: previousDependencies.dependencies,
      },
      slos,
    });
  }

  /**
   * The route rollups of the previous and the current window, summed in SQL into the series
   * buckets (`stepMinutes` wide, counted from each window's first minute), as the rows
   * `computeOverview` takes: `minute` is the first minute of the bucket.
   */
  private async routeMinutes(
    prevFromMs: number,
    curFromMs: number,
    lastMs: number,
    stepMinutes: number,
    scope: Scope,
  ): Promise<MinuteRow[]> {
    const read = (fromMs: number, toMs: number) =>
      routeRollups(this.pool, {
        fromMs,
        toMs,
        bucketMs: stepMinutes * MINUTE_MS,
        originMs: fromMs,
        scope,
      });
    const [previous, current] = await Promise.all([
      read(prevFromMs, curFromMs - MINUTE_MS),
      read(curFromMs, lastMs),
    ]);
    return [...previous, ...current].map((r) => ({
      minute: Math.round(r.bucketMs / MINUTE_MS),
      method: r.method,
      route: r.route,
      count: r.count,
      errors: r.errors,
      max: r.maxMs,
      hist: r.hist,
    }));
  }

  /** The first minute with statistics (of the service), Unix ms. */
  private async statisticsSince(scope: Scope): Promise<number | undefined> {
    const p = new Params();
    const where = scopeWhere(scope, p.add);
    const [row] = await this.rows<{ since: string | null }>(
      `SELECT (extract(epoch FROM min(minute)) * 1000)::bigint AS since FROM route_minutes ${where}`,
      p.values,
    );
    return row?.since == null ? undefined : Number(row.since);
  }

  /** Root outcomes of the traces that started in the window. */
  private async statusMix(
    fromMs: number,
    toMs: number,
    scope: Scope,
  ): Promise<OverviewStatusMix> {
    const p = new Params();
    const where = [
      `start_time >= ${p.add(new Date(fromMs))}`,
      `start_time < ${p.add(new Date(toMs))}`,
    ];
    where.push(...scopeSql(scope, p.add));
    const [row] = await this.rows<{
      total: string;
      server_error: string;
      client_error: string;
      redirect: string;
    }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE is_error OR http_status >= 500) AS server_error,
              count(*) FILTER (WHERE NOT is_error AND http_status BETWEEN 400 AND 499) AS client_error,
              count(*) FILTER (WHERE NOT is_error AND http_status BETWEEN 300 AND 399) AS redirect
         FROM traces WHERE ${where.join(" AND ")}`,
      p.values,
    );
    const total = Number(row?.total ?? 0);
    const serverError = Number(row?.server_error ?? 0);
    const clientError = Number(row?.client_error ?? 0);
    const redirect = Number(row?.redirect ?? 0);
    return {
      ok: Math.max(0, total - serverError - clientError - redirect),
      redirect,
      clientError,
      serverError,
    };
  }

  /**
   * Own time (duration minus the children's) of spans started in `[fromMs, toMs)`, by what
   * decides their kind. With `routes`, the same scan also sums, per route, every span of the HTTP
   * traces whose root is in the scope and started there, whichever service the span is from (as the
   * trace list does). Such spans may start a little before the window (another host's clock), so
   * the scan reaches back by the skew; `counted` marks what the kinds themselves take.
   */
  private async kindRows(
    fromMs: number,
    toMs: number,
    scope: Scope,
    routes = false,
  ): Promise<{ kinds: KindRow[]; routeKinds: RouteKinds[] }> {
    const p = new Params();
    const from = p.add(new Date(fromMs));
    const to = p.add(new Date(toMs));
    // A child may start a little before its parent (another host's clock), so children are bounded
    // by the window's start less a minute of skew, which still lets Postgres skip older partitions.
    const skewFrom = p.add(new Date(fromMs - SKEW_MS));
    const spanScope = scopeSql(scope, p.add, "s");
    const inScope = spanScope.length === 0 ? "true" : spanScope.join(" AND ");
    const where = [
      `s.start_time >= ${routes ? skewFrom : from}`,
      `s.start_time < ${to}`,
      // With routes, a span outside the scope is read when its trace's root is inside it.
      routes ? `(t.trace_id IS NOT NULL OR ${inScope})` : inScope,
    ];
    // The traces the routes are read from: HTTP roots of the scope that started in the window.
    const rootsOf = (add: Params["add"]) =>
      [
        `t.start_time >= ${add(new Date(fromMs))}`,
        `t.start_time < ${add(new Date(toMs))}`,
        "t.kind = 'server'",
        "t.http_method IS NOT NULL",
        ...scopeSql(scope, add, "t"),
      ].join(" AND ");
    const route = `coalesce(t.http_route, '${UNMATCHED_ROUTE}')`;
    // One pass: the window's spans once, their children summed once per parent.
    const rows = await this.rows<WindowKindSqlRow>(
      `WITH win AS (
         SELECT s.trace_id, s.span_id, s.kind, s.attributes, s.class_name, s.duration_ns,
                s.start_time >= ${from} AND ${inScope} AS counted,
                ${routes ? `t.http_method AS method, CASE WHEN t.trace_id IS NOT NULL THEN ${route} END AS route` : "NULL::text AS method, NULL::text AS route"}
           FROM spans s
           ${routes ? `LEFT JOIN traces t ON t.trace_id = s.trace_id AND ${rootsOf(p.add)}` : ""}
          WHERE ${where.join(" AND ")}
       ), kids AS (
         SELECT c.trace_id, c.parent_span_id, sum(c.duration_ns) AS child_ns
           FROM spans c
          WHERE c.trace_id IN (SELECT trace_id FROM win)
            AND c.parent_span_id IS NOT NULL
            AND c.start_time >= ${skewFrom}
          GROUP BY c.trace_id, c.parent_span_id
       )
       SELECT ${factsSql},
              s.counted, s.method, s.route,
              (sum(greatest(0, s.duration_ns - coalesce(ch.child_ns, 0)))::float8 / 1e6) AS own_ms
         FROM win s
         LEFT JOIN kids ch ON ch.trace_id = s.trace_id AND ch.parent_span_id = s.span_id
        GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`,
      p.values,
    );
    const toKindRow = (r: KindSqlRow): KindRow => ({
      facts: factsOfRow(r),
      ms: Number(r.own_ms),
    });
    const kinds = rows.filter((r) => r.counted).map(toKindRow);
    if (!routes) return { kinds, routeKinds: [] };

    const byRoute = new Map<string, RouteKinds & { kinds: KindRow[] }>();
    const q = new Params();
    const counts = await this.rows<{
      method: string;
      route: string;
      traces: number;
    }>(
      `SELECT t.http_method AS method, ${route} AS route, count(*)::int AS traces
         FROM traces t
        WHERE ${rootsOf(q.add)}
        GROUP BY 1, 2`,
      q.values,
    );
    for (const c of counts) {
      byRoute.set(`${c.method}\u0000${c.route}`, { ...c, kinds: [] });
    }
    for (const r of rows) {
      if (r.method === null) continue;
      byRoute.get(`${r.method}\u0000${r.route}`)?.kinds.push(toKindRow(r));
    }
    return { kinds, routeKinds: [...byRoute.values()] };
  }

  /** Releases whose first stored trace started in the window. */
  private async newReleases(
    fromMs: number,
    toMs: number,
    scope: Scope,
  ): Promise<{ version: string; firstSeenUnixMs: number }[]> {
    const p = new Params();
    const from = p.add(new Date(fromMs));
    const to = p.add(new Date(toMs));
    const serviceFilter = scopeSql(scope, p.add)
      .map((c) => `AND ${c}`)
      .join(" ");
    const rows = await this.rows<{ release: string; first_ms: string }>(
      `SELECT release, (extract(epoch FROM min(start_time)) * 1000)::bigint AS first_ms
         FROM traces
        WHERE release IN (SELECT DISTINCT release FROM traces
                           WHERE release IS NOT NULL AND start_time >= ${from} AND start_time <= ${to} ${serviceFilter})
          ${serviceFilter}
        GROUP BY release
       HAVING min(start_time) >= ${from}
        ORDER BY min(start_time)`,
      p.values,
    );
    return rows.map((r) => ({
      version: r.release,
      firstSeenUnixMs: Number(r.first_ms),
    }));
  }

  /**
   * SLOs (of the service and environment, when given: an SLO scoped to every environment counts
   * for each) with their one-hour burn rate. Never fails the overview.
   */
  private async sloBurns(scope: Scope): Promise<SloBurnInput[]> {
    try {
      const all = await this.slos.list();
      return all
        .filter(
          (s) =>
            (scope.service === undefined || s.service === scope.service) &&
            (scope.environment === undefined ||
              s.environment === null ||
              s.environment === scope.environment),
        )
        .map((s) => ({
          id: s.id,
          name: s.name,
          burnRate1h: s.status.burnRate["1h"],
          badRequests: s.status.badRequests,
        }));
    } catch {
      return [];
    }
  }
}
