/**
 * The filters of the request list and its timeline as conditions: on `traces`, and on the narrow
 * `trace_facts` (D-150, migration 0032). A trace has there the ids of what it shares with other
 * traces of its UTC day, so a filter is first turned into the ids that pass it.
 */
import type pg from "pg";
import { UNMATCHED_ROUTE } from "../storage/derive.js";
import { TRACE_HAS_ERRORS_SQL } from "./error-sql.js";
import { attributesJson, type Values } from "./params.js";
import { type AddParam, adder, scopeOf, scopeSql } from "./scope.js";

/**
 * A filter that more ids than this pass is looked for in `traces`: PostgreSQL would look through the
 * list for each trace once its hash table is larger than `work_mem` (4 MB) allows, twice that.
 */
const MAX_IDS = 200_000;
/** PostgreSQL looks up each of so few ids in its statistics, and may use the index. */
const FEW_IDS = 100;
/** Past every trace, in Unix ms that fit `start_ns`. */
const MAX_TIME_MS = 9_000_000_000_000;

/**
 * The trace is a request of `route`. `(unmatched)`, as the statistics name the requests that no
 * route took, is stored as no route (`traces_unmatched_seq_idx`). `t` is the table's prefix.
 */
export function routeSql(route: unknown, add: AddParam, t = ""): string {
  return route === UNMATCHED_ROUTE
    ? `(${t}http_route IS NULL AND ${t}trace_type = 'http' AND ${t}http_method IS NOT NULL)`
    : `${t}http_route = ${add(route)}`;
}

/** The same of the trace of `s`, a span or a `stored` occurrence, which has its route beside it. */
export function errorRouteSql(
  route: unknown,
  add: AddParam,
  stored: boolean,
): string {
  if (stored && route !== UNMATCHED_ROUTE)
    return `s.root_route = ${add(route)}`;
  return `${stored ? "s.root_route IS NULL AND " : ""}EXISTS (SELECT 1 FROM traces t WHERE t.trace_id = s.trace_id AND ${routeSql(route, add, "t.")})`;
}

/** The conditions on what `trace_kinds` has too; `hasErrors` is that column of the table read. */
export function kindWhere(
  v: Values,
  add: AddParam,
  hasErrors = "has_errors",
): string[] {
  const where: string[] = [];
  if (v.route !== undefined) where.push(routeSql(v.route, add));
  // `job` means "has job processing" (any root); the other types are root-based.
  if (v.type === "job") where.push("has_job");
  else if (v.type !== undefined) where.push(`trace_type = ${add(v.type)}`);
  if (v.release !== undefined) where.push(`release = ${add(v.release)}`);
  // D-94: any span failed (`traces.has_errors`), the root included.
  if (v.hasErrors === "true") where.push(hasErrors);
  else if (v.hasErrors === "false") where.push(`NOT ${hasErrors}`);
  where.push(...scopeSql(scopeOf(v), add));
  if (v.method !== undefined) {
    where.push(`upper(http_method) = ${add(String(v.method).toUpperCase())}`);
  }
  switch (v.status) {
    case "error":
      where.push("is_error");
      break;
    case "ok":
      where.push(
        "(NOT is_error AND (http_status IS NULL OR http_status < 400))",
      );
      break;
    case "4xx":
      where.push("http_status BETWEEN 400 AND 499");
      break;
    case "5xx":
      where.push("http_status BETWEEN 500 AND 599");
      break;
  }
  return where;
}

/** The conditions on what `trace_tags` has too. */
export function tagsWhere(v: Values, add: AddParam): string[] {
  const where: string[] = [];
  if (v.user !== undefined) where.push(`user_id = ${add(v.user)}`);
  // D-102: `attr.<key>=<value>`, keys checked against NESTRIX_INDEXED_ATTRIBUTES by the parser.
  const attributes = attributesJson(v);
  if (attributes !== undefined) {
    where.push(`indexed_attributes @> ${add(attributes)}::jsonb`);
  }
  return where;
}

export function durationWhere(v: Values, add: AddParam): string[] {
  const where: string[] = [];
  if (v.minDurationMs !== undefined) {
    where.push(
      `duration_ns::float8 >= ${add(Number(v.minDurationMs) * 1e6)}::float8`,
    );
  }
  if (v.maxDurationMs !== undefined) {
    where.push(
      `duration_ns::float8 <= ${add(Number(v.maxDurationMs) * 1e6)}::float8`,
    );
  }
  return where;
}

/** The filters of `v` on `traces`. */
export function traceWhere(v: Values, add: AddParam): string[] {
  const where = [
    ...kindWhere(v, add, TRACE_HAS_ERRORS_SQL),
    ...tagsWhere(v, add),
    ...durationWhere(v, add),
  ];
  if (v.search !== undefined) {
    const needle = add(String(v.search).toLowerCase());
    // D-102: or exactly a recorded request id (`x-request-id`), as the customer quotes it.
    const exact = add([String(v.search)]);
    where.push(
      // The names as one text, and lower() of PostgreSQL's own: two and a half times as fast.
      `(position(${needle} in lower(coalesce(http_route, '') COLLATE "pg_c_utf8")) > 0
        OR position(${needle} in lower(array_to_string(span_names, E'\\x1f') COLLATE "pg_c_utf8")) > 0
        OR request_ids @> ${exact}::text[])`,
    );
  }
  if (v.fromUnixMs !== undefined) {
    where.push(`start_time >= ${add(new Date(Number(v.fromUnixMs)))}`);
  }
  if (v.toUnixMs !== undefined) {
    where.push(`start_time <= ${add(new Date(Number(v.toUnixMs)))}`);
  }
  return where;
}

