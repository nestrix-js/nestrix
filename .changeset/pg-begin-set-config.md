---
"@nestrix-js/nestjs": minor
---

`integrations.pg.transactions: false` also leaves out a `BEGIN` sent in one query with only `SET LOCAL` or `SELECT set_config('…', '…', true)`, the usual start of a transaction with row-level security ([#110](https://github.com/nestrix-js/nestrix/issues/110), D-124). Sent with any other statement, or when it fails, it keeps its span.
