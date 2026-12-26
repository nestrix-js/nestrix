/**
 * What the rollups of D-136 (`src/storage/span-rollups.ts`) must hold, read from the stored spans
 * with the statements the pages used before them, and the difference between the two. Everything is
 * per minute, service and environment, so equal answers here are equal pages for every window and
 * filter.
 */
import type pg from "pg";
import {
  type FactsRow,
  factsOfRow,
  factsSql,
} from "../../src/query/kind-sql.js";
import { timeKeyOf } from "../../src/query/overview-compute.js";
import { TARGET_KEYS, targetOf } from "../../src/query/targets.js";
import { bucketIndex, HISTOGRAM_BUCKETS } from "../../src/storage/histogram.js";

/** Numbers by name; a name with only zeros is left out. */
type Sums = Map<string, number[]>;
type Row = Record<string, unknown>;

const KINDS = ["db", "http-out", "redis", "messaging", "app", "other"];

function add(sums: Sums, name: unknown[], values: number[]): void {
  const key = JSON.stringify(name);
  const old = sums.get(key);
  sums.set(
    key,
    old === undefined ? values : old.map((v, i) => v + (values[i] ?? 0)),
  );
}

const byKind = (kind: string, ms: number) =>
  KINDS.map((k) => (k === kind ? ms : 0));

/** `max_ms` is the first number of a call: a maximum, not a sum. */
export interface Answers {
  kinds: Sums;
  classes: Sums;
  calls: Sums;
  slowest: Map<string, number>;
  traces: Sums;
}

const empty = (): Answers => ({
  kinds: new Map(),
  classes: new Map(),
  calls: new Map(),
  slowest: new Map(),
  traces: new Map(),
});

/** From `spans` and `traces`, for the minutes `[from, to)`. */
export async function rawAnswers(
  db: pg.Pool | pg.Client,
  from: Date,
  to: Date,
): Promise<Answers> {
  const out = empty();
  const rows = async (sql: string) =>
    (await db.query<Row>(sql, [from, to])).rows;
  // Children summed once per parent, wherever they are in the trace.
  const kids = `kids AS MATERIALIZED (
      SELECT trace_id, parent_span_id, sum(duration_ns) AS child_ns FROM spans
       WHERE parent_span_id IS NOT NULL AND start_time >= $1::timestamptz - interval '1 day' AND start_time < $2::timestamptz + interval '1 day'
       GROUP BY 1, 2)`;
  const own = `(greatest(0, s.duration_ns - coalesce(k.child_ns, 0))::float8 / 1e6)`;
  const join =
    "LEFT JOIN kids k ON k.trace_id = s.trace_id AND k.parent_span_id = s.span_id";
  const inside = (column: string) => `${column} >= $1 AND ${column} < $2`;

  for (const r of await rows(
    `WITH ${kids} SELECT date_trunc('minute', s.start_time) AS minute, s.service_name, s.environment, ${factsSql}, sum(${own}) AS ms
       FROM spans s ${join} WHERE ${inside("s.start_time")} GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`,
  )) {
    const kind = timeKeyOf(factsOfRow(r as unknown as FactsRow));
    add(
      out.kinds,
      [r.minute, r.service_name, r.environment],
      byKind(kind, Number(r.ms)),
    );
  }
  for (const r of await rows(
    `WITH ${kids} SELECT date_trunc('minute', s.start_time) AS minute, s.service_name, s.environment, s.class_name, s.method_name,
            count(*) AS calls, sum(${own}) AS ms
       FROM spans s ${join} WHERE ${inside("s.start_time")} AND s.class_name IS NOT NULL AND s.method_name IS NOT NULL
      GROUP BY 1, 2, 3, 4, 5`,
  )) {
    add(
      out.classes,
      [r.minute, r.service_name, r.environment, r.class_name, r.method_name],
      [Number(r.calls), Number(r.ms)],
    );
  }

  const attributes = TARGET_KEYS.map((key) =>
    key === "url.full"
      ? `'url.full', to_jsonb(substring(s.attributes->>'url.full' from '^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*'))`
      : `'${key}', s.attributes->'${key}'`,
  ).join(", ");
  for (const r of await rows(
    `SELECT date_trunc('minute', s.start_time) AS minute, s.service_name, s.environment,
            c.service_name AS to_service, c.environment AS to_environment,
            CASE WHEN c.trace_id IS NULL THEN jsonb_strip_nulls(jsonb_build_object(${attributes})) END AS target,
            s.duration_ns, count(*) AS calls, count(*) FILTER (WHERE s.is_error) AS errors
       FROM spans s
       LEFT JOIN spans c ON c.trace_id = s.trace_id AND c.parent_span_id = s.span_id
        AND c.kind IN ('server', 'consumer') AND c.service_name <> s.service_name
        AND c.start_time >= $1::timestamptz - interval '1 day' AND c.start_time < $2::timestamptz + interval '1 day'
      WHERE s.kind IN ('client', 'producer') AND ${inside("s.start_time")}
      GROUP BY 1, 2, 3, 4, 5, 6, 7`,
  )) {
    const ms = Number(r.duration_ns) / 1e6;
    const n = Number(r.calls);
    const hist = new Array<number>(HISTOGRAM_BUCKETS).fill(0);
    hist[bucketIndex(ms)] = n;
    addCall(out, r, [n, Number(r.errors), n * ms, ...hist], ms);
  }

  // The outcomes as the writer keeps them in `traces`; the time of all spans by trace.
  const http = "t.kind = 'server' AND t.http_method IS NOT NULL";
  const trace = `date_trunc('minute', t.start_time) AS minute, t.service_name, t.environment, t.release,
            CASE WHEN ${http} THEN t.http_method END AS method, CASE WHEN ${http} THEN coalesce(t.http_route, '(unmatched)') END AS route`;
  for (const r of await rows(
    `SELECT ${trace}, count(*) AS traces,
            count(*) FILTER (WHERE is_error OR http_status >= 500) AS server_errors,
            count(*) FILTER (WHERE NOT is_error AND http_status BETWEEN 400 AND 499) AS client_errors,
            count(*) FILTER (WHERE NOT is_error AND http_status BETWEEN 300 AND 399) AS redirects
       FROM traces t WHERE ${inside("t.start_time")} GROUP BY 1, 2, 3, 4, 5, 6`,
  )) {
    addTrace(
      out,
      r,
      [r.traces, r.server_errors, r.client_errors, r.redirects].map(Number),
      KINDS.map(() => 0),
    );
  }
  for (const r of await rows(
    `WITH ${kids} SELECT ${trace}, ${factsSql}, sum(${own}) AS ms
       FROM traces t JOIN spans s ON s.trace_id = t.trace_id
        AND s.start_time >= $1::timestamptz - interval '1 day' AND s.start_time < $2::timestamptz + interval '1 day' ${join}
      WHERE ${inside("t.start_time")} AND ${http} GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11`,
  )) {
    addTrace(
      out,
      r,
      [0, 0, 0, 0],
      byKind(timeKeyOf(factsOfRow(r as unknown as FactsRow)), Number(r.ms)),
    );
  }
  return out;
}

