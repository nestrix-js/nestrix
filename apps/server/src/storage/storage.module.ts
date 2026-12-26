/**
 * Nest wiring of the storage: the pg `Pool`, the Drizzle handle, migrations and partitions at
 * start, the ingest writer, and an orderly shutdown.
 *
 * ```ts
 * // app.module.ts: replaces the in-memory sink provider
 * imports: [StorageModule.forRoot({ sinkToken: INGEST_SINK })]
 * ```
 *
 * `forRoot` is global, so the query API can inject `STORAGE_DB` (Drizzle, `StorageDb`),
 * `STORAGE_POOL` (pg `Pool`: ingest and writes), `STORAGE_READ_POOL` (the dashboard's reads) and
 * `STORAGE_PROBE_POOL` (`/readyz`) anywhere (D-135). Start-up fails with a clear error when the database is
 * unreachable, a migration fails, or an applied migration was edited.
 */
import {
  type DynamicModule,
  Inject,
  type InjectionToken,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
} from "@nestjs/common";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runMigrations } from "./migrate.js";
import { PartitionManager } from "./partitions.js";
import { type StorageSchema, schema } from "./schema.js";
import { SpanRollups } from "./span-rollups.js";
import { PostgresIngestSink, type WriterOptions } from "./writer.js";

export const STORAGE_POOL = Symbol.for("nestrix.storage.pool");
/** The dashboard's reads: bounded in number, time and memory, so they cannot starve ingest (D-135). */
export const STORAGE_READ_POOL = Symbol.for("nestrix.storage.read-pool");
/** `/readyz` alone, so a busy pool does not take the server out of a load balancer. */
export const STORAGE_PROBE_POOL = Symbol.for("nestrix.storage.probe-pool");
export const STORAGE_DB = Symbol.for("nestrix.storage.db");
export const STORAGE_PARTITIONS = Symbol.for("nestrix.storage.partitions");
const STORAGE_OPTIONS = Symbol.for("nestrix.storage.options");

export type StorageDb = NodePgDatabase<StorageSchema>;

export interface StorageOptions {
  /** Default: `DATABASE_URL`. */
  databaseUrl?: string;
  /** Days kept before today. Default: `NESTRIX_RETENTION_DAYS`, else 7. */
  retentionDays?: number;
  /** Days of log lines kept (issue #17); at most `retentionDays`. Default: `retentionDays`. */
  logRetentionDays?: number;
  /** Also provide the writer under this token (the receiver's `IngestSink` token). */
  sinkToken?: InjectionToken;
  /** Pool size. Default 10. */
  poolMax?: number;
  /** Connections of the dashboard's reads, on top of `poolMax`. Default 4. */
  readPoolMax?: number;
  /** Longest one of the dashboard's statements may run. Default 30 s. */
  queryTimeoutMs?: number;
  writer?: WriterOptions;
  /** Partition maintenance interval. Default one hour. */
  maintenanceIntervalMs?: number;
  /** Migrations directory. Default `apps/server/migrations`. */
  migrationsDir?: string;
}

interface ResolvedStorageOptions {
  databaseUrl: string;
  retentionDays: number;
  logRetentionDays: number;
  poolMax: number;
  readPoolMax: number;
  queryTimeoutMs: number;
  writer: WriterOptions;
  maintenanceIntervalMs: number;
  migrationsDir?: string;
}

export function resolveStorageOptions(
  options: StorageOptions,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedStorageOptions {
  const databaseUrl = options.databaseUrl ?? env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error("storage: DATABASE_URL is not set");
  }
  const rawRetention = options.retentionDays ?? env.NESTRIX_RETENTION_DAYS ?? 7;
  const retentionDays = Number(rawRetention);
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 3650
  ) {
    throw new Error(
      `storage: NESTRIX_RETENTION_DAYS must be a whole number of days from 1 to 3650 (got ${JSON.stringify(rawRetention)})`,
    );
  }
  const resolved: ResolvedStorageOptions = {
    databaseUrl,
    retentionDays,
    logRetentionDays: Math.min(
      options.logRetentionDays ?? retentionDays,
      retentionDays,
    ),
    poolMax: options.poolMax ?? 10,
    readPoolMax: options.readPoolMax ?? 4,
    queryTimeoutMs: options.queryTimeoutMs ?? 30_000,
    writer: options.writer ?? {},
    maintenanceIntervalMs: options.maintenanceIntervalMs ?? 3_600_000,
  };
  if (options.migrationsDir !== undefined)
    resolved.migrationsDir = options.migrationsDir;
  return resolved;
}

const logger = new Logger("NestrixStorage");

/**
 * A pool of this server's connections. JIT is off on all of them: on large partitioned tables it
 * cost the dashboard's queries seconds of compilation each, and memory (D-135). Set per connection,
 * so it holds whatever the database's own settings are.
 */
export function createPool(
  config: pg.PoolConfig,
  settings: readonly string[] = [],
): pg.Pool {
  const set = ["jit = off", ...settings].map((s) => `SET ${s}`).join("; ");
  const pool = new pg.Pool({
    application_name: "nestrix-server",
    connectionTimeoutMillis: 10_000,
    ...config,
    // pg-pool waits for this before handing the connection out (@types/pg does not list it).
    onConnect: async (client: pg.ClientBase) => {
      // While a connection is checked out, pg-pool does not listen for its errors: a database that
      // drops it between two statements would end the process. The statement in flight, or the
      // next one, still fails.
      client.on("error", (error) =>
        logger.warn(`database connection failed: ${error.message}`),
      );
      await client.query(set);
    },
  } as pg.PoolConfig);
  // An idle client's error is emitted on the pool; unhandled, it would crash the process.
  pool.on("error", (error) =>
    logger.warn(`idle database connection failed: ${error.message}`),
  );
  return pool;
}

