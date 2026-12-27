// D-134: with gzip on, traces, logs and metrics arrive compressed and whole: the batch a full answer
// (503) sent back, and what only the flush at shutdown sends.
import "reflect-metadata";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { trace } from "@opentelemetry/api";
import { expect, it } from "vitest";
import { emitLog } from "../src/logs/emit.js";
import { getLogSink } from "../src/logs/sink.js";
import { NestrixModule } from "../src/nestrix.module.js";
import { readTraceRequest } from "./otlp-protobuf.js";

interface Post {
  path: string;
  encoding: string | undefined;
  answered: number;
  text: string;
}

it("retries and the final flush send whole gzip bodies, for every signal", async () => {
  const posts: Post[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = req.url ?? "";
      const answered = posts.some((p) => p.path === path) ? 200 : 503;
      const encoding = req.headers["content-encoding"];
      const body = Buffer.concat(chunks);
      const sent = encoding === "gzip" ? gunzipSync(body) : body;
      const text =
        path === "/v1/traces"
          ? JSON.stringify(readTraceRequest(sent))
          : sent.toString();
      posts.push({ path, encoding, answered, text });
      res.writeHead(answered, {
        "content-type": "application/json",
        "retry-after": "0",
      });
      res.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  @Module({
    imports: [
      NestrixModule.forRoot({
        ui: false,
        logs: { export: true },
        export: {
          otlp: { endpoint: `http://127.0.0.1:${port}`, compression: "gzip" },
          // Nothing is sent before the app closes.
          queue: { scheduledDelayMillis: 60_000 },
        },
      }),
    ],
  })
  class App {}
  const app = await NestFactory.createApplicationContext(App, {
    logger: false,
  });
  try {
    // The log exporter is loaded after the start.
    await expect.poll(() => getLogSink()).toBeDefined();
    for (let i = 0; i < 300; i++) {
      trace.getTracer("t").startSpan(`span-${i}-end`).end();
      emitLog({ level: "log", message: `log-${i}-end` });
    }
    expect(posts).toEqual([]);
  } finally {
    await app.close();
    server.closeAllConnections();
    server.close();
  }

  for (const path of ["/v1/traces", "/v1/logs", "/v1/metrics"]) {
    const sent = posts.filter((p) => p.path === path);
    expect(sent.map((p) => [p.encoding, p.answered])).toEqual([
      ["gzip", 503],
      ["gzip", 200],
    ]);
    expect(sent[1]?.text).toBe(sent[0]?.text);
    expect(() => JSON.parse(sent[1]?.text ?? "")).not.toThrow();
  }
  const text = posts.map((p) => p.text).join();
  for (let i = 0; i < 300; i++) {
    expect(text).toContain(`"span-${i}-end"`);
    expect(text).toContain(`"log-${i}-end"`);
  }
});
