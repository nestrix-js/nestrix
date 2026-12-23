---
"@nestrix-js/nestjs": minor
---

Far fewer spans and log records are lost under load, and what is lost is reported ([#109](https://github.com/nestrix-js/nestrix/issues/109), D-125, D-123).

Nestrix sent one batch at a time and waited for the answer, at most 512 spans per round trip. It now sends up to four at a time while exports succeed, and one at a time after a failure until one succeeds. In three load tests against an endpoint 300 ms away, 0.13.0 lost 29% to 63% of the spans and this version none, with the same default queue. `forceFlush()` now also waits for the exports already on the network.

Spans lost to a full export queue are no longer silent while exports succeed. Nestrix logs one warning when the queue starts dropping and one line with the count when it stops, `getExportStatus()` has `dropping` per signal, and `degraded` is `true` meanwhile. The docs say how to size `export.queue`, and how to put an OpenTelemetry Collector with a queue on disk in front of the server.
