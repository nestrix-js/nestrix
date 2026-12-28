---
"@nestrix-js/nestjs": patch
---

Server: the request list shows the newest requests again, and no longer reads every stored trace for it. It was sorted by the digits of a trace's number, so once a database had numbered 10, 100, 1,000, … traces, those starting with a 9 stayed on top.
