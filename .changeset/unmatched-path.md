---
"@nestrix-js/nestjs": patch
"@nestrix-js/ui": patch
"@nestrix-js/mcp": patch
---

A request that no route took (a static file, a 404) is shown with its path, `GET /favicon.ico`, in the request list, on its page and in the MCP tools, instead of its method alone. The statistics keep `(unmatched)`.
