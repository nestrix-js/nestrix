---
"@nestrix-js/nestjs": patch
---

A failed BullMQ job attempt has one `exception` event on its `process` span again with BullMQ 6.7.14 and later, which record the error themselves ([#96](https://github.com/nestrix-js/nestrix/issues/96)). It now carries the error's type and stack, a job that fails on a 4xx still counts as a failure, and attempts that throw the same error object each count.
