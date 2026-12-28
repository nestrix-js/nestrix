/**
 * `GET /api/v1/logs` (issue #17, D-106): search over the stored log lines (`logs`, migrations 0021 and 0022),
 * newest first. A read of what the writer stored (`NESTRIX_LOGS` decides what that is), so it is
 * always available.
 *
 * - Scope: `service` and `environment` (D-101) through `scopeSql`, like every other query; a
 *   line's environment is its resource's, or its ingest key's (trace-less lines included).
 * - Window: `fromUnixMs` (default: 24 hours before now) to `toUnixMs` (default: open). The `time`
 *   column (the partition key) bounds the scan, so partitions outside the window are not read.
 * - `text`: `match=words` is PostgreSQL full text search (`to_tsvector('simple', body)`, GIN
 *   index, `websearch_to_tsquery`); `match=substring` is a case-insensitive ILIKE over the window
 *   (D-149: by the "C" collation for ASCII text; the README has an optional index for it).
 * - Paging: cursor on `(time_ns, trace_id, record_hash)`, the index order, so pages are stable
 *   while lines arrive. Cursor `l<time_ns>.<trace id or ->.<record hash>`; one that cannot be
 *   decoded is a 400.
 * - The statement is limited to `STATEMENT_TIMEOUT_MS`: a slow scan answers 503 asking for a
 *   narrower window.
 */
import { HttpException, Inject, Injectable } from "@nestjs/common";
import type {
  ApiError,
  LogSearchDropped,
  LogSearchRecord,
  LogSearchResponse,
} from "@nestrix-js/protocol";
import type pg from "pg";
import type { ServerConfig } from "../config.js";
import { SERVER_CONFIG } from "../config.module.js";
import { STORAGE_READ_POOL } from "../storage/storage.module.js";
import type { Values } from "./params.js";
import { scopeOf, scopeSql } from "./scope.js";

export const STATEMENT_TIMEOUT_MS = 15_000;
const DEFAULT_WINDOW_MS = 24 * 3_600_000;
/** The newest lines, in which a filter without an index is tried first. */
const NEWEST = 20_000;
const SEVERITY_MIN: Record<string, number> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};
/** From this level on there is an index (`logs_errors_time_idx`). */
const ERROR = 17;
const CURSOR = /^l(\d{1,19})\.([0-9a-f]{0,32})\.([0-9a-f]{64})$/;

interface Position {
  timeNs: string;
  traceId: string;
  hash: string;
}

export function logCursor(p: Position): string {
  return `l${p.timeNs}.${p.traceId}.${p.hash}`;
}

export function decodeLogCursor(cursor: string): Position | undefined {
  const m = CURSOR.exec(cursor);
  if (m === null) return undefined;
  if (m[2] !== "" && m[2]?.length !== 32) return undefined;
  if (BigInt(m[1] as string) > 2n ** 63n - 1n) return undefined;
  return {
    timeNs: m[1] as string,
    traceId: m[2] as string,
    hash: m[3] as string,
  };
}

/** Escapes `\`, `%` and `_` for an ILIKE pattern written with `ESCAPE '\'`. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}

/** 503 with `Retry-After`: too many log searches are running (the filter sets the header). */
export class LogSearchBusyException extends HttpException {
  readonly retryAfterSeconds = 1;
  constructor() {
    const body: ApiError = {
      error: {
        code: "unavailable",
        message: "Too many log searches are running. Retry in a moment.",
      },
    };
    super(body, 503);
  }
}

function badRequest(message: string): HttpException {
  const body: ApiError = { error: { code: "bad_request", message } };
  return new HttpException(body, 400);
}

interface Row {
  trace_id: string;
  span_id: string | null;
  time_ns: string;
  record_hash: string;
  severity_number: number;
  severity_text: string;
  body: string;
  context: string | null;
  service_name: string;
  truncated: boolean;
  trace_exists: boolean;
}

@Injectable()
export class LogSearchService {
  private active = 0;

  constructor(
    @Inject(STORAGE_READ_POOL) private readonly pool: pg.Pool,
    @Inject(SERVER_CONFIG) private readonly config: ServerConfig,
  ) {}

