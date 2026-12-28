---
"@nestrix-js/nestjs": patch
---

Server: every filter of the request list and its timeline is fast, also one that few requests match, and any two together. They no longer read each stored trace. The answers are the same, and the list gets to the oldest trace where it used to stop on the way. The traces stored before the upgrade are added in the background, in about six minutes for a million on one CPU; until then the filters work as before.
