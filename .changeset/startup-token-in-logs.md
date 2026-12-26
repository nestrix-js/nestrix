---
"@nestrix-js/nestjs": patch
---

The startup link of the dashboard is sent to a log server without its token (D-128). With `logs: { export: true }` and `NestrixLogger`, the whole link went out over OTLP. The terminal still shows it whole.
