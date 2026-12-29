/**
 * `GET /api/v1/routes/explain` (phase 12, P12-01): gathers the sampled traces of one route for
 * the two sides (the `traces` table by route, method, time or release) and their spans, classifies
 * the spans with the same rules as the overview, Queries and Dependencies queries, and calls the
 * shared computation (`explain-compute.ts`, a byte-identical copy of the embedded dashboard's).
 * Of a side with many traces a sample is read, and the answer says of how many (D-151).
 */
import { Inject, Injectable } from "@nestjs/common";
import type { RouteExplainResponse } from "@nestrix-js/protocol";
import type pg from "pg";
import { SpanRollups } from "../storage/span-rollups.js";
import { STORAGE_READ_POOL } from "../storage/storage.module.js";
import {
  computeExplain,
  type ExplainSideInput,
  type ExplainSpanInput,
  type ExplainTraceInput,
  MIN_TRACES,
} from "./explain-compute.js";
import { timeKeyOf } from "./overview-compute.js";
import { type Scope, scopeSql } from "./scope.js";
import { TARGET_KEYS, targetOf } from "./targets.js";
import { routeSql } from "./trace-filters.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_RELEASES = 20;
/** About how many traces of a side are read, from all over it (D-151). */
const SAMPLE = 200;
/** Fewer when their spans add up to more than this, but not fewer than findings need. */
const SAMPLE_SPANS = 5_000;
/** Never more spans than this per side: a job trace can hold tens of thousands. */
const MAX_SPANS_PER_SIDE = 200_000;

/** The part of a hash a sample is picked by. */
const HASHES = 2 ** 30;
/** About the most numbers of traces read to pick a sample, and in how many parts. */
const MAX_NUMBERS = 10_000;
const PARTS = 100;

const DEPENDENCY_KIND: Record<string, "http" | "db" | "redis" | "messaging"> = {
  http: "http",
  database: "db",
  cache: "redis",
  queue: "messaging",
};

class Params {
  readonly values: unknown[] = [];
  /** An arrow function, so `params.add` can be passed on (`scopeSql`). */
  readonly add = (value: unknown): string => {
    this.values.push(value);
    return `$${this.values.length}`;
  };
}

export interface ExplainRequest {
  method: string | undefined;
  route: string;
  windowMinutes: number;
  releaseA: string | undefined;
  releaseB: string | undefined;
  /** Service and environment (D-101). */
  scope: Scope;
}

interface RouteFilter {
  method: string | undefined;
  route: string;
  scope: Scope;
}

interface Side {
  fromMs?: number;
  beforeMs?: number;
  toMs?: number;
  release?: string;
}

interface TraceSqlRow {
  trace_id: string;
  start_time: Date;
  updated_at: Date;
  start_ms: number | string;
  duration_ms: number | string;
  http_status: number | null;
  is_error: boolean;
  span_count: number;
}

interface SpanSqlRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service_name: string;
  kind: string;
  status_code: string;
  duration_ms: number | string;
  class_name: string | null;
  method_name: string | null;
  has_component: boolean;
  a: Record<string, unknown> | null;
  exceptions: { type?: unknown; message?: unknown }[] | null;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

@Injectable()
export class ExplainService {
  constructor(
    @Inject(STORAGE_READ_POOL) private readonly pool: pg.Pool,
    private readonly rollups: SpanRollups,
  ) {}

  private async rows<T>(
    text: string,
    params: readonly unknown[],
  ): Promise<T[]> {
    const result = await this.pool.query(text, params as unknown[]);
    return result.rows as T[];
  }

