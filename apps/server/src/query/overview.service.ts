/**
 * `GET /api/v1/overview` (phase 11, P11-01): gathers the inputs of the shared computation
 * (`overview-compute.ts`) from the rollup tables (route minutes, counted from the stored spans),
 * the stored traces and spans (status mix, time by kind, releases), the error groups and
 * dependencies queries, and the SLO statuses. Same shape as the embedded dashboard's.
 */
import { Inject, Injectable } from "@nestjs/common";
import type { OverviewResponse } from "@nestrix-js/protocol";
import type pg from "pg";
import { SlosService } from "../slos/slos.service.js";
import { SpanRollups } from "../storage/span-rollups.js";
import { STORAGE_READ_POOL } from "../storage/storage.module.js";
import {
  computeOverview,
  type MinuteRow,
  type SloBurnInput,
  seriesStepMinutes,
} from "./overview-compute.js";
import { QueryService } from "./query.service.js";
import {
  kindRollups,
  type RollupRange,
  routeRollups,
  traceRollups,
} from "./rollup-sql.js";
import { type Scope, scopeSql, scopeWhere } from "./scope.js";

const MINUTE_MS = 60_000;

/** Placeholders for one statement: `add` returns `$n` for the value. */
class Params {
  readonly values: unknown[] = [];
  /** An arrow function, so `params.add` can be passed on (`scopeSql`). */
  readonly add = (value: unknown): string => {
    this.values.push(value);
    return `$${this.values.length}`;
  };
}

@Injectable()
export class OverviewService {
  constructor(
    @Inject(STORAGE_READ_POOL) private readonly pool: pg.Pool,
    private readonly query: QueryService,
    private readonly slos: SlosService,
    @Inject(SpanRollups) private readonly rollups: SpanRollups,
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
    const current = { fromMs: curFromMs, toMs: last * MINUTE_MS, scope };
    const coveredFromMs = await this.rollups.fresh();

    const [
      minuteRows,
      since,
      { status, routes: routeKinds },
      kinds,
      previousKinds,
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
      traceRollups(this.pool, current),
      kindRollups(this.pool, current),
      kindRollups(this.pool, {
        fromMs: prevFromMs,
        toMs: curFromMs - MINUTE_MS,
        scope,
      }),
      // Every release looks new while older traces are still added to the rollups.
      coveredFromMs === 0 ? this.newReleases(current) : [],
      this.errorGroups(windowMinutes, scope, now),
      this.errorGroups(windowMinutes, scope, curFromMs - 1),
      this.query.dependencies(windowMinutes, scope, now),
      this.query.dependencies(windowMinutes, scope, curFromMs - 1),
      this.sloBurns(scope),
    ]);

    const previousCovered =
      since !== undefined && since <= prevFromMs && coveredFromMs <= prevFromMs;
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

  private errorGroups(windowMinutes: number, scope: Scope, now: number) {
    return this.query.errorGroups(
      windowMinutes,
      scope,
      now,
      undefined,
      undefined,
      { overview: true },
    );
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

  /** Releases whose first stored trace started in the window. */
  private async newReleases(
    q: RollupRange,
  ): Promise<{ version: string; firstSeenUnixMs: number }[]> {
    const p = new Params();
    const scope = scopeSql(q.scope ?? {}, p.add)
      .map((c) => `AND ${c}`)
      .join(" ");
    const rows = await this.rows<{ release: string; first_ms: string }>(
      `SELECT r.release, (extract(epoch FROM coalesce(
                (SELECT min(start_time) FROM traces
                  WHERE release = r.release AND start_time >= r.minute AND start_time < r.minute + interval '1 minute' ${scope}),
                r.minute)) * 1000)::bigint AS first_ms
         FROM (SELECT release, min(minute) AS minute FROM trace_minutes
                WHERE release IS NOT NULL AND traces > 0 ${scope}
                GROUP BY release) r
        WHERE r.minute >= ${p.add(new Date(q.fromMs))} AND r.minute <= ${p.add(new Date(q.toMs))}
        ORDER BY 2`,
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
