---
"@nestrix-js/nestjs": patch
---

Nestrix costs an app less CPU per request (D-131). In a benchmark with 30 method calls and 8 `pg` queries a request, the CPU it adds is about a third lower with every request recorded, and about half at `sampleRate: 0.1`. What is recorded and exported stays the same. Below `sampleRate` 1, database calls are now held like method calls and become spans only if the trace is kept.