/** The ids that pass each filter, null without such a filter. */
interface Ids {
  kinds: string[] | null;
  tags: string[] | null;
  texts: string[] | null;
  /** The `seq` of the traces that have the text searched for as a request id. */
  traces: string[] | null;
}

/** The filters of `v` on `trace_facts`. */
export class FactsFilter {
  private readonly days = new Set<string>();
  private readonly ids: Ids[] = [];

  /** `skipKinds`: the caller sorts out the kinds itself, when they are more than a few. */
  constructor(
    private readonly db: pg.Pool | pg.PoolClient,
    private readonly v: Values,
    private readonly skipKinds = false,
  ) {}

  /**
   * The conditions for the traces from `seq` `from` up to `end`, or for all: `none` when no trace
   * can pass, `many` when the ids that pass are too many to name.
   */
  async where(
    add: AddParam,
    from?: number,
    end?: number,
  ): Promise<string[] | "none" | "many"> {
    const range = (to: AddParam) => {
      // `start_time` is `start_ns` cut to microseconds.
      const ns = (ms: unknown) =>
        BigInt(Math.min(Number(ms), MAX_TIME_MS)) * 1_000_000n;
      return [
        ...(from === undefined ? [] : [`seq >= ${to(from)}::bigint`]),
        ...(end === undefined ? [] : [`seq < ${to(end)}::bigint`]),
        ...(this.v.fromUnixMs === undefined
          ? []
          : [`start_ns >= ${to(String(ns(this.v.fromUnixMs)))}::bigint`]),
        ...(this.v.toUnixMs === undefined
          ? []
          : [`start_ns < ${to(String(ns(this.v.toUnixMs) + 1000n))}::bigint`]),
      ];
    };
    // Only the days in the range are looked through, each once: the texts of a day can take a
    // fifth of a second.
    const values: unknown[] = [];
    const { rows } = await this.db.query<{ day: string }>(
      `SELECT day::text AS day
         FROM (SELECT generate_series(min(day), max(day), '24 hours') AS day FROM trace_kinds) d
        WHERE EXISTS (SELECT 1 FROM trace_facts WHERE partition_time >= day AND partition_time < day + interval '24 hours'
                         AND ${["true", ...range(adder(values))].join(" AND ")})`,
      values,
    );
    if (rows.length === 0) return "none";
    const days = rows.map((r) => r.day).filter((day) => !this.days.has(day));
    if (days.length > 0) {
      this.ids.push(await this.passing(days));
      for (const day of days) this.days.add(day);
    }
    const all = (of: keyof Ids) =>
      this.ids[0]?.[of] == null
        ? undefined
        : [...new Set(this.ids.flatMap((ids) => ids[of] ?? []))];
    const [kinds, tags, texts, traces] = [
      all("kinds"),
      all("tags"),
      all("texts"),
      all("traces"),
    ];
    if ([kinds, tags, texts, traces].some((l) => (l?.length ?? 0) > MAX_IDS))
      return "many";
    if (
      kinds?.length === 0 ||
      tags?.length === 0 ||
      (texts?.length === 0 && traces?.length === 0)
    )
      return "none";
    const among = (column: string, list: string[]) => {
      const array = `${add(list)}::bigint[]`;
      return list.length <= FEW_IDS
        ? `${column} = ANY(${array})`
        : // Not a join (as without IS TRUE): it loses the order of the list, or it is a loop.
          `(${column} IN (SELECT unnest(${array}))) IS TRUE`;
    };
    const where = ["true", ...range(add), ...durationWhere(this.v, add)];
    if (kinds && !(this.skipKinds && kinds.length > FEW_IDS))
      where.push(among("kind", kinds));
    if (tags) where.push(among("tags", tags));
    if (texts && traces) {
      const either = [
        ...(texts.length > 0 ? [among("names", texts)] : []),
        ...(traces.length > 0 ? [among("seq", traces)] : []),
      ];
      where.push(`(${either.join(" OR ")})`);
    }
    return where;
  }

  private async passing(days: string[]): Promise<Ids> {
    const { v } = this;
    const values: unknown[] = [];
    const add = adder(values);
    const ids = (table: string, where: string[]) =>
      where.length === 0
        ? "NULL::bigint[]"
        : `ARRAY(SELECT DISTINCT id FROM ${table} WHERE day = ANY(${add(days)}::timestamptz[])
                    AND ${where.join(" AND ")} LIMIT ${MAX_IDS + 1})`;
    const search = v.search === undefined ? undefined : String(v.search);
    const { rows } = await this.db.query<Ids>(
      `SELECT ${ids("trace_kinds", kindWhere(v, add))} AS kinds,
              ${ids("trace_tags", tagsWhere(v, add))} AS tags,
              ${ids("trace_texts", search === undefined ? [] : [`position(${add(search.toLowerCase())} in names) > 0`])} AS texts,
              ${
                search === undefined
                  ? "NULL::bigint[]"
                  : `ARRAY(SELECT seq FROM traces WHERE request_ids @> ${add([search])}::text[] LIMIT ${MAX_IDS + 1})`
              } AS traces`,
      values,
    );
    return rows[0] as Ids;
  }
}
