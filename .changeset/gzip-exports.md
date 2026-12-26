---
"@nestrix-js/nestjs": minor
---

Exports to another machine are compressed with gzip: traces, logs and metrics. On one real app that was 18 times less traffic, for about 3% more CPU a request. Exports to `localhost` stay uncompressed. `OTEL_EXPORTER_OTLP_COMPRESSION=none`, its per-signal forms or the new option `export.otlp.compression` turn it off. Every OTLP receiver must accept gzip; if yours does not, set `none`.
