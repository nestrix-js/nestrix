---
'@nestrix-js/nestjs': minor
---

New: `methods: 'entry'` makes spans only for methods that start work of their own (a scheduled run, a queue job, an outbox message). Requests, queries, outgoing calls and errors are traced as before, for less CPU in your app.
