---
"@nestrix-js/ui": patch
---

Dashboard: moving between pages shows the last answer at once and refreshes it behind. The Overview, the Errors page and the menu share one request instead of three, the Metrics page keeps its charts when the minute changes, and pointing at a page in the menu already asks for it. When a refresh fails, a notice says so and from when the shown data is.