function addCall(out: Answers, r: Row, sums: number[], maxMs: number): void {
  const node =
    r.to_service === null ? targetOf((r.target ?? {}) as Row).id : null;
  const name = [
    r.minute,
    r.service_name,
    r.environment,
    r.to_service,
    r.to_environment,
    node,
  ];
  add(out.calls, name, sums);
  const key = JSON.stringify(name);
  out.slowest.set(key, Math.max(maxMs, out.slowest.get(key) ?? 0));
}

const addTrace = (out: Answers, r: Row, outcomes: number[], ms: number[]) =>
  add(
    out.traces,
    [r.minute, r.service_name, r.environment, r.method, r.route, r.release],
    [...outcomes, ...ms],
  );

/** The same from the rollup tables. */
export async function rolledUpAnswers(
  db: pg.Pool | pg.Client,
  from: Date,
  to: Date,
): Promise<Answers> {
  const out = empty();
  const rows = async (table: string) =>
    (
      await db.query<Row>(
        `SELECT * FROM ${table} WHERE minute >= $1 AND minute < $2`,
        [from, to],
      )
    ).rows;
  const ms = (r: Row) =>
    [r.db_ms, r.http_ms, r.redis_ms, r.messaging_ms, r.app_ms, r.other_ms].map(
      Number,
    );
  for (const r of await rows("kind_minutes"))
    add(out.kinds, [r.minute, r.service_name, r.environment], ms(r));
  for (const r of await rows("class_own_minutes"))
    add(
      out.classes,
      [r.minute, r.service_name, r.environment, r.class_name, r.method_name],
      [Number(r.calls), Number(r.own_ms)],
    );
  for (const r of await rows("call_minutes"))
    addCall(
      out,
      r,
      [
        Number(r.calls),
        Number(r.errors),
        Number(r.total_ms),
        ...(r.hist as number[]),
      ],
      Number(r.max_ms),
    );
  for (const r of await rows("trace_minutes"))
    addTrace(
      out,
      r,
      [r.traces, r.server_errors, r.client_errors, r.redirects].map(Number),
      ms(r),
    );
  return out;
}

const close = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * What differs, as lines (at most 50). `slowest` too: a call that turned out to be to another
 * service may leave its duration as the maximum of the target it was counted under.
 */
export function differences(
  raw: Answers,
  rolledUp: Answers,
  slowest = true,
): string[] {
  const out: string[] = [];
  for (const part of ["kinds", "classes", "calls", "traces"] as const) {
    for (const key of new Set([
      ...raw[part].keys(),
      ...rolledUp[part].keys(),
    ])) {
      const a = raw[part].get(key) ?? [];
      const b = rolledUp[part].get(key) ?? [];
      const n = Math.max(a.length, b.length);
      if (
        !Array.from({ length: n }, (_, i) => close(a[i] ?? 0, b[i] ?? 0)).every(
          Boolean,
        )
      )
        out.push(`${part} ${key}: ${a} is ${b}`);
    }
  }
  for (const [key, ms] of raw.slowest) {
    const kept = rolledUp.slowest.get(key) ?? 0;
    if (slowest ? !close(ms, kept) : kept < ms * (1 - 1e-9))
      out.push(`slowest ${key}: ${ms} is ${kept}`);
  }
  return out.slice(0, 50);
}