  async explain(
    req: ExplainRequest,
    now: number = Date.now(),
  ): Promise<RouteExplainResponse> {
    const method = req.method?.toUpperCase();
    const releaseMode =
      req.releaseA !== undefined && req.releaseB !== undefined;
    const last = Math.floor(now / MINUTE_MS);
    const curFirst = last - req.windowMinutes + 1;
    const curFromMs = curFirst * MINUTE_MS;
    const prevFromMs = (curFirst - req.windowMinutes) * MINUTE_MS;

    const filter: RouteFilter = {
      method,
      route: req.route,
      scope: req.scope,
    };
    // While traces stored before the rollups are still added to them, nobody knows how many a side has.
    const counted = (await this.rollups.fresh()) === 0;
    const [before, after, releases] = await Promise.all([
      releaseMode
        ? this.traces(filter, { release: req.releaseA as string }, counted)
        : this.traces(
            filter,
            { fromMs: prevFromMs, beforeMs: curFromMs },
            counted,
          ),
      releaseMode
        ? this.traces(filter, { release: req.releaseB as string }, counted)
        : this.traces(filter, { fromMs: curFromMs, toMs: now }, counted),
      this.releases(filter),
    ]);
    const [beforeSpans, afterSpans] = await Promise.all([
      this.spans(before.rows),
      this.spans(after.rows),
    ]);
    const side = (
      label: string,
      from: number,
      to: number,
      { rows, total }: { rows: TraceSqlRow[]; total: number },
      spans: Map<string, ExplainSpanInput[]>,
    ): ExplainSideInput => {
      const traces = rows.map((r) =>
        traceInput(r, spans.get(r.trace_id) ?? []),
      );
      if (!releaseMode)
        return { label, fromUnixMs: from, toUnixMs: to, total, traces };
      let first = Number.POSITIVE_INFINITY;
      let lastAt = 0;
      for (const t of traces) {
        first = Math.min(first, t.startUnixMs);
        lastAt = Math.max(lastAt, t.startUnixMs);
      }
      return {
        label,
        fromUnixMs: Number.isFinite(first) ? first : 0,
        toUnixMs: lastAt,
        total,
        traces,
      };
    };
    return computeExplain({
      mode: releaseMode ? "release" : "window",
      method: method ?? null,
      route: req.route,
      before: side(
        releaseMode ? (req.releaseA as string) : "previous",
        prevFromMs,
        curFromMs,
        before,
        beforeSpans,
      ),
      after: side(
        releaseMode ? (req.releaseB as string) : "current",
        curFromMs,
        now,
        after,
        afterSpans,
      ),
      releases,
    });
  }

  /**
   * The traces of the route in one side's range or release: all of them, or about {@link SAMPLE}
   * when there are more, picked by a hash of their number. So the times when the route was busy
   * count for more, as in the figures of all its requests. `total` is how many there are.
   */
  private async traces(
    filter: RouteFilter,
    side: Side,
    counted: boolean,
  ): Promise<{ rows: TraceSqlRow[]; total: number }> {
    const count = counted ? await this.count(filter, side) : undefined;
    const p = new Params();
    const route = routeSql(filter.route, p.add);
    const where = [route];
    if (filter.method !== undefined) {
      where.push(`http_method = ${p.add(filter.method)}`);
    }
    where.push(...scopeSql(filter.scope, p.add));
    if (side.release !== undefined) {
      where.push(`release = ${p.add(side.release)}`);
    }
    if (side.fromMs !== undefined) {
      where.push(`start_time >= ${p.add(new Date(side.fromMs))}`);
    }
    if (side.beforeMs !== undefined) {
      where.push(`start_time < ${p.add(new Date(side.beforeMs))}`);
    }
    if (side.toMs !== undefined) {
      where.push(`start_time <= ${p.add(new Date(side.toMs))}`);
    }
    const from = count && p.add(count.first);
    const before = count && p.add(new Date(count.last.getTime() + MINUTE_MS));
    // The few traces of a release are not looked for in all the others.
    if (count) where.push(`start_time >= ${from}`, `start_time < ${before}`);
    const select = `SELECT trace_id, start_time, updated_at, (extract(epoch FROM start_time) * 1000)::float8 AS start_ms,
              (duration_ns::float8 / 1e6) AS duration_ms, http_status, is_error, span_count
         FROM traces WHERE ${where.join(" AND ")}`;
    // The limit is apart, or PostgreSQL walks the traces of every route by time until it has enough.
    let sql = `SELECT * FROM (${select} OFFSET 0) t ORDER BY start_time DESC LIMIT ${SAMPLE}`;
    if (count !== undefined && count.traces > SAMPLE) {
      // The numbers of the route's traces are in an index of their own, so no other trace is read.
      // They are in order of arrival: the traces that began at the ends of the side have about its
      // first and last. Of a very busy route the index too is read in parts, from all over the side.
      const read = Math.min(1, MAX_NUMBERS / count.traces);
      const picked = (HASHES * SAMPLE) / (count.traces * read);
      sql = `SELECT t.* FROM (
         SELECT (SELECT min(seq) FROM (SELECT seq FROM traces WHERE start_time >= ${from} ORDER BY start_time LIMIT 100) f) AS first,
                (SELECT max(seq) FROM (SELECT seq FROM traces WHERE start_time < ${before} ORDER BY start_time DESC LIMIT 100) l) AS last
         OFFSET 0) side
        CROSS JOIN LATERAL (SELECT first + part::float8 * (last + 1 - first) / ${PARTS} AS since,
                                   first + (part + ${p.add(read)}::float8) * (last + 1 - first) / ${PARTS} AS until
                              FROM generate_series(0, ${PARTS - 1}) part) part
        CROSS JOIN LATERAL (
         SELECT seq FROM traces
          WHERE ${route} AND seq >= ceil(part.since)::bigint AND seq < ceil(part.until)::bigint
            AND hashint8(seq) & ${HASHES - 1} < ${p.add(Math.ceil(picked))}::int
         OFFSET 0) i
        CROSS JOIN LATERAL (${select} AND seq = i.seq ORDER BY seq LIMIT 1) t
        ORDER BY hashint8(i.seq)`;
    }
    const rows = await this.rows<TraceSqlRow>(sql, p.values);
    // The first ones of a sample are from all over the side too, as they are in no order.
    const kept: TraceSqlRow[] = [];
    let spans = 0;
    for (const row of rows) {
      spans += Number(row.span_count);
      if (
        spans > (kept.length < MIN_TRACES ? MAX_SPANS_PER_SIDE : SAMPLE_SPANS)
      )
        break;
      kept.push(row);
    }
    return { rows: kept, total: count?.traces ?? kept.length };
  }

