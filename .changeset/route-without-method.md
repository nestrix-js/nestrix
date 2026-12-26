---
"@nestrix-js/ui": patch
---

SLOs and alert rules explain what a route is: the path without the method. The standalone server refuses `GET /orders` with that explanation; before, it saved a rule that never counted a request.
