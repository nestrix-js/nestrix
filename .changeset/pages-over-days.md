---
"@nestrix-js/nestjs": patch
"@nestrix-js/ui": patch
---

Server: the pages that were still slow over days on a store of 20 million spans answer in about a second or less after a restart, and in under half a second after that: the list of errors, "why did this route change", the charts of histogram metrics, and the logs of an environment that wrote little lately. They took 2 to 15 seconds after a restart. "Why did this route change" now compares a sample of about 200 traces from all over each side instead of the newest 2,000, and says of how many (`total` in the answer): the newest 2,000 of a busy route were its last few minutes, whatever the window. An error in fewer than about one request in a hundred can be missing from the sample. Migration `0033` adds two empty columns to `metric_hours` and blocks nothing; the hours of histograms stored before are added up again in the background, within a minute or so.

API: the `series` of `GET /api/v1/routes` leaves out the buckets without requests, which made the answer megabytes for hundreds of routes over 7 days. A client that draws it puts them back: `windowMinutes` and `bucketMs` say how many there are, from `fromUnixMs` on. The dashboard does so.
