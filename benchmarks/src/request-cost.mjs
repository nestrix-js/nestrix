// CPU of the app process per request (request-cost-app.mjs): `/work` is like a business
// application's, 30 method calls and 8 `pg` queries; `/one` and `/nine` do nothing but call 1 and 9
// methods. Nestrix is off, on (a collector on this machine, so not compressed), `remote` (on,
// gzipped, as for any other collector), `entry` (`remote` with `methods: 'entry'`), or `sampled` (on
// at a rate of 0.1); `upstream` is OpenTelemetry's auto-instrumentation, without spans for methods
// (and for `pg`, which the app replaces after it: not for `/work`).
// Configurations alternate, one fresh process each, so a busy machine affects all of them alike.
//   node src/request-cost.mjs [--path=/work] [--configs=off,on,sampled] [--runs=3] [--duration=5]
//                             [--connections=8] [--name=request-cost] [--profile=<dir>]
import { fork } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closedPort,
  environmentInfo,
  load,
  mdTable,
  median,
  numberOption,
  option,
  parseArgs,
  round,
  startSink,
  upstreamArgv,
  writeResult,
} from "./lib.mjs";

const CONFIGS = {
  off: { BENCH_NESTRIX: "off" },
  on: { BENCH_NESTRIX: "on" },
  remote: { BENCH_NESTRIX: "on", BENCH_COMPRESSION: "gzip" },
  sampled: { BENCH_NESTRIX: "on", BENCH_SAMPLE_RATE: "0.1" },
  entry: {
    BENCH_NESTRIX: "on",
    BENCH_COMPRESSION: "gzip",
    BENCH_METHODS: "entry",
  },
  upstream: {
    BENCH_NESTRIX: "off",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_NODE_RESOURCE_DETECTORS: "none", // the cloud ones ask the network at start
    OTEL_METRICS_EXPORTER: "none",
    OTEL_LOGS_EXPORTER: "none",
  },
};
const CALLS = {
  "/work": "30 method calls and 8 `pg` queries",
  "/one": "1 method call",
  "/nine": "9 method calls",
};

const args = parseArgs();
const configs = String(option(args, "configs", "off,on,sampled")).split(",");
const path = String(option(args, "path", "/work"));
const runs = numberOption(args, "runs", 3);
const duration = numberOption(args, "duration", 5);
const connections = numberOption(args, "connections", 8);
const name = String(option(args, "name", "request-cost"));
const profileDir = option(args, "profile", undefined);
const appFile = join(
  dirname(fileURLToPath(import.meta.url)),
  "request-cost-app.mjs",
);

function reply(child, type) {
  return new Promise((resolve, reject) => {
    const onExit = () => reject(new Error("the app exited"));
    child.once("exit", onExit);
    const onMessage = (message) => {
      if (message.type !== type) return;
      child.off("message", onMessage);
      child.off("exit", onExit);
      resolve(message);
    };
    child.on("message", onMessage);
  });
}

function ask(child, message) {
  const answer = reply(child, message.type);
  child.send(message);
  return answer;
}

/** Microseconds of CPU per request in one fresh process, all of it and the main thread's. */
async function measure(config, run) {
  const sink = await startSink("sink");
  const port = await closedPort();
  const child = fork(appFile, [], {
    execArgv: [
      "--expose-gc",
      ...(config === "upstream" ? await upstreamArgv() : []),
    ],
    env: {
      ...process.env,
      ...CONFIGS[config],
      PORT: String(port),
      BENCH_ENDPOINT: sink.url,
      OTEL_EXPORTER_OTLP_ENDPOINT: config === "upstream" ? sink.url : undefined,
    },
  });
  try {
    await reply(child, "ready");
    const request = { port, paths: [path], connections };
    await load({ ...request, duration: 2 }); // JIT and caches
    // A full collection drops compiled code: the time to compile it again is not the request's.
    await ask(child, { type: "gc" });
    await load({ ...request, duration: 1.5 });
    if (profileDir !== undefined) await ask(child, { type: "profile-start" });
    const before = await ask(child, { type: "cpu" });
    const result = await load({ ...request, duration });
    const after = await ask(child, { type: "cpu" });
    if (profileDir !== undefined) {
      const file = join(String(profileDir), `${name}-${config}-${run}.json`);
      await ask(child, { type: "profile-stop", path: file });
    }
    if (result.non2xx + result.errors > 0) throw new Error("requests failed");
    return {
      all:
        (after.user + after.system - before.user - before.system) /
        result.requests,
      main: (after.thread - before.thread) / result.requests,
    };
  } finally {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null) {
      child.send({ type: "stop" });
      await exited;
    }
    await sink.stop();
  }
}

const results = Object.fromEntries(configs.map((config) => [config, []]));
for (let run = 1; run <= runs; run++) {
  for (const config of configs) {
    const { all, main } = await measure(config, run);
    results[config].push(round(all, 1));
    console.log(
      `run ${run} ${config}: ${round(all, 1)} us, ${round(main, 1)} on the main thread`,
    );
  }
}
const off = results.off === undefined ? undefined : median(results.off);
const table = mdTable(
  ["configuration", "CPU per request (us, median)", "added", "runs"],
  configs.map((config) => {
    const cpu = median(results[config]);
    return [
      config,
      round(cpu, 1),
      off === undefined || config === "off" ? "" : round(cpu - off, 1),
      results[config].join(", "),
    ];
  }),
);
console.log(table);
writeResult(
  name,
  {
    environment: environmentInfo(),
    path,
    runs,
    duration,
    connections,
    results,
  },
  `# CPU per request\n\n${CALLS[path]} a request, ${connections} callers at once (\`src/request-cost.mjs\`).\n\n${table}\n`,
);
