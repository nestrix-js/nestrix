---
"@nestrix-js/nestjs": patch
"@nestrix-js/ui": patch
---

The page of `(unmatched)`, the requests that no route took, shows them. The Routes page counted them, but their page, the request list, the timeline and the errors found none for `route=(unmatched)`, as they are stored without a route. On the standalone server, migration `0035` builds a small index for them; ingest waits for the seconds that takes.

The route page's picker offers every window the other pages do, and names the one in use: opened from a day or a week it said 15 minutes.
