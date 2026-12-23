---
"@nestrix-js/nestjs": minor
---

Spans lost to a full export queue are no longer silent while exports succeed ([#109](https://github.com/nestrix-js/nestrix/issues/109), D-123). Nestrix logs one warning when the queue starts dropping and one line with the count when it stops, `getExportStatus()` has `dropping` per signal, and `degraded` is `true` meanwhile. The docs say how to size `export.queue`.
