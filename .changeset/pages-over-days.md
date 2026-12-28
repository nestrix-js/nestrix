---
"@nestrix-js/nestjs": patch
"@nestrix-js/ui": patch
---

Server: the list of errors, "why did this route change" and the chart of a histogram metric answer in under a second on a store of 20 million spans; after a restart they took up to 14, 15 and 3 seconds. "Why did this route change" now compares a sample of about 200 traces from all over each side instead of the newest 2,000, and says of how many (`total` in the answer): the newest 2,000 of a busy route were its last few minutes, whatever the window. The `series` of `GET /api/v1/routes` leaves out the buckets without requests, which made the answer megabytes for hundreds of routes over 7 days; a client that draws it puts them back from `fromUnixMs`, `toUnixMs` and `bucketMs`, as the dashboard does. Migration `0033` adds two empty columns to `metric_hours` and blocks nothing; the hours of histograms stored before are added up again in the background, within a minute or so.
