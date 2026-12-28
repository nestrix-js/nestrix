---
"@nestrix-js/nestjs": patch
---

Server: the Overview and the route comparison no longer read every stored trace for their list of releases, at each opening and each refresh. The list comes from the per-minute counts: 0.07 s instead of 6 s with a million traces, and the database keeps in memory what the rest of the page needs.
