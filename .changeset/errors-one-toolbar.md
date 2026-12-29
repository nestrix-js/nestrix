---
"@nestrix-js/nestjs": patch
"@nestrix-js/ui": patch
---

Both views of the Errors page have the same controls in the same places, and switching between them keeps the time window, the route, the attribute and the type. Every event had no time window, so it listed old errors while Grouped, which looks at the last 15 minutes, said there were none.

`GET errors` accepts `windowMinutes` (without it: every stored error, as before) and `GET errors/groups` accepts `route`. Links to the errors of a route carry the window of the page they are on.