  async search(
    v: Values,
    nowMs: number = Date.now(),
  ): Promise<LogSearchResponse> {
    const values: unknown[] = [];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };
    const from =
      typeof v.fromUnixMs === "number"
        ? v.fromUnixMs
        : nowMs - DEFAULT_WINDOW_MS;
    const to = typeof v.toUnixMs === "number" ? v.toUnixMs : undefined;
    if (to !== undefined && to < from) {
      throw badRequest(
        'Query parameter "toUnixMs" must not be before "fromUnixMs".',
      );
    }
    // What an index in the order of the list has, and the rest.
    const range: string[] = [`l.time >= to_timestamp(${add(from / 1000)})`];
    const where: string[] = [];
    if (to !== undefined)
      range.push(`l.time <= to_timestamp(${add(to / 1000)})`);
    // The data scope (issue #28, D-101): service and environment, the way every query applies it.
    const { service, environment } = scopeOf(v);
    range.push(...scopeSql({ service }, add, "l"));
    where.push(...scopeSql({ environment }, add, "l"));
    if (typeof v.severity === "string") {
      const least = SEVERITY_MIN[v.severity] as number;
      (least >= ERROR ? range : where).push(
        `l.severity_number >= ${add(least)}`,
      );
    }
    if (typeof v.traceId === "string")
      where.push(`l.trace_id = ${add(v.traceId)}`);
    if (typeof v.text === "string" && v.match === "substring") {
      const like = (text: string) =>
        `ILIKE ${add(likePattern(text))} ESCAPE '\\'`;
      // Lowercasing each line by the rules of its language is most of a scan. ASCII text needs only
      // "C", which knows A to Z; it no longer finds an `İ` or a Kelvin sign by `i` or `k` (D-149).
      // Of another text the longest part in ASCII is looked for first: few lines have it.
      const ascii = (v.text.match(/[\x20-\x7e]+/g) ?? []).reduce(
        (a, b) => (b.length > a.length ? b : a),
        "",
      );
      if (ascii !== "") where.push(`l.body COLLATE "C" ${like(ascii)}`);
      if (ascii !== v.text) where.push(`l.body ${like(v.text)}`);
    } else if (typeof v.text === "string") {
      where.push(
        `to_tsvector('simple', l.body) @@ websearch_to_tsquery('simple', ${add(v.text)})`,
      );
    }
    if (typeof v.before === "string") {
      const at = decodeLogCursor(v.before);
      if (at === undefined)
        throw badRequest('Query parameter "before" is not a valid cursor.');
      range.push(
        `(l.time_ns, l.trace_id, l.record_hash) < (${add(at.timeNs)}::bigint, ${add(at.traceId)}, ${add(at.hash)})`,
      );
    }
    const limit = typeof v.limit === "number" ? v.limit : 100;
    const size = add(limit + 1);
    const order =
      "ORDER BY l.time_ns DESC, l.trace_id DESC, l.record_hash DESC";
    const read = (table: string, conditions: readonly string[]) =>
      `SELECT l.trace_id, l.span_id, l.time_ns::text AS time_ns, l.record_hash,
              l.severity_number, l.severity_text, l.body, l.context, l.service_name, l.truncated,
              (l.trace_id <> '' AND EXISTS (SELECT 1 FROM traces t WHERE t.trace_id = l.trace_id))
                AS trace_exists
         FROM ${table} l
        WHERE ${conditions.join(" AND ")}
        ${order}
        LIMIT ${size}`;
    const sql = read("logs", [...range, ...where]);
    // Without one PostgreSQL walks the lines in order until the page is full. That is every line of
    // the range when the newest are all of other environments, and takes ten times as long as
    // reading the table. So it walks only the newest.
    const walks =
      where.length > 0 && v.text === undefined && v.traceId === undefined;

    // At most `searchConcurrency` scans at once per process: each can run for the whole
    // statement timeout on a pooled connection, which ingest and the other queries share.
    if (this.active >= this.config.logStore.searchConcurrency) {
      throw new LogSearchBusyException();
    }
    this.active++;
    let rows: Row[];
    try {
      rows = walks
        ? await this.run(
            read(
              `(SELECT * FROM logs l WHERE ${range.join(" AND ")} ${order} LIMIT ${NEWEST})`,
              where,
            ),
            values,
          )
        : [];
      if (rows.length <= limit) rows = await this.run(sql, values, !walks);
    } finally {
      this.active--;
    }

    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const dropped = await this.dropped(from, to ?? nowMs);
    return {
      items: page.map(toRecord),
      older:
        more && last
          ? logCursor({
              timeNs: last.time_ns,
              traceId: last.trace_id,
              hash: last.record_hash,
            })
          : null,
      capture: this.config.logStore.mode,
      dropped,
    };
  }

  /** One statement in its own transaction with the statement timeout; a timeout is a 503. */
  private async run(
    sql: string,
    values: unknown[],
    inOrder = true,
  ): Promise<Row[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}${inOrder ? "" : "; SET LOCAL enable_indexscan = off"}`,
      );
      const rows = (await client.query<Row>(sql, values)).rows;
      await client.query("COMMIT");
      return rows;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is released below.
      }
      if ((error as { code?: string }).code === "57014") {
        const body: ApiError = {
          error: {
            code: "unavailable",
            message:
              "The log search took too long. Use a shorter time range or more filters.",
          },
        };
        throw new HttpException(body, 503);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /** Drops counted on the UTC days the window touches (day granularity). */
  private async dropped(
    fromMs: number,
    toMs: number,
  ): Promise<LogSearchDropped> {
    const out: LogSearchDropped = {
      total: 0,
      rateCap: 0,
      traceCap: 0,
      outOfRange: 0,
    };
    try {
      const { rows } = await this.pool.query<{ reason: string; n: string }>(
        `SELECT reason, sum(dropped)::text AS n FROM log_drops
          WHERE day >= (to_timestamp($1) AT TIME ZONE 'UTC')::date
            AND day <= (to_timestamp($2) AT TIME ZONE 'UTC')::date
          GROUP BY reason`,
        [fromMs / 1000, toMs / 1000],
      );
      for (const r of rows) {
        const n = Number(r.n);
        if (r.reason === "rate_cap") out.rateCap = n;
        else if (r.reason === "trace_cap") out.traceCap = n;
        else if (r.reason === "out_of_range") out.outOfRange = n;
      }
      out.total = out.rateCap + out.traceCap + out.outOfRange;
    } catch {
      // The indicator is best effort; the lines themselves were read.
    }
    return out;
  }
}

function toRecord(r: Row): LogSearchRecord {
  const ns = BigInt(r.time_ns);
  const item: LogSearchRecord = {
    id: logCursor({
      timeNs: r.time_ns,
      traceId: r.trace_id,
      hash: r.record_hash,
    }),
    timeUnixMs: Number(ns / 1_000n) / 1_000,
    timeUnixNano: r.time_ns,
    severity: r.severity_number,
    level: r.severity_text,
    message: r.body,
    service: r.service_name,
    truncated: r.truncated,
  };
  if (r.context !== null) item.context = r.context;
  if (r.trace_id !== "") {
    item.traceId = r.trace_id;
    item.traceExists = r.trace_exists;
  }
  if (r.span_id !== null) item.spanId = r.span_id;
  return item;
}
