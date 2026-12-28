---
"@nestrix-js/nestjs": patch
---

Server: Classes, the list of metrics and the charts of counters and gauges are fast over a day and more. Their minutes are also kept by the hour, and a long range reads those. The numbers are the same. A metric's chart over 7 days now has a point an hour, as the other pages, instead of one each 28 minutes; `stepMs` still takes any other. The hours stored before the upgrade are added up in the background, in about a minute for each 4 million minutes, and the pages work as before until then.
