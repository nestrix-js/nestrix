---
"@nestrix-js/nestjs": patch
---

Server: comparing the routes of two releases, and filtering the errors and their groups by an indexed attribute, no longer read the stored traces for it. They took 2 to 5 seconds after a restart (the list of errors 1.6) and take under one now, with the same answers. Migration `0034` adds a column to the table of errors and empties it; the errors are copied into it again in the background, about a minute for 10,000 of them on one CPU, and until then the error pages read the spans, as they did before that table.
