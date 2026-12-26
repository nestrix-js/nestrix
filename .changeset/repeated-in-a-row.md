---
"@nestrix-js/ui": patch
"@nestrix-js/nestjs": patch
"@nestrix-js/mcp": patch
---

A timer is no longer reported as a repeated query (D-130). A lock renewed every 10 seconds, or a poll in a long job, showed on the Overview as "Something runs one query 32 times in one request". Now only calls in a row count, with less than a second between them, on the Overview, the Queries page, a trace and in the MCP server. A scheduled job or a queue's is named: "MailJob.run runs one query 6 times in one run".
