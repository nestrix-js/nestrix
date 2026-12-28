---
"@nestrix-js/nestjs": patch
---

Server: the Queries page reads per-minute statistics of each statement, kept in the background from the stored spans, instead of 200,000 spans on every load, and long ranges are no longer cut to the newest calls. Its p95 is now an estimate, as on the other pages. Migration `0030` creates empty tables; the calls stored before are added after the start, and until then the page reads the spans as before.
