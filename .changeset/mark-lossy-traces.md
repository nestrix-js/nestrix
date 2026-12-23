---
"@nestrix-js/nestjs": minor
"@nestrix-js/ui": minor
---

A trace that lost spans to a full export queue says so ([#109](https://github.com/nestrix-js/nestrix/issues/109), D-126). The next span of the trace that is exported carries the count, and the trace page shows how many spans are missing and why. Before, such a trace looked complete. Upgrade the standalone server too: an older one shows the right number but blames `maxSpansPerTrace`.
