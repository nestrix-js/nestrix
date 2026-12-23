---
"@nestrix-js/nestjs": minor
---

Two options for apps that record many small spans per request ([#98](https://github.com/nestrix-js/nestrix/issues/98), D-119), both off by default. `methods.minDurationMs` leaves out the span of a call that was shorter, did not fail and had no child span, log line or attribute; the Classes page still counts it. `integrations.pg.transactions: false` leaves out `BEGIN`, `COMMIT` and other transaction control unless it fails.
