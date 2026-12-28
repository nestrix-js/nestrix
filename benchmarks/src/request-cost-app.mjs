// The app of request-cost.mjs: `GET /work` makes 30 instrumented method calls, sync and async,
// nested up to four deep, and 8 `pg` queries, as a list page of a business application does. The
// queries go through the real `pg` and `pg-pool`; only the socket is replaced, so no database runs
// and none of its cost is counted. `GET /work?fail=1` fails after them (used to compare exports).
// Environment: PORT, BENCH_ENDPOINT, BENCH_NESTRIX (off | on), BENCH_SAMPLE_RATE,
// BENCH_COMPRESSION. Talks to its parent over IPC: `gc`, `cpu`, `profile-start`, `profile-stop` and `stop`.
import "reflect-metadata";
import { writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { Controller, Get, Inject, Injectable, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import pg from "pg";

// Before Nestrix wraps them.
pg.Client.prototype.connect = (callback) => setImmediate(callback, null);
pg.Client.prototype.query = (_config, values, callback) => {
  const done = typeof values === "function" ? values : callback;
  const result = { rows: [{ id: 1, total: 3 }], rowCount: 1 };
  if (done !== undefined) return void setImmediate(done, null, result);
  return new Promise((resolve) => setImmediate(resolve, result));
};
// pg-pool calls these on every checkout; on a socket that never connects they add a listener.
pg.Client.prototype.ref = () => {};
pg.Client.prototype.unref = () => {};
const pool = new pg.Pool({
  host: "db.internal",
  port: 5432,
  database: "bench",
  user: "bench",
  max: 20,
});

/** Applies class decorators and constructor injection without a TypeScript build. */
function injectable(target, ...tokens) {
  tokens.forEach((token, i) => {
    Inject(token)(target, undefined, i);
  });
  Injectable()(target);
  return target;
}

const LIST =
  'select "invoices"."id", "invoices"."number", "invoices"."status", "invoices"."total", "invoices"."created_at", "invoices"."updated_at" from "invoices" where ("invoices"."organization_id" = $1 and "invoices"."status" in ($2, $3, $4)) order by "invoices"."created_at" desc limit $5';

class InvoicesRepository {
  async list(organization) {
    return (await pool.query(LIST, [organization, "a", "b", "c", 25])).rows;
  }
  async count(organization) {
    return (
      await pool.query(
        'select count(*) as "total" from "invoices" where "invoices"."organization_id" = $1',
        [organization],
      )
    ).rows[0].total;
  }
  async customer(id) {
    return (
      await pool.query({
        text: 'select "id", "name", "email" from "customers" where "customers"."id" = $1',
        values: [id],
      })
    ).rows[0];
  }
  async inTransaction(work) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } finally {
      client.release();
    }
  }
}
injectable(InvoicesRepository);

class SettingsService {
  get(key) {
    return key.length;
  }
  async load(user) {
    return (
      await pool.query('select * from "settings" where "user_id" = $1', [user])
    ).rows;
  }
}
injectable(SettingsService);

class PermissionsService {
  constructor(settings) {
    this.settings = settings;
  }
  can(action) {
    return this.settings.get(action) > 0;
  }
  async forUser(user) {
    await this.settings.load(user);
    return ["read", "list", "export"].every((action) => this.can(action));
  }
}
injectable(PermissionsService, SettingsService);

class FormatService {
  money(value) {
    return `${value}.00`;
  }
  row(row) {
    return { ...row, total: this.money(row.total) };
  }
}
injectable(FormatService);

class InvoicesService {
  constructor(repository, permissions, settings, format) {
    this.repository = repository;
    this.permissions = permissions;
    this.settings = settings;
    this.format = format;
  }
  async page(organization, fail) {
    await this.permissions.forUser(1);
    const [rows, total] = await Promise.all([
      this.repository.list(organization),
      this.repository.count(organization),
    ]);
    const customers = [];
    for (const id of [1, 2]) customers.push(await this.customer(id));
    await this.repository.inTransaction((client) =>
      client.query('update "views" set "seen_at" = now() where "id" = $1', [1]),
    );
    if (fail) await this.fail();
    const size = this.settings.get("pageSize");
    return {
      rows: [0, 1, 2, 3].map((id) => this.format.row({ ...rows[0], id })),
      total,
      size,
      customers,
    };
  }
  async customer(id) {
    this.permissions.can("customer");
    return this.repository.customer(id);
  }
  async eight() {
    let size = 0;
    for (let i = 0; i < 7; i++) size += this.settings.get("pageSize");
    return { size };
  }
  async fail() {
    throw new Error("the invoice does not balance");
  }
}
injectable(
  InvoicesService,
  InvoicesRepository,
  PermissionsService,
  SettingsService,
  FormatService,
);

class WorkController {
  constructor(invoices) {
    this.invoices = invoices;
  }
  work(req) {
    return this.invoices.page(1, req.url.includes("fail"));
  }
  one() {
    return { ok: true };
  }
  nine() {
    return this.invoices.eight();
  }
}
Inject(InvoicesService)(WorkController, undefined, 0);
const { Req } = await import("@nestjs/common");
Req()(WorkController.prototype, "work", 0);
Get("work")(
  WorkController.prototype,
  "work",
  Object.getOwnPropertyDescriptor(WorkController.prototype, "work"),
);
for (const name of ["one", "nine"]) {
  Get(name)(
    WorkController.prototype,
    name,
    Object.getOwnPropertyDescriptor(WorkController.prototype, name),
  );
}
Controller()(WorkController);

const imports = [];
let instrument;
if (process.env.BENCH_NESTRIX === "on") {
  const { NestrixInstrument, NestrixModule } = await import(
    "@nestrix-js/nestjs"
  );
  instrument = NestrixInstrument;
  imports.push(
    NestrixModule.forRoot({
      ui: false,
      serviceName: "bench",
      sampleRate: Number(process.env.BENCH_SAMPLE_RATE ?? 1),
      methods: process.env.BENCH_METHODS || undefined,
      export: {
        otlp: {
          endpoint: process.env.BENCH_ENDPOINT,
          compression: process.env.BENCH_COMPRESSION,
        },
        // Large enough for this load, so every configuration exports all of its spans.
        queue: { maxQueueSize: 65_536, scheduledDelayMillis: 200 },
      },
    }),
  );
}
class BenchModule {}
Module({
  imports,
  controllers: [WorkController],
  providers: [
    InvoicesRepository,
    SettingsService,
    PermissionsService,
    FormatService,
    InvoicesService,
  ],
})(BenchModule);

const app = await NestFactory.create(BenchModule, {
  logger: false,
  instrument,
});
await app.listen(Number(process.env.PORT), "127.0.0.1");

let session;
process.on("message", async (message) => {
  if (message.type === "gc") {
    globalThis.gc();
    process.send({ type: "gc" });
  } else if (message.type === "cpu") {
    const thread = process.threadCpuUsage();
    process.send({
      type: "cpu",
      ...process.cpuUsage(),
      thread: thread.user + thread.system,
    });
  } else if (message.type === "profile-start") {
    session = new Session();
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    process.send({ type: "profile-start" });
  } else if (message.type === "profile-stop") {
    const { profile } = await session.post("Profiler.stop");
    writeFileSync(message.path, JSON.stringify(profile));
    process.send({ type: "profile-stop" });
  } else if (message.type === "stop") {
    await app.close();
    process.exit(0);
  }
});
process.send({ type: "ready" });
