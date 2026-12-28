---
"@nestrix-js/nestjs": patch
---

A timer started inside a request or a job no longer adds spans to that trace for as long as the app runs. 10 seconds after the request or the job ended, each run of the timer gets a trace of its own, linked to the span it came from, and `sampleRate` decides on it anew. A database query or a Redis command made right in the timer's callback then gets no span, as outside any trace, unless `rootSpans` is on. Everything stays in the trace while the request or the job runs, and so does what a handler or a method does that goes on after it. Nothing changes when your app owns the OpenTelemetry SDK.
