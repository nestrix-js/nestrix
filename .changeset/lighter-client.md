---
'@nestrix-js/nestjs': minor
---

Less CPU and memory in your app for the same telemetry: 40 to 50% less CPU added per request in our benchmark (43 to 27 µs for a request with one method call, 320 to 154 µs for one with 30 calls and 8 queries). Spans are made and written by code of our own, traces are sent as protobuf instead of JSON, and finished requests are no longer kept in memory until the next major garbage collection.

If you send traces to a collector other than the Nestrix server, it must accept OTLP/HTTP in protobuf (`application/x-protobuf`), as the OTLP specification requires. `@opentelemetry/exporter-trace-otlp-http` is no longer installed with Nestrix: an app that imports it itself needs it in its own `package.json`.