class StorageLifecycle
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  constructor(
    @Inject(STORAGE_POOL) private readonly pool: pg.Pool,
    @Inject(STORAGE_PARTITIONS) private readonly partitions: PartitionManager,
    @Inject(PostgresIngestSink) private readonly sink: PostgresIngestSink,
    @Inject(SpanRollups) private readonly rollups: SpanRollups,
    @Inject(STORAGE_READ_POOL) private readonly reads: pg.Pool,
    @Inject(STORAGE_PROBE_POOL) private readonly probe: pg.Pool,
  ) {}

  onApplicationBootstrap(): void {
    void this.rollups.start();
  }

  async onApplicationShutdown(): Promise<void> {
    this.partitions.stop();
    await this.rollups.stop();
    await this.sink.close(10_000);
    await Promise.all([this.pool.end(), this.reads.end(), this.probe.end()]);
  }
}

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: Nest dynamic modules are classes with static `forRoot`.
export class StorageModule {
  static forRoot(options: StorageOptions = {}): DynamicModule {
    const providers: Provider[] = [
      {
        provide: STORAGE_OPTIONS,
        useFactory: () => resolveStorageOptions(options),
      },
      {
        provide: STORAGE_POOL,
        inject: [STORAGE_OPTIONS],
        useFactory: (o: ResolvedStorageOptions) =>
          createPool({ connectionString: o.databaseUrl, max: o.poolMax }),
      },
      {
        provide: STORAGE_READ_POOL,
        inject: [STORAGE_OPTIONS],
        useFactory: (o: ResolvedStorageOptions) =>
          createPool(
            {
              connectionString: o.databaseUrl,
              max: o.readPoolMax,
              // A statement waits for a connection as long as one may run.
              connectionTimeoutMillis: o.queryTimeoutMs,
            },
            [
              `statement_timeout = ${o.queryTimeoutMs}`,
              // Each parallel worker takes its own work memory: on a small database server a few
              // pages opened together were killed for lack of memory.
              "max_parallel_workers_per_gather = 0",
            ],
          ),
      },
      {
        provide: STORAGE_PROBE_POOL,
        inject: [STORAGE_OPTIONS],
        useFactory: (o: ResolvedStorageOptions) =>
          createPool({
            connectionString: o.databaseUrl,
            max: 1,
            connectionTimeoutMillis: 2_000,
          }),
      },
      {
        provide: STORAGE_PARTITIONS,
        inject: [STORAGE_POOL, STORAGE_OPTIONS],
        useFactory: async (pool: pg.Pool, o: ResolvedStorageOptions) => {
          const migrations = await runMigrations(pool, o.migrationsDir);
          if (migrations.applied.length > 0) {
            logger.log(`applied migrations: ${migrations.applied.join(", ")}`);
          }
          const partitions = new PartitionManager(pool, {
            retentionDays: o.retentionDays,
            logRetentionDays: o.logRetentionDays,
            intervalMs: o.maintenanceIntervalMs,
            onError: (error) =>
              logger.warn(
                `partition maintenance failed (retried next run): ${(error as Error).message}`,
              ),
            onRun: ({ created, dropped }) => {
              if (created.length > 0)
                logger.log(`created partitions: ${created.join(", ")}`);
              if (dropped.length > 0)
                logger.log(
                  `dropped partitions (retention): ${dropped.join(", ")}`,
                );
            },
          });
          await partitions.start();
          return partitions;
        },
      },
      {
        provide: PostgresIngestSink,
        inject: [STORAGE_POOL, STORAGE_PARTITIONS, STORAGE_OPTIONS],
        useFactory: (
          pool: pg.Pool,
          partitions: PartitionManager,
          o: ResolvedStorageOptions,
        ) =>
          new PostgresIngestSink(pool, partitions, {
            ...o.writer,
            onError: (error, context) => {
              o.writer.onError?.(error, context);
              logger.warn(
                `${context}: ${(error as Error)?.message ?? String(error)}`,
              );
            },
          }),
      },
      {
        provide: SpanRollups,
        inject: [STORAGE_POOL, STORAGE_PARTITIONS],
        useFactory: (pool: pg.Pool, partitions: PartitionManager) =>
          new SpanRollups(pool, partitions, {
            onError: (error) =>
              logger.warn(
                `span rollups failed (tried again): ${(error as Error).message}`,
              ),
          }),
      },
      {
        provide: STORAGE_DB,
        inject: [STORAGE_POOL],
        useFactory: (pool: pg.Pool): StorageDb =>
          drizzle({ client: pool, schema }),
      },
      StorageLifecycle,
    ];
    const exported: InjectionToken[] = [
      STORAGE_POOL,
      STORAGE_READ_POOL,
      STORAGE_PROBE_POOL,
      STORAGE_DB,
      STORAGE_PARTITIONS,
      PostgresIngestSink,
      SpanRollups,
    ];
    if (options.sinkToken !== undefined) {
      providers.push({
        provide: options.sinkToken,
        useExisting: PostgresIngestSink,
      });
      exported.push(options.sinkToken);
    }
    return {
      module: StorageModule,
      global: true,
      providers,
      exports: exported,
    };
  }
}
