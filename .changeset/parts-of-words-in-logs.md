---
"@nestrix-js/nestjs": patch
---

Server: searching the logs for a part of a word (`match=substring`) takes half the time when the text is plain ASCII. The answers are the same, except that `i` no longer finds `İ`, nor `k` the Kelvin sign. An optional PostgreSQL index makes it much faster still; the server's README has the statement and what it costs.
