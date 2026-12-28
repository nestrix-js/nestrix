---
"@nestrix-js/nestjs": patch
---

A timer started inside a request or a job no longer adds spans to that trace for as long as the app runs. What starts 10 seconds or more after the request or the job ended is a trace of its own, linked to the span it came from, and `sampleRate` decides on it anew. Work that finishes shortly after stays in the trace, and so does everything while the request or the job runs. Long work that nobody awaits is cut up in the same way: run it in `withSpan(name, fn, { root: true })` to keep it in one trace. Nothing changes when your app owns the OpenTelemetry SDK.