  /** How many traces of the route a side has, and the minutes of the first and the last. */
  private async count(
    filter: RouteFilter,
    side: Side,
  ): Promise<{ traces: number; first: Date; last: Date } | undefined> {
    const p = new Params();
    const where = this.inMinutes(filter, p);
    if (side.release !== undefined) {
      where.push(`release = ${p.add(side.release)}`);
    }
    if (side.fromMs !== undefined) {
      where.push(`minute >= ${p.add(new Date(side.fromMs))}`);
    }
    const before = side.beforeMs ?? side.toMs;
    if (before !== undefined) {
      where.push(`minute < ${p.add(new Date(before))}`);
    }
    const [row] = await this.rows<{
      traces: number | null;
      first: Date;
      last: Date;
    }>(
      `SELECT sum(traces)::float8 AS traces, min(minute) AS first, max(minute) AS last
         FROM trace_minutes WHERE ${where.join(" AND ")}`,
      p.values,
    );
    return row?.traces ? { ...row, traces: row.traces } : undefined;
  }

  /** The rows of `trace_minutes` (D-136) of the route. */
  private inMinutes(filter: RouteFilter, p: Params): string[] {
    const where = [`route = ${p.add(filter.route)}`];
    if (filter.method !== undefined) {
      where.push(`method = ${p.add(filter.method)}`);
    }
    where.push(...scopeSql(filter.scope, p.add));
    return where;
  }

  /** Releases with stored traces of the route, most recent trace first. */
  private async releases(filter: RouteFilter): Promise<string[]> {
    const p = new Params();
    const where = [...this.inMinutes(filter, p), "release IS NOT NULL"];
    const rows = await this.rows<{ release: string }>(
      `SELECT release FROM trace_minutes WHERE ${where.join(" AND ")}
        GROUP BY release ORDER BY max(minute) DESC, release LIMIT ${MAX_RELEASES}`,
      p.values,
    );
    return rows.map((r) => r.release);
  }

