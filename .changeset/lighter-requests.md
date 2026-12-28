---
'@nestrix-js/nestjs': minor
---

Nestrix adds much less CPU to a request: in the benchmark, 9 µs instead of 21 with `methods: 'entry'` and 12 instead of 26 by default on a small request, 44 instead of 69 and 128 instead of 164 on one with 30 method calls and 8 queries. Spans are encoded soon after they end instead of waiting on the heap, HTTP handlers no longer need an interceptor when the app has `instrument: NestrixInstrument`, a pool query's config no longer slows `pg` down, and the request and pool-wait histograms are added up without the SDK's per-recording work.

With `instrument: NestrixInstrument`, an exception thrown by a guard is now recorded on the request's span, and a guard's 404 keeps its route name.
