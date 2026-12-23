# Dashboard tour

A walk through every page, in the order of the menu on the left (it folds to icons), saying what each one answers and where its numbers come from. Every page has the same layout: a header with the title, one line on what the page answers, a label that says **counted before sampling** or **from sampled traces** (explained in [Sampling notes](/guide/dashboard#sampling-notes)), and the page's controls. The Overview starts with what to fix, the Requests page with the list and a single request with its waterfall; the other pages have a strip of KPI tiles, then charts, then tables. Worse is red or amber, better is green, and arrows and words always say it too. The pages work in dark and light themes and at phone width. Where an answer has no previous window or no data for a number, the page shows "—" instead of inventing one. The [Dashboard](/guide/dashboard) page has the details and the options.

## Overview

*What should I fix first?* A list in plain words, most urgent first: routes that fail, what got slower or fails more than in the window before, a query repeated in one request, slow routes. Each has a button to the place to look; with none it says "Nothing needs fixing". Below it, requests and failures over time, response time (typical, and the slowest 5%) with release markers, and the slowest routes with where their time goes; on the standalone server also the SLO error budgets. Requests, failures and response times are **counted before sampling**; errors, repeated queries and where the time goes are **from sampled traces**.

## Requests

*Which requests just happened, and which were slow or failed?* The list itself: the result in words, where the time went as a coloured bar, and how long it took. Search and **Failed only** are above it; **More filters** opens the rest (status, route, method, type, release, user, attribute, duration; filter sets can be saved by name in your browser) and a timeline you can drag across to narrow the time range. **From sampled traces**, except that the timeline answer also reports the counts.

## Trace

*What happened in this one request?* What is wrong comes first, when something is: the span that failed first, or a query that ran several times. Then the span waterfall coloured by category, time by span kind and by class with a critical-path toggle, repeated queries, and the log lines written during it. When the trace was capped, a banner says how many spans were left out; see [Large traces](/guide/large-traces). **From the stored trace.**

## Errors

*What is failing, and is it new?* Errors grouped by type, message and route, with a state (New, Ongoing, Quiet), events over time stacked by exception type, a donut by type, errors by route and a link to every event of a type. **From sampled traces.** The state is derived from the group's series; the API gives no release per group yet, so there is no "Regressed" state.

## Queries

*Which database statements are slow, frequent or run in a loop?* The slowest and most frequent statements as bar charts, and a table with total and mean time, calls per trace and an N+1 badge for statements that ran three or more times in one trace, with example traces. Statement text never contains bind values. **From sampled traces.**

## Routes

*How does each route perform, and how did it change?* Tiles for routes, requests per minute, error rate and worst p95; the slowest routes by p95; a table with p50, p95, p99, errors, a requests trend and the change against the previous window; the latency histogram of the selected route; a **Compare** tab for window against window or release against release. Requests, errors and percentiles are **counted before sampling**; the release comparison and the histogram's links into the list use stored traces.

## Route detail

*Why did this route change?* Opened from a route. A "What changed" summary with ranked findings (a new or N+1 statement, a slower dependency or method, a new error, what got faster), time per request by kind, and tables for statements, methods, dependencies and errors. The KPI tiles and the histogram are **counted before sampling**; the findings and tables are **from up to 2,000 sampled traces per side**. See [Route detail](/guide/route-detail).

## Classes

*Which of my classes cost the most?* Calls, errors, average, total and own time per class, expandable to methods, with a donut of own time by kind (controller, service, repository, processor, guards and pipes, other). Calls, errors and total time are **counted before sampling**; own time is **from sampled traces**. Needs [method spans](/guide/levels#level-2-method-spans).

## Map

*What does the app talk to, and is it healthy?* The app in the centre and what it called, each node marked healthy, degraded, failing or no calls from the error rate and p95 of the calls into it, edge width following call volume, a node list and a side panel with the node's numbers and links. **From sampled traces.**

## Dependencies

*Which database, cache or host is slow or failing?* A health card for each dependency (kind, status, p95, error rate, calls, trend), calls over time, and a table with a link to its slowest call's trace. **From sampled traces.**

## Runtime

*Is the process under pressure?* Event loop delay (p50, p99, max), heap, RSS and CPU over the last hour, with gauges and a word (Normal, Elevated, High) from fixed thresholds. Sampled every 10 seconds from the process; not spans, and **not available on the standalone server**, which does not see your processes.

## Profiler

*Where is the CPU going?* An on-demand CPU profile: a flame graph coloured by origin (your code, `node_modules`, Node built-ins, V8) with a legend, the top functions by self time and CPU by origin. On the standalone server the same tab profiles any instance that opted in. See [Profiler](/guide/dashboard#profiler) and [remote CPU profiling](/guide/standalone-server#remote-cpu-profiling). Not a counted or sampled-trace number: a recording of the process.

## SLOs, Alerts and Settings

Standalone server only. **Metrics** (when the server runs with `NESTRIX_METRICS=on` or `all`): charts of CPU, memory, heap, event-loop delay and request duration per service, environment and instance over the chosen window, and with `all` the application's own metrics after them (searchable by name, each split by one of its attributes on demand); click a chart or drag across it to open the requests from those minutes, and open a trace's "Metrics around this time" link to see the same window from the other side. **SLOs**: a budget ring for each objective, attainment, and the 1 h and 6 h burn rates against a 1x marker; computed from stored history. **Alerts**: each rule with its service and route, metric, threshold, window, pending duration, minimum requests and state (firing, pending, resolved, no data, disabled), forms to create, edit and delete rules (a burn-rate rule picks an SLO), a button that sends a signed test notification, and a delivery history with status, HTTP status and error category. A new rule's signing secret is shown once; the list shows only the webhook's origin. No data means too few requests in the window, and it leaves a firing alert firing. Values are counted from stored spans, so they reflect the services' sampling. **Settings**: read-only [API tokens](/guide/mcp) with a copy-once display of a new token (only a hash is stored). The server's login page uses the same look and is still a plain form with no script.
