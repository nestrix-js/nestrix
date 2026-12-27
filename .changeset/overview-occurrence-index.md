---
'@nestrix-js/nestjs': patch
---

Server: the Overview, the error list and the error groups read error occurrences from an index of their own. They read every failed span before, and with many of those the Overview could time out on a small server. The packages themselves do not change.
