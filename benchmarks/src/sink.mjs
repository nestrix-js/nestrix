// A separate process standing in for the OTLP backend, so its CPU is not in the app's numbers.
//   node sink.mjs sink       answers 200 `{}` to POST /v1/traces, counts requests, bytes and spans
//   node sink.mjs blackhole  accepts the request and never answers; counts requests that arrived
// Started by lib.mjs with an IPC channel: it reports `{ type: "listening", port }` and answers
// `{ type: "stats" }` with `{ type: "stats", posts, bytes, spans, open, connections, maxOpen }`.
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";

/** The nested messages in one field of a protobuf message whose fields are all length-delimited. */
function messages(bytes, field) {
  const found = [];
  let at = 0;
  while (at < bytes.length) {
    const tag = bytes[at++];
    let size = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = bytes[at++];
      size += (byte & 127) * scale;
      if (byte < 128) break;
    }
    if (tag === field * 8 + 2) found.push(bytes.subarray(at, at + size));
    at += size;
  }
  return found;
}

const mode = process.argv[2] ?? "sink";
let posts = 0;
let bytes = 0;
let spans = 0;
let open = 0;
let maxOpen = 0;
let connections = 0;

let sockets = 0;
const server = createServer((req, res) => {
  open++;
  res.on("close", () => {
    open--;
  });
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    posts++;
    const body = Buffer.concat(chunks);
    bytes += body.length;
    if (mode === "blackhole") return; // never answer
    try {
      const sent =
        req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
      if (req.headers["content-type"] === "application/x-protobuf") {
        // ExportTraceServiceRequest: resource_spans = 1, scope_spans = 2, spans = 2.
        for (const rs of messages(sent, 1))
          for (const ss of messages(rs, 2)) spans += messages(ss, 2).length;
      } else {
        for (const rs of JSON.parse(sent).resourceSpans ?? [])
          for (const ss of rs.scopeSpans ?? []) spans += ss.spans?.length ?? 0;
      }
    } catch {
      // not a trace export: count the post and bytes only
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});

// Simultaneous TCP connections, counted at accept and at close (keep-alive sockets included).
server.on("connection", (socket) => {
  sockets++;
  connections++;
  if (sockets > maxOpen) maxOpen = sockets;
  socket.on("close", () => {
    sockets--;
  });
});

server.listen(0, "127.0.0.1", () => {
  process.send?.({ type: "listening", port: server.address().port });
});

process.on("message", (m) => {
  if (m?.type === "stats")
    process.send?.({
      type: "stats",
      posts,
      bytes,
      spans,
      open,
      connections,
      maxOpen,
    });
});
process.on("disconnect", () => process.exit(0));
