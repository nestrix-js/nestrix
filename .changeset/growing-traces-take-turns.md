---
"@nestrix-js/nestjs": patch
---

Server: pages no longer wait for traces that keep growing for as long as an app runs, such as a job with a timer in it. A few of them kept the CPU of a small server busy without a pause and made any page up to a second slower. Their new spans are in the numbers up to a few minutes later. The statistics of older traces that an upgrade adds are now added in shorter steps, with longer pauses while someone looks at the pages. No migration.
