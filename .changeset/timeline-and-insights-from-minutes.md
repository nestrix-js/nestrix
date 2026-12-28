---
"@nestrix-js/nestjs": patch
---

Server: the timeline over the request list and the error insights read the per-minute statistics instead of every stored trace: on a million traces 0.3 s and less instead of 1 to 8. With a filter those statistics do not have (status, search, user, duration, type), the timeline still reads the traces.
