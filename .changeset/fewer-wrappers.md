---
'@nestrix-js/nestjs': minor
---

Methods without spans are no longer wrapped: those of library classes, of classes in `methods.exclude`, and of an app whose `forRootAsync` factory returns `enabled: false`. A call to one costs nothing now.
