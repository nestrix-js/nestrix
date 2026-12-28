---
"@nestrix-js/nestjs": patch
---

Server: why a route got slower ("explain") reads the spans of its traces one trace at a time. For thousands of traces PostgreSQL read every span of the period instead, and the page ended in a timeout on a large database.
