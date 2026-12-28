---
"@nestrix-js/nestjs": patch
"@nestrix-js/ui": patch
"@nestrix-js/mcp": patch
---

Server and dashboard: the request list with filters that few requests match, such as one service and **Failed only**, no longer reads every stored trace. The server looks from the newest to the oldest and stops after about a second with what it found; the list then says up to when it looked, and **Load older** goes on from there. In the query API such a page of `traces` has `searchedToUnixMs`, can have fewer items than `limit`, and is not the last one while `older` is set. The MCP tools go on by themselves.
