---
"@nestrix-js/nestjs": patch
---

Nestrix costs an app less CPU per request (D-132). On five routes of a real app with every request recorded, the CPU it adds fell by 21 to 44%; in a benchmark with 30 method calls and 8 `pg` queries a request, by about a third, and by about half at `sampleRate: 0.1`. What is recorded and exported stays the same. Below `sampleRate` 1, database calls are now held like method calls and become spans only if the trace is kept.
