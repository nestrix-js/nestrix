---
"@nestrix-js/nestjs": patch
---

Server: the error groups, on the Overview and the Errors page, no longer slow down with the size of the database. The occurrences they are made of have a table of their own (migration `0029`), kept in the background and dropped with the spans, so a read of 10,000 errors takes a few hundred pages in place of 157,000. Occurrences stored before the upgrade are copied after the start, newest first; until then the pages read as before.