  /** The spans of the given traces, by trace id, as the computation wants them. */
  private async spans(
    traces: readonly TraceSqlRow[],
  ): Promise<Map<string, ExplainSpanInput[]>> {
    const out = new Map<string, ExplainSpanInput[]>();
    if (traces.length === 0) return out;
    const wanted = [...TARGET_KEYS, "db.query.text"];
    const names = `ARRAY[${wanted.map((key) => `'${key}'`).join(", ")}]`;
    // Both are null for most spans: 100,000 empty objects cost more than what is in the others.
    const keys = wanted
      .map((key) =>
        key === "url.full"
          ? `'url.full', to_jsonb(substring(s.attributes->>'url.full' from '^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*'))`
          : `'${key}', s.attributes->'${key}'`,
      )
      .join(", ");
    const rows = await this.rows<SpanSqlRow>(
      // Trace by trace: for a list of hundreds the planner reads every span of the period instead,
      // as it takes a trace to have many more spans than it has. And only the days a trace can have
      // spans in: from when its root began until it last got any (an hour more, for clocks that
      // differ), or each is looked for in the index of every later day.
      `SELECT s.* FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[]) AS i(trace_id, since, until) CROSS JOIN LATERAL (
         SELECT s.trace_id, s.span_id, s.parent_span_id, s.service_name, s.kind, s.status_code,
                (s.duration_ns::float8 / 1e6) AS duration_ms, s.class_name, s.method_name,
                (s.attributes ? 'nestrix.component') AS has_component,
                CASE WHEN s.attributes ?| ${names} THEN jsonb_strip_nulls(jsonb_build_object(${keys})) END AS a,
                CASE WHEN s.events <> '[]' THEN (SELECT jsonb_agg(jsonb_build_object(
                          'type', e->'attributes'->'exception.type',
                          'message', to_jsonb(left(e->'attributes'->>'exception.message', 300))))
                   FROM jsonb_array_elements(s.events) e WHERE e->>'name' = 'exception') END AS exceptions
           FROM spans s
          WHERE s.trace_id = i.trace_id AND s.start_time >= i.since AND s.start_time < i.until
         OFFSET 0) s`,
      [
        traces.map((t) => t.trace_id),
        traces.map((t) => new Date(t.start_time.getTime() - HOUR_MS)),
        traces.map(
          (t) =>
            new Date(
              Math.max(t.start_time.getTime(), t.updated_at.getTime()) +
                HOUR_MS,
            ),
        ),
      ],
    );
    const byTrace = new Map<string, SpanSqlRow[]>();
    for (const r of rows) {
      const list = byTrace.get(r.trace_id);
      if (list === undefined) byTrace.set(r.trace_id, [r]);
      else list.push(r);
    }
    for (const [traceId, list] of byTrace) {
      // Spans whose child is a server or consumer span of another service: calls into a service.
      const byId = new Map(list.map((r) => [r.span_id, r]));
      const intoService = new Set<string>();
      for (const c of list) {
        if (c.kind !== "server" && c.kind !== "consumer") continue;
        if (c.parent_span_id === null) continue;
        const parent = byId.get(c.parent_span_id);
        if (parent !== undefined && parent.service_name !== c.service_name) {
          intoService.add(parent.span_id);
        }
      }
      out.set(
        traceId,
        list.map((r) => spanInput(r, intoService.has(r.span_id))),
      );
    }
    return out;
  }
}

function traceInput(
  r: TraceSqlRow,
  spans: ExplainSpanInput[],
): ExplainTraceInput {
  return {
    traceId: r.trace_id,
    startUnixMs: Number(r.start_ms),
    durationMs: Number(r.duration_ms),
    status: r.http_status,
    error: r.is_error || (r.http_status !== null && r.http_status >= 500),
    spans,
  };
}

function spanInput(r: SpanSqlRow, intoService: boolean): ExplainSpanInput {
  const a = r.a ?? {};
  const system = str(a["db.system.name"]) ?? str(a["db.system"]);
  const dbSystem = system?.toLowerCase();
  const out: ExplainSpanInput = {
    spanId: r.span_id,
    durationMs: Number(r.duration_ms),
    error: r.status_code === "error",
    key: timeKeyOf({
      kind: r.kind,
      dbSystem,
      messaging: str(a["messaging.system"]) !== undefined,
      http:
        str(a["http.request.method"]) !== undefined ||
        str(a["http.method"]) !== undefined ||
        str(a["url.full"]) !== undefined,
      nest: r.class_name !== null || r.has_component,
    }),
    exceptions: (r.exceptions ?? []).map((e) => ({
      ...(typeof e.type === "string" ? { type: e.type } : {}),
      ...(typeof e.message === "string" ? { message: e.message } : {}),
    })),
  };
  if (r.parent_span_id !== null) out.parentSpanId = r.parent_span_id;
  const text = str(a["db.query.text"]);
  if (r.kind === "client" && text !== undefined && system !== undefined) {
    out.statement = { statement: text, system };
  }
  if (r.class_name !== null && r.method_name !== null) {
    out.method = `${r.class_name}.${r.method_name}`;
  }
  if ((r.kind === "client" || r.kind === "producer") && !intoService) {
    const node = targetOf(a);
    const kind = DEPENDENCY_KIND[node.kind];
    if (kind !== undefined) out.dependency = { name: node.name, kind };
  }
  return out;
}
