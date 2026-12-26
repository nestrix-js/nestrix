---
"@nestrix-js/nestjs": minor
---

`@OnOutboxMessage()` handlers of `@nestjs/outbox` are traced. With `NestrixInstrument`, each delivery is a trace of its own, named by topic and consumer (`outbox order.placed (order-mails)`), with the message id, the attempt and everything the handler does under it; before, a handler ran outside any trace and left nothing. A handler that throws makes a failed trace. The payload and the headers are never recorded. The traces are under the Jobs type filter; the standalone server needs no update.
