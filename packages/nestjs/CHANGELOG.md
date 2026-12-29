# @nestrix-js/nestjs

## 0.18.8

### Patch Changes

- [#198](https://github.com/nestrix-js/nestrix/pull/198) [`af5da5c`](https://github.com/nestrix-js/nestrix/commit/af5da5ca782b69bb5b711a78a1e1c87bc80779be) Thanks [@lamberto15](https://github.com/lamberto15)! - A request that no route took (a static file, a 404) is shown with its path, `GET /favicon.ico`, in the request list, on its page and in the MCP tools, instead of its method alone. The statistics keep `(unmatched)`.
- Updated dependencies [[`af5da5c`](https://github.com/nestrix-js/nestrix/commit/af5da5ca782b69bb5b711a78a1e1c87bc80779be)]:
  - @nestrix-js/ui@0.18.8

## 0.18.7

### Patch Changes

- [#193](https://github.com/nestrix-js/nestrix/pull/193) [`012b68e`](https://github.com/nestrix-js/nestrix/commit/012b68eaa8feaef7df7ba30d3de279dddd7ccf3b) Thanks [@lamberto15](https://github.com/lamberto15)! - The Errors page keeps the chosen groups (Active, Resolved, Ignored or All) when you switch between Grouped and Every event.

- [#193](https://github.com/nestrix-js/nestrix/pull/193) [`012b68e`](https://github.com/nestrix-js/nestrix/commit/012b68eaa8feaef7df7ba30d3de279dddd7ccf3b) Thanks [@lamberto15](https://github.com/lamberto15)! - The page of `(other)`, which adds up the routes past the 500 the statistics keep apart, says that it is not one route instead of that it may not exist.

- [#193](https://github.com/nestrix-js/nestrix/pull/193) [`012b68e`](https://github.com/nestrix-js/nestrix/commit/012b68eaa8feaef7df7ba30d3de279dddd7ccf3b) Thanks [@lamberto15](https://github.com/lamberto15)! - A grey bar under "Where the time went" says, on hover and to screen readers, that the time by kind of work is not available.
- Updated dependencies [[`012b68e`](https://github.com/nestrix-js/nestrix/commit/012b68eaa8feaef7df7ba30d3de279dddd7ccf3b), [`012b68e`](https://github.com/nestrix-js/nestrix/commit/012b68eaa8feaef7df7ba30d3de279dddd7ccf3b), [`012b68e`](https://github.com/nestrix-js/nestrix/commit/012b68eaa8feaef7df7ba30d3de279dddd7ccf3b)]:
  - @nestrix-js/ui@0.18.7

## 0.18.6

### Patch Changes

- [#188](https://github.com/nestrix-js/nestrix/pull/188) [`eeaab09`](https://github.com/nestrix-js/nestrix/commit/eeaab09b8b50775525b6f20960a8af2e69b0fd75) Thanks [@lamberto15](https://github.com/lamberto15)! - Standalone server: a histogram's chart shows the same bounds after every refresh when two sets of bounds hold as many values.

- [#186](https://github.com/nestrix-js/nestrix/pull/186) [`a7cffcd`](https://github.com/nestrix-js/nestrix/commit/a7cffcdd4c6ef6aa6340bc4ff281a252bfe1011c) Thanks [@lamberto15](https://github.com/lamberto15)! - The route page names its two windows as the picker does, "Last 24 h", not "Last 1439 min".
- Updated dependencies [[`a7cffcd`](https://github.com/nestrix-js/nestrix/commit/a7cffcdd4c6ef6aa6340bc4ff281a252bfe1011c)]:
  - @nestrix-js/ui@0.18.6

## 0.18.5

### Patch Changes

- [#182](https://github.com/nestrix-js/nestrix/pull/182) [`fc13363`](https://github.com/nestrix-js/nestrix/commit/fc133637081c60fa009cdea880e5ed0d4ed9d5c8) Thanks [@lamberto15](https://github.com/lamberto15)! - Both views of the Errors page have the same controls in the same places, and switching between them keeps the time window, the route, the attribute and the type. Every event had no time window, so it listed old errors while Grouped, which looks at the last 15 minutes, said there were none.
  
  `GET errors` accepts `windowMinutes` (without it: every stored error, as before) and `GET errors/groups` accepts `route`. Links to the errors of a route carry the window of the page they are on.

- [#179](https://github.com/nestrix-js/nestrix/pull/179) [`b34bc03`](https://github.com/nestrix-js/nestrix/commit/b34bc03f9ea032ae3c0bd33c0978ee7382678dde) Thanks [@lamberto15](https://github.com/lamberto15)! - The page of `(unmatched)`, the requests that no route took, shows them. The Routes page counted them, but their page, the request list, the timeline and the errors found none for `route=(unmatched)`, as they are stored without a route. On the standalone server, migration `0035` builds a small index for them; ingest waits for the seconds that takes.
  
  The route page's picker offers every window the other pages do, and names the one in use: opened from a day or a week it said 15 minutes.
- Updated dependencies [[`fc13363`](https://github.com/nestrix-js/nestrix/commit/fc133637081c60fa009cdea880e5ed0d4ed9d5c8), [`b34bc03`](https://github.com/nestrix-js/nestrix/commit/b34bc03f9ea032ae3c0bd33c0978ee7382678dde)]:
  - @nestrix-js/ui@0.18.5

## 0.18.4

### Patch Changes

- [#154](https://github.com/nestrix-js/nestrix/pull/154) [`5f799e7`](https://github.com/nestrix-js/nestrix/commit/5f799e72a15ae2556d7d64d2b84a9096f3207e5a) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the Errors page and the Overview read past errors as counts instead of up to 40,000 rows with their stack traces, and the list of metrics over a day no longer sorts on disk.

- [#154](https://github.com/nestrix-js/nestrix/pull/154) [`5f799e7`](https://github.com/nestrix-js/nestrix/commit/5f799e72a15ae2556d7d64d2b84a9096f3207e5a) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: pages no longer wait for traces that keep growing for as long as an app runs, such as a job with a timer in it. A few of them kept the CPU of a small server busy without a pause and made any page up to a second slower. Their new spans are in the numbers up to a few minutes later. The statistics of older traces that an upgrade adds are now added in shorter steps, with longer pauses while someone looks at the pages. No migration.

- [#160](https://github.com/nestrix-js/nestrix/pull/160) [`efc3674`](https://github.com/nestrix-js/nestrix/commit/efc367489e0b51b3afb5a77f74aebeff1b9a3f51) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: Classes, the list of metrics and the charts of counters and gauges are fast over a day and more. Their minutes are also kept by the hour, and a long range reads those. The numbers are the same. A metric's chart over 7 days now has a point an hour, as the other pages, instead of one each 28 minutes; `stepMs` still takes any other. The hours stored before the upgrade are added up in the background, in about a minute for each 4 million minutes, and the pages work as before until then.

- [#159](https://github.com/nestrix-js/nestrix/pull/159) [`bf97b72`](https://github.com/nestrix-js/nestrix/commit/bf97b720005312077f032001fe53b9f87a9c93aa) Thanks [@lamberto15](https://github.com/lamberto15)! - A timer started inside a request or a job no longer adds spans to that trace for as long as the app runs. 10 seconds after the request or the job ended, each run of the timer gets a trace of its own, linked to the span it came from, and `sampleRate` decides on it anew. A database query or a Redis command made right in the timer's callback then gets no span, as outside any trace, unless `rootSpans` is on. Everything stays in the trace while the request or the job runs, and so does what a handler or a method does that goes on after it. Nothing changes when your app owns the OpenTelemetry SDK.

- [#165](https://github.com/nestrix-js/nestrix/pull/165) [`c60cb29`](https://github.com/nestrix-js/nestrix/commit/c60cb298e9e7e5af21079724e357b144eb8f002d) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the pages that were still slow over days on a store of 20 million spans answer in about a second or less after a restart, and in under half a second after that: the list of errors, "why did this route change", the charts of histogram metrics, and the logs of an environment that wrote little lately. They took 2 to 15 seconds after a restart. "Why did this route change" now compares a sample of about 200 traces from all over each side instead of the newest 2,000, and says of how many (`total` in the answer): the newest 2,000 of a busy route were its last few minutes, whatever the window. An error in fewer than about one request in a hundred can be missing from the sample. Migration `0033` adds two empty columns to `metric_hours` and blocks nothing; the hours of histograms stored before are added up again in the background, within a minute or so.
  
  API: the `series` of `GET /api/v1/routes` leaves out the buckets without requests, which made the answer megabytes for hundreds of routes over 7 days. A client that draws it puts them back: `windowMinutes` and `bucketMs` say how many there are, from `fromUnixMs` on. The dashboard does so.

- [#162](https://github.com/nestrix-js/nestrix/pull/162) [`168927c`](https://github.com/nestrix-js/nestrix/commit/168927c2e3f34e0ab3711191bd18c4c9937d7d0b) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: searching the logs for a part of a word (`match=substring`) takes half the time when the text is plain ASCII. The answers are the same, except that `i` no longer finds `İ`, nor `k` the Kelvin sign. An optional PostgreSQL index makes it much faster still; the server's README has the statement and what it costs.

- [#172](https://github.com/nestrix-js/nestrix/pull/172) [`5457924`](https://github.com/nestrix-js/nestrix/commit/5457924bd6fc719eb212058fe1e9868aeb5efe48) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: comparing the routes of two releases, and filtering the errors and their groups by an indexed attribute, no longer read the stored traces for it. They took 2 to 5 seconds after a restart (the list of errors 1.6) and take under one now, with the same answers. Migration `0034` adds a column to the table of errors and empties it; the errors are copied into it again in the background, about a minute for 10,000 of them on one CPU, and until then the error pages read the spans, as they did before that table.

- [#152](https://github.com/nestrix-js/nestrix/pull/152) [`4d09d63`](https://github.com/nestrix-js/nestrix/commit/4d09d630b387483c8d496d56e24328970f98ceef) Thanks [@lamberto15](https://github.com/lamberto15)! - Error insights: releases first seen at the same moment are always in the same order, by name. Before, they could change places between two reads of the page.

- [#166](https://github.com/nestrix-js/nestrix/pull/166) [`d532fba`](https://github.com/nestrix-js/nestrix/commit/d532fba894d71be4fd43592d6c875a9250d5146f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: every filter of the request list and its timeline is fast, also one that few requests match, and any two together. They no longer read each stored trace. The answers are the same, and the list gets to the oldest trace where it used to stop on the way. The traces stored before the upgrade are added in the background, in about six minutes for a million on one CPU; until then the filters work as before.

- [#161](https://github.com/nestrix-js/nestrix/pull/161) [`4e96ee0`](https://github.com/nestrix-js/nestrix/commit/4e96ee052533052bcc30bea6a75bb75b577ad026) Thanks [@lamberto15](https://github.com/lamberto15)! - Server and dashboard: the request list with filters that few requests match, such as one service and **Failed only**, no longer reads every stored trace. The server looks from the newest to the oldest and stops after about a second with what it found; the list then says up to when it looked, and **Load older** goes on from there. In the query API such a page of `traces` has `searchedToUnixMs`, can have fewer items than `limit`, and is not the last one while `older` is set. The MCP tools go on by themselves.
- Updated dependencies [[`5f799e7`](https://github.com/nestrix-js/nestrix/commit/5f799e72a15ae2556d7d64d2b84a9096f3207e5a), [`c60cb29`](https://github.com/nestrix-js/nestrix/commit/c60cb298e9e7e5af21079724e357b144eb8f002d), [`4e96ee0`](https://github.com/nestrix-js/nestrix/commit/4e96ee052533052bcc30bea6a75bb75b577ad026), [`d532fba`](https://github.com/nestrix-js/nestrix/commit/d532fba894d71be4fd43592d6c875a9250d5146f), [`20e7741`](https://github.com/nestrix-js/nestrix/commit/20e77416be786d51e330ede3fc05d6ea959d6a90)]:
  - @nestrix-js/ui@0.18.4

## 0.18.3

### Patch Changes

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: why a route got slower ("explain") reads the spans of its traces one trace at a time. For thousands of traces PostgreSQL read every span of the period instead, and the page ended in a timeout on a large database.

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: a filtered request list looks through the newest 20,000 traces first, and through all of them only when those do not fill the page. The text search is two and a half times as fast.

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: long ranges on the Metrics page are faster: the list of metrics reads the range twice instead of three times and without sorting it, and histograms are read in a cheaper form.

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the Overview, the SLOs, the Map and the Dependencies page are faster on long ranges. Availability objectives and error-rate alerts no longer add up latency histograms they do not use.

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the request list shows the newest requests again, and no longer reads every stored trace for it. It was sorted by the digits of a trace's number, so once a database had numbered 10, 100, 1,000, … traces, those starting with a 9 stayed on top.

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the Queries page reads per-minute statistics of each statement, kept in the background from the stored spans, instead of 200,000 spans on every load, and long ranges are no longer cut to the newest calls. Its p95 is now an estimate, as on the other pages. Migration `0030` creates empty tables; the calls stored before are added after the start, and until then the page reads the spans as before.

- [#148](https://github.com/nestrix-js/nestrix/pull/148) [`9fd0bbb`](https://github.com/nestrix-js/nestrix/commit/9fd0bbb9185e2774d26ea01ee26dbd4cb789a30f) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the timeline over the request list and the error insights read the per-minute statistics instead of every stored trace: on a million traces 0.3 s and less instead of 1 to 8. With a filter those statistics do not have (status, search, user, duration, type), the timeline still reads the traces.
- Updated dependencies []:
  - @nestrix-js/ui@0.18.3

## 0.18.2

### Patch Changes

- [#145](https://github.com/nestrix-js/nestrix/pull/145) [`37517b8`](https://github.com/nestrix-js/nestrix/commit/37517b865e979bd5f2c05fe1fc13657a16c71d57) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the error groups, on the Overview and the Errors page, no longer slow down with the size of the database. The occurrences they are made of have a table of their own (migration `0029`), kept in the background and dropped with the spans, so a read of 10,000 errors takes a few hundred pages in place of 157,000. Occurrences stored before the upgrade are copied after the start, newest first; until then the pages read as before.
- Updated dependencies []:
  - @nestrix-js/ui@0.18.2

## 0.18.1

### Patch Changes

- [#142](https://github.com/nestrix-js/nestrix/pull/142) [`46fd48f`](https://github.com/nestrix-js/nestrix/commit/46fd48f5cfa120eac727c0c04588571bfca9d1f3) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the Overview and the route comparison no longer read every stored trace for their list of releases, at each opening and each refresh. The list comes from the per-minute counts: 0.07 s instead of 6 s with a million traces, and the database keeps in memory what the rest of the page needs.
- Updated dependencies []:
  - @nestrix-js/ui@0.18.1

## 0.18.0

### Minor Changes

- [#139](https://github.com/nestrix-js/nestrix/pull/139) [`1ea0f17`](https://github.com/nestrix-js/nestrix/commit/1ea0f17cb3cbafd2857da7245e661691fb49552a) Thanks [@lamberto15](https://github.com/lamberto15)! - Nestrix adds much less CPU to a request: in the benchmark, 9 µs instead of 21 with `methods: 'entry'` and 12 instead of 26 by default on a small request, 44 instead of 69 and 128 instead of 164 on one with 30 method calls and 8 queries. Spans are encoded soon after they end instead of waiting on the heap, HTTP handlers no longer need an interceptor when the app has `instrument: NestrixInstrument`, a pool query's config no longer slows `pg` down, and the request and pool-wait histograms are added up without the SDK's per-recording work.
  
  With `instrument: NestrixInstrument`, an exception thrown by a guard is now recorded on the request's span, and a guard's 404 keeps its route name.

### Patch Changes

- Updated dependencies []:
  - @nestrix-js/ui@0.18.0

## 0.17.0

### Minor Changes

- [#137](https://github.com/nestrix-js/nestrix/pull/137) [`a6f4a9d`](https://github.com/nestrix-js/nestrix/commit/a6f4a9d503cb905931f49912a17675704d8edbba) Thanks [@lamberto15](https://github.com/lamberto15)! - New: `methods: 'entry'` makes spans only for methods that start work of their own (a scheduled run, a queue job, an outbox message). Requests, queries, outgoing calls and errors are traced as before, for less CPU in your app.

- [#137](https://github.com/nestrix-js/nestrix/pull/137) [`a6f4a9d`](https://github.com/nestrix-js/nestrix/commit/a6f4a9d503cb905931f49912a17675704d8edbba) Thanks [@lamberto15](https://github.com/lamberto15)! - Methods without spans are no longer wrapped: those of library classes, of classes in `methods.exclude`, and of an app whose `forRootAsync` factory returns `enabled: false`. A call to one costs nothing now.

- [#135](https://github.com/nestrix-js/nestrix/pull/135) [`f2e7e7c`](https://github.com/nestrix-js/nestrix/commit/f2e7e7c91052af99ed6640785a78d6f8acbfb232) Thanks [@lamberto15](https://github.com/lamberto15)! - Less CPU and memory in your app for the same telemetry: 40 to 50% less CPU added per request in our benchmark (43 to 27 µs for a request with one method call, 320 to 154 µs for one with 30 calls and 8 queries). Spans are made and written by code of our own, traces are sent as protobuf instead of JSON, and finished requests are no longer kept in memory until the next major garbage collection.
  
  If you send traces to a collector other than the Nestrix server, it must accept OTLP/HTTP in protobuf (`application/x-protobuf`), as the OTLP specification requires. `@opentelemetry/exporter-trace-otlp-http` is no longer installed with Nestrix: an app that imports it itself needs it in its own `package.json`.

### Patch Changes

- Updated dependencies []:
  - @nestrix-js/ui@0.17.0

## 0.16.1

### Patch Changes

- [#132](https://github.com/nestrix-js/nestrix/pull/132) [`85094c5`](https://github.com/nestrix-js/nestrix/commit/85094c559c3e2a8af717d067b13561b31c2af738) Thanks [@lamberto15](https://github.com/lamberto15)! - Server: the Overview, the error list and the error groups read error occurrences from an index of their own. They read every failed span before, and with many of those the Overview could time out on a small server. The packages themselves do not change.
- Updated dependencies []:
  - @nestrix-js/ui@0.16.1

## 0.16.0

### Minor Changes

- [#127](https://github.com/nestrix-js/nestrix/pull/127) [`084b8be`](https://github.com/nestrix-js/nestrix/commit/084b8be6ceebb41492591483ed04d7a043a87f4d) Thanks [@lamberto15](https://github.com/lamberto15)! - Exports to another machine are compressed with gzip: traces, logs and metrics. On one real app that was 18 times less traffic, for about 3% more CPU a request. Exports to `localhost` stay uncompressed. `OTEL_EXPORTER_OTLP_COMPRESSION=none`, its per-signal forms or the new option `export.otlp.compression` turn it off. Every OTLP receiver must accept gzip; if yours does not, set `none`.

- [#126](https://github.com/nestrix-js/nestrix/pull/126) [`9a772c0`](https://github.com/nestrix-js/nestrix/commit/9a772c041f45cb500a8d1fe443a681e0c8fabc83) Thanks [@lamberto15](https://github.com/lamberto15)! - `@OnOutboxMessage()` handlers of `@nestjs/outbox` are traced. With `NestrixInstrument`, each delivery is a trace of its own, named by topic and consumer (`outbox order.placed (order-mails)`), with the message id, the attempt and everything the handler does under it; before, a handler ran outside any trace and left nothing. A handler that throws makes a failed trace. The payload and the headers are never recorded. The traces are under the Jobs type filter; the standalone server needs no update.

### Patch Changes

- [#125](https://github.com/nestrix-js/nestrix/pull/125) [`d8bbb0a`](https://github.com/nestrix-js/nestrix/commit/d8bbb0ae755f370b95f9d0b9f423696934c88984) Thanks [@lamberto15](https://github.com/lamberto15)! - Nestrix costs an app less CPU per request (D-132). On five routes of a real app with every request recorded, the CPU it adds fell by 21 to 44%; in a benchmark with 30 method calls and 8 `pg` queries a request, by about a third, and by about half at `sampleRate: 0.1`. What is recorded and exported stays the same. Below `sampleRate` 1, database calls are now held like method calls and become spans only if the trace is kept.
- Updated dependencies [[`7758c45`](https://github.com/nestrix-js/nestrix/commit/7758c452b2151e4c3f7c082547150bcdb3e89322)]:
  - @nestrix-js/ui@0.16.0

## 0.15.1

### Patch Changes

- [#119](https://github.com/nestrix-js/nestrix/pull/119) [`f378499`](https://github.com/nestrix-js/nestrix/commit/f378499aaea242a7ef9248078e52d72fdfd969ba) Thanks [@lamberto15](https://github.com/lamberto15)! - A timer is no longer reported as a repeated query (D-130). A lock renewed every 10 seconds, or a poll in a long job, showed on the Overview as "Something runs one query 32 times in one request". Now only calls in a row count, with less than a second between them, on the Overview, the Queries page, a trace and in the MCP server. A scheduled job or a queue's is named: "MailJob.run runs one query 6 times in one run".
- Updated dependencies [[`f378499`](https://github.com/nestrix-js/nestrix/commit/f378499aaea242a7ef9248078e52d72fdfd969ba)]:
  - @nestrix-js/ui@0.15.1

## 0.15.0

### Minor Changes

- [#115](https://github.com/nestrix-js/nestrix/pull/115) [`0331b6c`](https://github.com/nestrix-js/nestrix/commit/0331b6ca80b36cfd5f2655f9719bed8c9911603c) Thanks [@lamberto15](https://github.com/lamberto15)! - A new look for the dashboard (D-127): the pages sit in a dark frame, with white cards, a new typeface and blue for what you can press. The Overview shows where the app's time goes, by kind of work. In a failed request the span the error started in stands out, and the banner names it instead of the request. The page that asks for the startup link and the standalone server's sign-in page have the same look. On a phone, a long list of instances no longer pushes the Metrics page off the screen.

### Patch Changes

- [#115](https://github.com/nestrix-js/nestrix/pull/115) [`0331b6c`](https://github.com/nestrix-js/nestrix/commit/0331b6ca80b36cfd5f2655f9719bed8c9911603c) Thanks [@lamberto15](https://github.com/lamberto15)! - The startup link of the dashboard is sent to a log server without its token (D-128). With `logs: { export: true }` and `NestrixLogger`, the whole link went out over OTLP. The terminal still shows it whole.
- Updated dependencies [[`0331b6c`](https://github.com/nestrix-js/nestrix/commit/0331b6ca80b36cfd5f2655f9719bed8c9911603c), [`0331b6c`](https://github.com/nestrix-js/nestrix/commit/0331b6ca80b36cfd5f2655f9719bed8c9911603c), [`0331b6c`](https://github.com/nestrix-js/nestrix/commit/0331b6ca80b36cfd5f2655f9719bed8c9911603c), [`0331b6c`](https://github.com/nestrix-js/nestrix/commit/0331b6ca80b36cfd5f2655f9719bed8c9911603c)]:
  - @nestrix-js/ui@0.15.0

## 0.14.0

### Minor Changes

- [#111](https://github.com/nestrix-js/nestrix/pull/111) [`f56fd00`](https://github.com/nestrix-js/nestrix/commit/f56fd001327ecacdc1c7f448b9840aee90375b63) Thanks [@lamberto15](https://github.com/lamberto15)! - Far fewer spans and log records are lost under load, and what is lost is reported ([#109](https://github.com/nestrix-js/nestrix/issues/109), D-125, D-123).
  
  Nestrix sent one batch at a time and waited for the answer, at most 512 spans per round trip. It now sends up to four at a time while exports succeed, and one at a time after a failure until one succeeds. In three load tests against an endpoint 300 ms away, 0.13.0 lost 29% to 63% of the spans and this version none, with the same default queue. `forceFlush()` now also waits for the exports already on the network.
  
  Spans lost to a full export queue are no longer silent while exports succeed. Nestrix logs one warning when the queue starts dropping and one line with the count when it stops, `getExportStatus()` has `dropping` per signal, and `degraded` is `true` meanwhile. The docs say how to size `export.queue`, and how to put an OpenTelemetry Collector with a queue on disk in front of the server.

- [#112](https://github.com/nestrix-js/nestrix/pull/112) [`8a78222`](https://github.com/nestrix-js/nestrix/commit/8a78222fec9599312f4522954e83e78783713c35) Thanks [@lamberto15](https://github.com/lamberto15)! - A trace that lost spans to a full export queue says so ([#109](https://github.com/nestrix-js/nestrix/issues/109), D-126). The next span of the trace that is exported carries the count, and the trace page shows how many spans are missing and why. Before, such a trace looked complete. Upgrade the standalone server too: an older one shows the right number but blames `maxSpansPerTrace`.

- [#111](https://github.com/nestrix-js/nestrix/pull/111) [`f56fd00`](https://github.com/nestrix-js/nestrix/commit/f56fd001327ecacdc1c7f448b9840aee90375b63) Thanks [@lamberto15](https://github.com/lamberto15)! - `integrations.pg.transactions: false` also leaves out a `BEGIN` sent in one query with only `SET LOCAL` or `SELECT set_config('…', '…', true)`, the usual start of a transaction with row-level security ([#110](https://github.com/nestrix-js/nestrix/issues/110), D-124). Sent with any other statement, or when it fails, it keeps its span.

### Patch Changes

- Updated dependencies [[`8a78222`](https://github.com/nestrix-js/nestrix/commit/8a78222fec9599312f4522954e83e78783713c35)]:
  - @nestrix-js/ui@0.14.0

## 0.13.0

### Minor Changes

- [#105](https://github.com/nestrix-js/nestrix/pull/105) [`337736d`](https://github.com/nestrix-js/nestrix/commit/337736d640481f2971f482a418a769a6a5d8d408) Thanks [@lamberto15](https://github.com/lamberto15)! - The dashboard API reports where time went: `timeByKind` on each trace in the list, `routeTimes` on the overview and `repeatedIn` on each query statement.

### Patch Changes

- [#105](https://github.com/nestrix-js/nestrix/pull/105) [`337736d`](https://github.com/nestrix-js/nestrix/commit/337736d640481f2971f482a418a769a6a5d8d408) Thanks [@lamberto15](https://github.com/lamberto15)! - A simpler dashboard. The sections are in a menu on the left that folds to icons, with the number of error kinds beside Errors. The Overview starts with what to fix, in plain words: failing routes, what got slower, repeated queries and slow routes, each with a button to the place to look; then two charts and the routes with where their time goes. The score, the tiles, the donuts and the runtime card are gone from the Overview. Nestrix has a logo: it is in the menu, on the browser tab and in the READMEs.
- Updated dependencies [[`337736d`](https://github.com/nestrix-js/nestrix/commit/337736d640481f2971f482a418a769a6a5d8d408), [`337736d`](https://github.com/nestrix-js/nestrix/commit/337736d640481f2971f482a418a769a6a5d8d408)]:
  - @nestrix-js/ui@0.13.0

## 0.12.0

### Minor Changes

- [#99](https://github.com/nestrix-js/nestrix/pull/99) [`28550fe`](https://github.com/nestrix-js/nestrix/commit/28550fef824b609c3eee6b701e45cad9be66a155) Thanks [@lamberto15](https://github.com/lamberto15)! - Two options for apps that record many small spans per request ([#98](https://github.com/nestrix-js/nestrix/issues/98), D-119), both off by default. `methods.minDurationMs` leaves out the span of a call that was shorter, did not fail and had no child span, log line or attribute; the Classes page still counts it. `integrations.pg.transactions: false` leaves out `BEGIN`, `COMMIT` and other transaction control unless it fails.

- [#101](https://github.com/nestrix-js/nestrix/pull/101) [`0c7c152`](https://github.com/nestrix-js/nestrix/commit/0c7c1524d1b209801ef72c05d45497695f3377c9) Thanks [@lamberto15](https://github.com/lamberto15)! - Below `sampleRate` 1, a request the ratio leaves out costs less CPU and memory ([#98](https://github.com/nestrix-js/nestrix/issues/98), D-120). A method call in it that did not fail and whose span nothing used is held as a small record and becomes a span only if the trace is kept, for example because the request failed. Kept traces are exported whole, as before.

### Patch Changes

- [#99](https://github.com/nestrix-js/nestrix/pull/99) [`28550fe`](https://github.com/nestrix-js/nestrix/commit/28550fef824b609c3eee6b701e45cad9be66a155) Thanks [@lamberto15](https://github.com/lamberto15)! - A failed BullMQ job attempt has one `exception` event on its `process` span again with BullMQ 6.7.14 and later, which record the error themselves ([#96](https://github.com/nestrix-js/nestrix/issues/96)). It now carries the error's type and stack, a job that fails on a 4xx still counts as a failure, and attempts that throw the same error object each count.

- [#102](https://github.com/nestrix-js/nestrix/pull/102) [`98ffe4c`](https://github.com/nestrix-js/nestrix/commit/98ffe4c9b923bf03b2f235f92124fc6a331e5960) Thanks [@lamberto15](https://github.com/lamberto15)! - A short README that gets you from install to your first trace. Everything it used to hold is in [REFERENCE.md](https://github.com/nestrix-js/nestrix/blob/main/packages/nestjs/REFERENCE.md), and the dashboard's "omitted spans" link points there.
- Updated dependencies [[`98ffe4c`](https://github.com/nestrix-js/nestrix/commit/98ffe4c9b923bf03b2f235f92124fc6a331e5960)]:
  - @nestrix-js/ui@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [[`f76a4e3`](https://github.com/nestrix-js/nestrix/commit/f76a4e396b6ade9c79f62191577c13e8f7be1257)]:
  - @nestrix-js/ui@0.11.0

## 0.10.0

### Minor Changes

- [#85](https://github.com/nestrix-js/nestrix/pull/85) [`cfb9446`](https://github.com/nestrix-js/nestrix/commit/cfb94460d669042d95dd46f47c3bc78341d65854) Thanks [@lamberto15](https://github.com/lamberto15)! - Standalone server: `NESTRIX_INGEST_MEMORY_BUDGET_MB` (32 to 1024, default 320) sets the memory budget for ingest requests in flight, so the container can run in less memory (at least 200 MiB + 1.6 x the budget). Below the default, the per-request limits (body size, spans, messages, JSON values) shrink in proportion so a request at every limit still fits; unset, nothing changes.

### Patch Changes

- [#85](https://github.com/nestrix-js/nestrix/pull/85) [`cfb9446`](https://github.com/nestrix-js/nestrix/commit/cfb94460d669042d95dd46f47c3bc78341d65854) Thanks [@lamberto15](https://github.com/lamberto15)! - Standalone server: the ingest memory budget now also charges the joined copy of a body that arrived in several chunks, and the strings a body decodes into, so peak memory stays closer to the budget under bursts of large exports. A join that cannot be allocated answers 503 instead of escaping as an uncaught exception.
- Updated dependencies []:
  - @nestrix-js/ui@0.10.0

## 0.9.2

### Patch Changes

- [#84](https://github.com/nestrix-js/nestrix/pull/84) [`47913e2`](https://github.com/nestrix-js/nestrix/commit/47913e26c505cf65b152df311737f33bfaea79b9) Thanks [@lamberto15](https://github.com/lamberto15)! - Standalone server: the ingest memory budget now also charges the joined copy of a body that arrived in several chunks, and the strings a body decodes into, so peak memory stays closer to the budget under bursts of large exports. A join that cannot be allocated answers 503 instead of escaping as an uncaught exception.
- Updated dependencies [[`fa28fff`](https://github.com/nestrix-js/nestrix/commit/fa28fffd7d0c788f61b34e6637664419a37c9593)]:
  - @nestrix-js/ui@0.9.2

## 0.9.1

### Patch Changes

- Updated dependencies [[`b0cee98`](https://github.com/nestrix-js/nestrix/commit/b0cee98dbf6d3b8d8f8d8126d9cb5b9ac31614e6), [`b0cee98`](https://github.com/nestrix-js/nestrix/commit/b0cee98dbf6d3b8d8f8d8126d9cb5b9ac31614e6), [`b0cee98`](https://github.com/nestrix-js/nestrix/commit/b0cee98dbf6d3b8d8f8d8126d9cb5b9ac31614e6), [`b0cee98`](https://github.com/nestrix-js/nestrix/commit/b0cee98dbf6d3b8d8f8d8126d9cb5b9ac31614e6), [`4bb2e8a`](https://github.com/nestrix-js/nestrix/commit/4bb2e8a1158c7e9469b2eba45520ef48baba7ba5), [`4bb2e8a`](https://github.com/nestrix-js/nestrix/commit/4bb2e8a1158c7e9469b2eba45520ef48baba7ba5), [`4bb2e8a`](https://github.com/nestrix-js/nestrix/commit/4bb2e8a1158c7e9469b2eba45520ef48baba7ba5)]:
  - @nestrix-js/ui@0.9.1

## 0.9.0

### Minor Changes

- [#77](https://github.com/nestrix-js/nestrix/pull/77) [`1e2349a`](https://github.com/nestrix-js/nestrix/commit/1e2349a04460a2ea96004edbc7b248682c4058c9) Thanks [@lamberto15](https://github.com/lamberto15)! - `pg` and `mysql2`: a query that runs outside any trace no longer gets a span (D-115), as `ioredis` commands already did (D-60). Start-up migrations, a scheduler's or workflow engine's poll and other queries with no active span used to become one-span root traces that crowded the trace list (one app stored 838 traces in its first minute, 6 of them requests). Queries inside a request, job or traced method are unchanged, and the `pg.pool.connect` span and pool metrics are unchanged. New option: `integrations.pg` takes `{ rootSpans?: boolean, poolWaitThresholdMillis? }` and `integrations.mysql2` takes `true` or `{ rootSpans?: boolean }`; a non-boolean `rootSpans` throws at `forRoot()`.
  
  **Upgrade:** to keep the old behaviour, set `integrations: { pg: { rootSpans: true } }` (and `mysql2: { rootSpans: true }` if you use `mysql2`).

### Patch Changes

- Updated dependencies [[`d678093`](https://github.com/nestrix-js/nestrix/commit/d6780936c5c763859dac3cbbf8b953e36b8ff32e)]:
  - @nestrix-js/ui@0.9.0

## 0.8.1

### Patch Changes

- [#74](https://github.com/nestrix-js/nestrix/pull/74) [`63574df`](https://github.com/nestrix-js/nestrix/commit/63574dff6cfa34e694d749569f4c4db9529e3796) Thanks [@lamberto15](https://github.com/lamberto15)! - Standalone server: error triage and the live error list follow the order spans were stored in (D-114), so an error from a long job, a late export or a host with a slow clock is no longer missed by triage (no group, count or `new_error_group` alert) or left out of a live `GET errors` poll. Migrations `0023_spans_ingest_seq.sql` and `0024_spans_ingest_seq_index.sql` add `spans.ingest_seq` and an index on error spans; a rolling upgrade is safe (no coordinated stop). Spans stored before the upgrade keep the old behaviour. Rolling back to 0.8.0 for longer than an hour and then upgrading again counts the errors stored meanwhile twice; see the server README, "Upgrading to ingest order on `spans`", which also has optional steps to pre-build the index on large databases.
- Updated dependencies []:
  - @nestrix-js/ui@0.8.1

## 0.8.0

### Minor Changes

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - Error triage in the standalone server ([#26](https://github.com/nestrix-js/nestrix/issues/26)). The Errors page shows the stored state of each group (open, resolved, regressed, ignored) and, against the standalone server, lets an admin resolve, ignore or reopen a group; ignored groups are listed under their own view and counted. The embedded dashboard accepts the new `triage` parameter and ignores it. New alert rule kind `new_error_group` notifies once about each new or regressed error group.

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - Filter traces and errors by tenant, request id and other attributes ([#27](https://github.com/nestrix-js/nestrix/issues/27)). A new opt-in `context(request)` option sets attributes such as `tenant.id` on a request's server span (read once, after guards, like `user`), and `setTraceAttributes()` sets them from a job, a scheduled tick or a handler. `contextPropagation: { keys }` carries the listed keys to the jobs a request queues (as W3C baggage in BullMQ's job metadata, read back by a worker that lists the same keys), and with `outgoing: true` in the `baggage` header of outgoing requests; nothing is propagated by default. The trace list, timeline, errors and error groups take `attr.<key>=<value>` filters (at most 4), offered in the dashboard from `meta.attributeFilters` and in the MCP tools `find_traces` and `list_errors` (`attributes`), and the trace search also finds a trace by its exact recorded `x-request-id`. The standalone server indexes only the keys listed in the new `NESTRIX_INDEXED_ATTRIBUTES` (migration `0017`).

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - **Upgrade: stop every server replica before starting this version.** Migration `0016_environments.sql` replaces the unique keys of `route_minutes` and `class_minutes` with keys that include `environment`. A 0.6.0 (or older) server still running after the migration fails every ingest transaction (`there is no unique or exclusion constraint matching the ON CONFLICT specification`), so a rolling upgrade (the chart's and the stack's default) is not safe for this release. Back up, scale the server to zero, start the new version (it migrates), then scale back up; the steps are in the server README, "Upgrading to environments (issue [#28](https://github.com/nestrix-js/nestrix/issues/28))", and in the production guide, "Upgrades". Roll back by restoring the backup: a 0.6.0 server cannot ingest on the new schema.
  
  Environments (issue [#28](https://github.com/nestrix-js/nestrix/issues/28), D-101): one standalone server can hold staging and production (or several products) under the same service name and show each separately.
  
  - The environment is `deployment.environment.name` (else `deployment.environment`) of the resource. Every query of the query API takes `environment` beside `service` (absent is every environment, `unset` the data without one), `meta.environments` lists them, and the dashboard has an Environment selector. The embedded dashboard answers empty for another environment than its own.
  - `NESTRIX_INGEST_KEYS` accepts `<environment>:<key>`: data sent with that key is stored under its environment whatever the resource claims, so a staging key cannot write production data.
  - Alert rules and SLOs carry an `environment` (`null` is every environment, as before). The MCP tools take `environment`. The SDK sends its environment with the remote profiling check-in.
  - Standalone server: migration `0016_environments.sql` (see the server README's upgrade notes; **stop every replica first**, as above).
  - Log search (`GET api/v1/logs`, the Logs page, MCP `search_logs`) takes `environment` too. Error groups, their triage state (resolve, ignore, reopen; the triage routes take `environment`) and `new_error_group` alerts are kept per service and environment; the webhook of a `new_error_group` rule carries the group's environment.
  - The Alerts page shows a rule's environment, and lists `new_error_group` rules (read-only) and rules without a service.

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - Keep failed and slow requests when sampling, and set the rate from the environment ([#43](https://github.com/nestrix-js/nestrix/issues/43), [#30](https://github.com/nestrix-js/nestrix/issues/30)). Below `sampleRate` 1, a trace the ratio leaves out is still recorded until its local root ends and is exported when a span in it failed (`sampling.keepErrors`, on by default) or the root was slower than `sampling.keepSlowerThanMs` (off by default); downstream services still see the ratio's decision. At most 10,000 spans are held per process; drops are counted in `getExportStatus().traces.dropped`. Note: below rate 1 every request now records its spans (`isRecording()` is true on unsampled spans); `sampling: { keepErrors: false }` restores plain head sampling. `NESTRIX_SAMPLE_RATE` sets the rate when `sampleRate` is not set in code. Every exported local root carries `nestrix.sampling.probability`, and the standalone server weights its route counts, error rates, SLOs and alerts by it; the dashboard and MCP wording says those counts are estimates.

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - Time ranges beyond 60 minutes on the standalone server ([#29](https://github.com/nestrix-js/nestrix/issues/29)). Every aggregate view (routes, overview, classes, queries, map, dependencies, request timeline, error groups) can be read for the last 6 hours, 24 hours, 7 days or 30 days within the server's retention, and the query API also takes `fromUnixMs` + `toUnixMs`. The dashboard's time pickers list the windows the server offers, and the MCP tools take `windowMinutes` of 360, 1440, 10080 and 43200. Buckets grow with the range (1 minute, 5 minutes, 1 hour, 1 day). The embedded dashboard keeps 15 and 60 minutes.

### Patch Changes

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - Nestrix's built-in redaction now also runs on the attributes of span events, not only the span's own (D-112). An event that carries an always-redacted header (`http.request.header.authorization`, `cookie`, `proxy-authorization`, `set-cookie`), a listed query key in `url.query` or `url.full`, or credentials in `url.full` (for example from `recordError(error, attributes)` or `span.addEvent`) is masked before it reaches the dashboard store or the Nestrix-owned OTLP export, and before your `redact` hook, which still sees and can change the event's attributes. The same rule now also applies to the attributes of span links before the Nestrix-owned exporter sends them (links are still not passed to `redact`), and to the `attributes` of `emitLog` records before log export; log messages are not scrubbed and `redact` does not run on log records. Previously such values were stored and exported as given unless a `redact` hook removed them.
  
  Credentials in `url.full` are now masked in every form a URL parser reads them (leading whitespace or control characters, backslashes or a single slash after the scheme), and a failure while scrubbing a span link is counted as `otel.redact.link`. With several apps, log export uses the `http.redactQueryKeys` of the first app that enabled `logs.export`.

- [#65](https://github.com/nestrix-js/nestrix/pull/65) [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249) Thanks [@lamberto15](https://github.com/lamberto15)! - Roles in the dashboard and new-error-group alerts ([#34](https://github.com/nestrix-js/nestrix/issues/34) with [#19](https://github.com/nestrix-js/nestrix/issues/19) and [#26](https://github.com/nestrix-js/nestrix/issues/26)). A viewer of the standalone server (`meta.access.role` is `viewer`) no longer sees write controls: the Alerts page hides create, edit, test and delete, and the Errors page hides the resolve, ignore and reopen buttons (the server refused those writes already). The Alerts form now creates and edits `new_error_group` rules (service, route and environment optional; no threshold or window) and takes an environment for every rule kind except SLO burn rate, which takes it from its SLO. In `@nestrix-js/nestjs`, log lines held for undecided traces under tail sampling are also bounded by about 4 MiB of text per process; a line past the bound is dropped and counted, as past the count bounds.
- Updated dependencies [[`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`e4f3610`](https://github.com/nestrix-js/nestrix/commit/e4f3610fd45961a8d92df7488fb1e9899eec0746), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249), [`07b7099`](https://github.com/nestrix-js/nestrix/commit/07b709929f20f98a988116ca67900d31d353f249)]:
  - @nestrix-js/ui@0.8.0

## 0.7.0

### Minor Changes

- [#63](https://github.com/nestrix-js/nestrix/pull/63) [`13debc2`](https://github.com/nestrix-js/nestrix/commit/13debc20f5ea6c1f94e1a0618d573359fca3d04e) Thanks [@lamberto15](https://github.com/lamberto15)! - New `export.onFailure` option ([#60](https://github.com/nestrix-js/nestrix/issues/60), D-110): a synchronous callback called once per failed export of Nestrix's own OTLP pipeline, for traces, logs and metrics, after the exporter's own retries (exactly when `getExportStatus()`'s `failures` total for that signal goes up). It receives a frozen `{ signal, reason, httpStatus, error? }` (`NestrixExportFailureEvent`, exported with `NestrixExportFailureCallback`), so an app can count failed exports in its own metrics, such as a `prom-client` counter, without polling. A callback that throws or returns a rejected promise is counted and logged once and never affects the export or the app. It is not called when the host's OpenTelemetry SDK owns the signal. A value that is not a function throws, like other invalid options.

- [#63](https://github.com/nestrix-js/nestrix/pull/63) [`13debc2`](https://github.com/nestrix-js/nestrix/commit/13debc20f5ea6c1f94e1a0618d573359fca3d04e) Thanks [@lamberto15](https://github.com/lamberto15)! - OTLP headers can come from a secret file ([#62](https://github.com/nestrix-js/nestrix/issues/62), D-111). `OTEL_EXPORTER_OTLP_HEADERS_FILE`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS_FILE`, `OTEL_EXPORTER_OTLP_LOGS_HEADERS_FILE` and `OTEL_EXPORTER_OTLP_METRICS_HEADERS_FILE` name a file (a Docker or Kubernetes secret) whose trimmed content is used as the matching headers variable, in the same `key=value,...` format, read once at startup. The variable itself wins when both are set, and `export.otlp.headers` still wins over both, key by key. A missing, unreadable or empty file logs one error (never its content) and Nestrix exports without those headers; the app still starts.

- [#63](https://github.com/nestrix-js/nestrix/pull/63) [`13debc2`](https://github.com/nestrix-js/nestrix/commit/13debc20f5ea6c1f94e1a0618d573359fca3d04e) Thanks [@lamberto15](https://github.com/lamberto15)! - `state` joins the query-string keys whose values are recorded as `REDACTED` by default ([#61](https://github.com/nestrix-js/nestrix/issues/61)). OAuth and OpenID Connect callbacks carry `code` (already redacted) and `state`, which binds the callback to the browser session that started it. Routes that use `?state=` as an ordinary filter now record it as `REDACTED` too; nothing else changes, and `http.redactQueryKeys` still only adds keys.

### Patch Changes

- Updated dependencies []:
  - @nestrix-js/ui@0.7.0

## 0.6.0

### Minor Changes

- [#57](https://github.com/nestrix-js/nestrix/pull/57) [`7261822`](https://github.com/nestrix-js/nestrix/commit/7261822213c7f1acec1a8616f11dcba7f4f3c3c0) Thanks [@lamberto15](https://github.com/lamberto15)! - Error tracking (issues [#22](https://github.com/nestrix-js/nestrix/issues/22) to [#25](https://github.com/nestrix-js/nestrix/issues/25), D-93, D-94):
  
  - One thrown error is one occurrence. An exception recorded again on its way up (the controller's method span, the server span) is marked `nestrix.exception.propagated` and no longer counted twice in the error list, the error groups, the dashboard and the MCP tools, in the embedded dashboard and the standalone server. Spans from older SDKs with the same exception on a span and its child count once too.
  - New `recordError(error, attributes?, options?)`: report an error your app handled (from a `@Catch()` filter, for guard and middleware errors; from a job that retries). It records on the local root span of the current trace with `exception.escaped = false`, once per error object per trace, sets error status unless the exception is expected (`fail` overrides), never throws, and does nothing while Nestrix is disabled.
  - Exceptions that map to a status below 500 (`NotFoundException`, `BadRequestException`...) are recorded but marked `nestrix.exception.expected` and left out of error lists and groups; they stay in the trace view. The new `errors.expected` option marks more (classes, names, `RegExp`s, or a predicate) or none (`false`). Route error rates and SLOs are unchanged.
  - Traces get `hasErrors` (any span failed, for example a failed job or an error recorded below the root) and the trace list a `hasErrors=true|false` filter; the dashboard marks such rows "errors inside" and adds an Errors filter, and the MCP `find_traces` tool takes `hasErrors`. The standalone server adds migrations `0012_traces_has_errors.sql` (nullable columns on `traces` and `spans`, no rewrite) and `0013_traces_has_errors_index.sql` (a partial index; see the server README's upgrade notes for its locks).

- [#57](https://github.com/nestrix-js/nestrix/pull/57) [`7261822`](https://github.com/nestrix-js/nestrix/commit/7261822213c7f1acec1a8616f11dcba7f4f3c3c0) Thanks [@lamberto15](https://github.com/lamberto15)! - Measure how long `pg` waited for a pooled connection ([#38](https://github.com/nestrix-js/nestrix/issues/38)). The `pg` integration now also wraps `Pool.prototype.connect` (which `pool.query()` uses) and records `db.client.connection.wait_time` (seconds), `db.client.connection.count` (`idle`, `used`) and `db.client.connection.pending_requests` per `db.client.connection.pool.name` (`host:port/database`, never the user or password) through the OpenTelemetry metrics API, so a host `MeterProvider` or Prometheus bridge sees them; nothing with `metrics: false`. Inside a trace, an acquisition that found no free client and waited at least `integrations.pg.poolWaitThresholdMillis` (default 5 ms; `false` for none) adds a short `pg.pool.connect` span, so a request that waited for a free connection no longer looks like a slow query. Query spans still cover the query only, and a free client adds nothing.

- [#57](https://github.com/nestrix-js/nestrix/pull/57) [`7261822`](https://github.com/nestrix-js/nestrix/commit/7261822213c7f1acec1a8616f11dcba7f4f3c3c0) Thanks [@lamberto15](https://github.com/lamberto15)! - Keep secrets in URL path segments out of exported spans ([#48](https://github.com/nestrix-js/nestrix/issues/48)). The values of route parameters named `token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `apikey`, `password`, `passwd`, `secret`, `client_secret`, `signature`, `sig`, `jwt`, `session` or `sessionid` are now written as `REDACTED` in the server span's `url.path` by default: a request to `/invitations/abc123` on the route `/invitations/:token` records `/invitations/REDACTED`. `http.redactPathParams` adds names to that list. `http.recordPath: 'template'` records the matched route template as `url.path` instead (no `url.path` for a request that matched no route); the default stays `'raw'`, and `ignore.paths` always matches the raw path. `http.redactOutgoingPath` takes path patterns (`'/v1/invitations/:token'`, optionally after an origin) or regular expressions whose matching segments are written as `REDACTED` in outgoing requests' `url.full`.

### Patch Changes

- [#57](https://github.com/nestrix-js/nestrix/pull/57) [`7261822`](https://github.com/nestrix-js/nestrix/commit/7261822213c7f1acec1a8616f11dcba7f4f3c3c0) Thanks [@lamberto15](https://github.com/lamberto15)! - A switched-off Nestrix no longer touches your classes or loads the OpenTelemetry SDK ([#41](https://github.com/nestrix-js/nestrix/issues/41)). With `NESTRIX_ENABLED=false`, or `forRoot({ enabled: false })`, `NestrixInstrument` leaves every controller and service instance exactly as Nest created it. The SDK, the exporters and the dashboard code are now loaded with `import()` only when Nestrix is on, so importing the package in a disabled app costs a few milliseconds instead of tens. New `nestrixInstrumentIf(enabled)` returns `NestrixInstrument` or `undefined`, for switching method spans from configuration (for example together with `forRootAsync`).
- Updated dependencies [[`7261822`](https://github.com/nestrix-js/nestrix/commit/7261822213c7f1acec1a8616f11dcba7f4f3c3c0)]:
  - @nestrix-js/ui@0.6.0

## 0.5.0

### Minor Changes

- [#55](https://github.com/nestrix-js/nestrix/pull/55) [`26c3c50`](https://github.com/nestrix-js/nestrix/commit/26c3c504adf4aebc28bd140c8e34e7c1c2dc1c2c) Thanks [@lamberto15](https://github.com/lamberto15)! - Report failed and dropped exports to the host application ([#21](https://github.com/nestrix-js/nestrix/issues/21), [#39](https://github.com/nestrix-js/nestrix/issues/39)). When Nestrix owns the OpenTelemetry pipeline, an export of spans, log records or metrics that starts failing logs one warning through Nest's `Logger` (context `Nestrix`) with the reason (`unreachable`, `unauthorized`, `rate_limited`, `server_error`, `timeout`, `not_supported`, `other`) and HTTP status, and one line when it recovers; never one per batch. The new `getExportStatus()` export returns a read-only snapshot per signal (state, last success and failure, consecutive failures, totals by reason, items dropped from the bounded queue), and two observable counters, `nestrix.export.failures{signal,reason}` and `nestrix.export.dropped{signal}`, reach the registered `MeterProvider`. A metrics URL that answers 404, 405 or 501 (such as the Nestrix standalone server) now gets one log line and metric export stops; traces and logs continue. Nothing changes with a host-owned OpenTelemetry SDK.

- [#53](https://github.com/nestrix-js/nestrix/pull/53) [`a81c3f8`](https://github.com/nestrix-js/nestrix/commit/a81c3f89ba01fa8f552d5d462bf0a0e989dc5efa) Thanks [@lamberto15](https://github.com/lamberto15)! - Add `emitLog({ level, message, context?, error?, attributes? })`: an application's own logger (a `ConsoleLogger` subclass, a pino destination) can now send its already-redacted lines through the same path as `NestrixLogger`: to `/v1/logs` with the active span's trace and span id when `logs.export` is on, and next to their trace in the dashboard. It never throws, and with Nestrix disabled it returns without reading the record. `NestrixLogger` now uses the same path, with no change in behaviour.

- [#51](https://github.com/nestrix-js/nestrix/pull/51) [`246cdc0`](https://github.com/nestrix-js/nestrix/commit/246cdc01781b72a520c1d7308d089ba411095aa6) Thanks [@lamberto15](https://github.com/lamberto15)! - Add the `@nestrix-js/nestjs/testing` subpath with `createInMemorySpanCapture()`, which captures finished spans in memory for tests of an app that uses Nestrix. New docs: "Testing your app" and a mail recipe (`methods.include` or `withSpan` for SMTP and library transports).

- [#54](https://github.com/nestrix-js/nestrix/pull/54) [`7bd3c50`](https://github.com/nestrix-js/nestrix/commit/7bd3c50366d001daaf20aab02e9162e360e66918) Thanks [@lamberto15](https://github.com/lamberto15)! - Add `bullmqTelemetry()`, BullMQ's `telemetry` implemented on Nestrix's own OpenTelemetry API with no dependency on `bullmq` or `bullmq-otel` (issue [#20](https://github.com/nestrix-js/nestrix/issues/20)). Pass `telemetry: bullmqTelemetry({ tracerName })` to `BullModule.forRoot()`. It looks its tracer up on first use, so BullMQ's producer, consumer and complete/fail spans are recorded in ESM apps, where a `new BullMQOtel()` created in `BullModule.forRoot()` loads the CommonJS copy of `@opentelemetry/api` before Nestrix registers its provider and silently records nothing. A failed job's `process` span now carries the exception and error status, the job's return value is never recorded, BullMQ's parentless housekeeping spans are dropped unless `rootSpans: true`, and `enableMetrics: true` adds BullMQ's job metrics. The README's BullMQ section now uses the helper and shows how to keep `bullmq-otel` by building it on first use.

### Patch Changes

- Updated dependencies [[`d677d0b`](https://github.com/nestrix-js/nestrix/commit/d677d0b8b5b3e21d45edea2ed4c33c2cd09e9dd6)]:
  - @nestrix-js/ui@0.5.0

## 0.4.0

### Minor Changes

- [`ede878b`](https://github.com/nestrix-js/nestrix/commit/ede878bdc1bf6a338ddc802a251ef335741558c2) Thanks [@lamberto15](https://github.com/lamberto15)! - **Errors page: releases, real states, a weekday by hour grid and errors per release.** Each error group now says which release(s) it was seen in (the newest, and the first when it differs), and its state (New, Regressed, Ongoing, Quiet) is computed by the backend from every stored occurrence instead of being guessed from the window: Regressed means seen before, absent for 24 hours or a whole release, and back. A new "When errors happen" card shows error events by weekday and hour (UTC) over the last 7 days, or what the embedded store holds, and "Errors per release" charts events per 1,000 requests where requests are counted. New endpoint `GET <path>/api/v1/errors/insights` (embedded and standalone server); `errors/groups` gains optional fields (`state`, `firstEverUnixMs`, `lastEverUnixMs`, `firstSeenRelease`, `lastSeenRelease`, `releases`, `history`). All additions are optional, so older clients keep working.

- [`4ffecec`](https://github.com/nestrix-js/nestrix/commit/4ffecec23e4a7a0d45c281cadcb7de4ed7705115) Thanks [@lamberto15](https://github.com/lamberto15)! - **The standalone server's Profiler shows each instance's CPU, event-loop delay, heap and RSS, and suggests which one to capture.** With `export.profiler: true`, each check-in now also sends `runtimeSample`. It carries CPU since the previous check-in, heap used and RSS, read at that moment with no extra timer. When the process also runs the embedded dashboard, it adds the event-loop delay p99 from the Runtime view. The server keeps the latest figures per instance and returns them in `GET /api/v1/instances`. The Profiler page shows them, with "—" when an instance does not report a figure (an older SDK, or no loop figure without the dashboard). It marks an instance "Suggested" when it is clearly busier than the other instances of its service. The fields are optional and additive: older SDKs and servers keep working.

- [`c90a19c`](https://github.com/nestrix-js/nestrix/commit/c90a19cc9e084a7c7c151f38b9214256c78e9d91) Thanks [@lamberto15](https://github.com/lamberto15)! - **Dependencies, Classes and Map show the change against the previous window.** The three answers now carry the window just before the current one of the same length (optional fields: `previousCovered`, `note`, `previousTotals`, and `previous` on every dependency, class and edge), in the embedded dashboard and the standalone server. The tiles show their change, the Dependencies and Map tables a "p95 change" column and the Classes table an "Avg change" column; a window that statistics do not cover yet shows "—" with the reason. Older servers keep working and show "—".

### Patch Changes

- Updated dependencies [[`ede878b`](https://github.com/nestrix-js/nestrix/commit/ede878bdc1bf6a338ddc802a251ef335741558c2), [`4ffecec`](https://github.com/nestrix-js/nestrix/commit/4ffecec23e4a7a0d45c281cadcb7de4ed7705115), [`c90a19c`](https://github.com/nestrix-js/nestrix/commit/c90a19cc9e084a7c7c151f38b9214256c78e9d91)]:
  - @nestrix-js/ui@0.4.0

## 0.3.0

### Minor Changes

- [`9484441`](https://github.com/nestrix-js/nestrix/commit/9484441b9bae56fbdd7e769aba2659b508fe9da0) Thanks [@lamberto15](https://github.com/lamberto15)! - **Every dashboard page redesigned** in the style of the Overview: one page header that says what the page answers and where its numbers come from, a strip of KPI tiles, charts before tables (stacked area and bar charts, donuts, gauges), tables with bars, chips and sparklines in the rows, loading skeletons and friendly empty states, and layouts that work in dark and light themes and at phone width. Requests, Errors, Routes, Classes, Map, Queries, Dependencies, Runtime, Profiler (flame graph coloured by origin: your code, `node_modules`, Node, V8), the trace view, SLOs, Settings and the standalone server's login page. No API changes.

### Patch Changes

- Updated dependencies [[`9484441`](https://github.com/nestrix-js/nestrix/commit/9484441b9bae56fbdd7e769aba2659b508fe9da0)]:
  - @nestrix-js/ui@0.3.0

## 0.2.0

### Minor Changes

- [`125c808`](https://github.com/nestrix-js/nestrix/commit/125c808658db8a5eb4892b7f720f450e40a0c1bf) Thanks [@lamberto15](https://github.com/lamberto15)! - New **route detail** page (`/route?method=&route=`) that explains why a route changed, window against window or release against release: a "What changed" summary with ranked findings (a new statement, an N+1 pattern, a slower statement, dependency or method, new or more errors, and what got faster), time per request by span kind for each side, statements, methods, dependencies, errors and the slowest traces. Served by the new `GET api/v1/routes/explain` on both the embedded dashboard and the standalone server. Reached from the Overview, the Routes page and the trace view. The Queries, Dependencies, Classes and Errors pages accept filters (`q`, `name`, `class`, `type`) so each finding links straight to its rows.

- [`92a27f8`](https://github.com/nestrix-js/nestrix/commit/92a27f82e9c63bde67286e938dc34908f7ead7d6) Thanks [@lamberto15](https://github.com/lamberto15)! - **Span limits per trace.** One trace now records at most `maxSpansPerTrace` spans in the app (default 10,000; `false` turns the limit off). Spans past it are not recorded but counted by kind, and the totals are written on the trace's root span as `nestrix.trace.spans_dropped` and `nestrix.trace.spans_dropped.<kind>`; route and class statistics still count every call. The standalone server stores at most `NESTRIX_MAX_SPANS_PER_TRACE` spans per trace (default 50,000), always keeping root spans and the spans that carry the counts. The trace view shows how many spans were omitted. Background: a single job (for example a BullMQ job that writes one row at a time) can produce thousands or millions of spans in one trace.

### Patch Changes

- [`c0a11a3`](https://github.com/nestrix-js/nestrix/commit/c0a11a3e28aade829123c7ef520f9cefdbbf767e) Thanks [@lamberto15](https://github.com/lamberto15)! - Large job traces (thousands of spans) made the standalone server's Overview and Classes slow; own time is now computed in one pass with a new index, and children on a host with a slightly slow clock are no longer missed. The route explain endpoint also loads at most 200,000 spans per side.
- Updated dependencies [[`c0a11a3`](https://github.com/nestrix-js/nestrix/commit/c0a11a3e28aade829123c7ef520f9cefdbbf767e), [`125c808`](https://github.com/nestrix-js/nestrix/commit/125c808658db8a5eb4892b7f720f450e40a0c1bf), [`92a27f8`](https://github.com/nestrix-js/nestrix/commit/92a27f82e9c63bde67286e938dc34908f7ead7d6)]:
  - @nestrix-js/ui@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies []:
  - @nestrix-js/ui@0.1.1

## 0.1.0

### Minor Changes

- 517b5b7: New **Overview** home page in the dashboard: a health score with a one-sentence verdict, what needs attention and what got better compared with the previous 15 or 60 minutes (routes, errors, dependencies and, on the standalone server, SLOs), KPI tiles with their change, latency percentiles with release markers, donuts for responses by status and where request time goes, and the Apdex split. Served by the new `GET api/v1/overview` on both the embedded dashboard and the standalone server. The request list moves to `/requests`; old links are redirected.
  
  **Remote CPU profiling through the standalone server.** With `export: { profiler: true }` (off by default), an app instance checks in with the standalone server every 15 s over its export endpoint and ingest key; an admin picks an instance in the server's Profiler page and starts a capture, which the instance runs and uploads itself. The server never connects to an instance.
- b626440: 1.0 API review (D-69). Renames and removals, before anything is published:
  
  - `ignore.routes` is now `ignore.paths` (it matches literal request paths, not route templates).
  - `methods.enabled` is gone: `methods: false` turns method spans off.
  - The types `NestrixMethodOptions` and `NestrixIntegrationOptions` are now `NestrixMethodsOptions` and `NestrixIntegrationsOptions`.
  - `SpanOptions` is no longer re-exported; import it from `@opentelemetry/api`.
  - `logs.export` follows the metrics rule: it starts only when Nestrix owns the trace provider and trace export is on. A host-owned SDK gets no Nestrix `LoggerProvider` (one log line says so), and `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` alone no longer turns it on.
  - Fixed: exported metrics carried no `service.version`.
  - `user` and `authorize` accept a callback with a typed request parameter; `RedactHook` may return `void`.
  - Internal to the bundled UI: `SpanRecord.service`, a required `MetaResponse.mode`, and `statistics.windowsMinutes` renamed `windowMinutesOptions`.
- decbfa6: App map API. The dashboard serves `GET api/v1/map?windowMinutes=15|60`: the app and what it calls (databases, caches, HTTP hosts, queues), with calls, errors, p50 and p95 per target, built from the sampled traces in the in-memory store. At most 200 nodes; targets past that fold into one `other` node.
- 5d9ef74: Document BullMQ background jobs: setup with `bullmq-otel` and the trace shape (the job's processing is a child of the enqueue span).
- 6c7585e: Class statistics. While the dashboard is on, calls reported by level 2 method wrappers are counted before sampling per class and method (calls, errors, total and largest duration, bounded at 500 classes by 50 methods), and `GET /_nestrix/api/v1/classes?windowMinutes=15|60` returns the window sums plus an own-time estimate per method taken from the sampled spans in the store.
- 5fc299f: Dashboard: a Classes view (per-class calls, errors, average, total and estimated own time, expandable to methods, sortable, 15 or 60 minute window, with the `main.ts` line shown when method spans are off) and a Map view (the app in the centre and what it calls, edges labelled with calls, p95 and error rate and coloured by error rate, with the same edges in a table below).
- 23fcc98: On-demand CPU profiler in the embedded dashboard (D-70). A new Profiler tab starts a capture of 1 to 120 seconds (default 30) with `v8.startCpuProfile`, one at a time per process, and shows a flame graph, the top functions by self time and a `.cpuprofile` download; the last three captures are kept in memory. Nothing is loaded or running between captures. Starting a capture briefly pauses the app (about 10 ms per MB of compiled code); the dashboard shows the last measured pause before you start.
  
  New option `ui.profiler` (default `true`): the profiler is offered only where the dashboard is authenticated (`enabled: true` with `auth`, or `'auto'` with the startup token or `auth`); `false` removes it and its routes. Starting a capture is the dashboard's first state-changing request: besides dashboard access it requires `Sec-Fetch-Site: same-origin`, an `Origin` equal to the server's own origin, a JSON body and a `Content-Length` of at most 1 KB. Behind a reverse proxy, pass the original `Host` header. `meta` gains `profiler: { available, running }`.
- 9434a2d: Database and cache spans (level 3), with no setup and no Node flags. `pg` queries are traced whenever `pg` is installed (`integrations.pg: false` turns it off): client and pool, promise, callback, `pg-cursor` and `pg-query-stream`, including a nested `pg` copy an ORM such as MikroORM loaded at import time or in a provider factory (a copy first loaded during a request is not traced). A span covers the query only, not the wait for a pool connection, and lands in the trace of the request that issued it even when the pool is contended; a pool that cannot connect records an error span. `mysql2` (`integrations.mysql2: true`) and `ioredis` (`integrations.ioredis: true`) are opt-in, because once anything subscribes to their tracing channels mysql2 swallows an error from an event-emitter query with no `'error'` listener and ioredis swallows the rejection of a failing command nobody awaits, where either would otherwise crash the process. Redis commands that run outside any trace (connection handshakes, commands queued before the connection was ready) produce no span unless `integrations.ioredis.rootSpans` is `true`. Spans follow the current OpenTelemetry database conventions (`db.system.name`, `db.query.text`, `db.operation.name`, `db.namespace`, `server.address`, `server.port`). Statements are recorded with every literal replaced by `?`, comments removed and `IN (…)` lists collapsed, capped at 2,048 characters; a statement that cannot be parsed safely is replaced by a fixed placeholder text. For Redis only the command and its key are recorded. Bind parameters and values are never recorded.
- be61ad9: Embedded dashboard. With `@nestrix-js/ui` installed (an optional peer of `@nestrix-js/nestjs`, same version), `NestrixModule` serves a read-only dashboard at `/_nestrix` from inside the application, on Express, Fastify and platform-node: recent traces, one trace's spans, errors, and per-route statistics counted before sampling. Routes sit outside the global prefix and versioning and are registered with the adapter's own `get` in `onModuleInit`; every response is written to the raw response with the dashboard's own Content-Security-Policy and no CORS headers, whatever the host's CORS configuration. By default (`ui: 'auto'`) it is served only when `NODE_ENV` is `development` or unset, to loopback requests without forwarding headers that carry the startup token: open the link Nestrix logs once the application listens. `ui: { enabled: true, auth }` serves it in any environment behind a token or a custom `authorize(request)`. Dashboard requests are not traced, and a host route that shadows the dashboard is logged once. `ui.startupToken: false` opts out of the startup token (a same-host reverse proxy then exposes the dashboard when `NODE_ENV` is unset). A host that owns its OpenTelemetry SDK adds `nestrixSpanProcessor()` to its `spanProcessors` to feed the dashboard. The new `store` option (`maxTraces`, `maxBytes`) bounds the in-memory store, oldest trace evicted first. Route statistics are counted before sampling, and the error list holds spans with error status (5xx; a thrown 4xx is not an error).
- 86d470c: Headless tracing: `NestrixModule.forRoot()` and `forRootAsync()`, option resolution with `OTEL_*` and `NESTRIX_ENABLED` environment variables, and Nestrix's internal diagnostics.
- 2d69468: HTTP server spans on Express, Fastify and platform-node, named by route template, with handler attribution (`code.function.name`), exceptions thrown by handlers and pipes, client-abort marking (`nestrix.http.aborted`), header allowlists and query redaction. Process-level errors are observed through `uncaughtExceptionMonitor` only.
- 0f55f44: Log correlation. `NestrixLogger` (a Nest `ConsoleLogger`) adds `trace_id` and `span_id` of the active span to text and JSON log lines, and `getTraceIds()` returns them for pino, winston and `nestjs-pino`. With `logs: { export: true }` and the optional packages `@opentelemetry/sdk-logs` and `@opentelemetry/exporter-logs-otlp-http` installed, every record is also sent over OTLP/HTTP to `/v1/logs`.
- 3efd802: New package `@nestrix-js/mcp`: a stdio MCP server that lets an AI assistant read Nestrix data (traces, errors, route and class statistics, the app map) from an embedded dashboard or the standalone server, with `get_trace` and `explain_slowness` written for models (repeated statements, self times, slow spans) and one write tool, `start_profile`, that starts a CPU capture on an embedded dashboard. It shares one version with `@nestrix-js/nestjs` and `@nestrix-js/ui`.
- d76bb8c: Method spans: no span for a non-entry method called outside a trace; `@Global()` root modules, several apps per process, and `*Service`/`*Repository` classes with enhancer-like method names are handled.
- 41b3510: Method spans (level 2). `NestFactory.create(AppModule, { instrument: NestrixInstrument })` traces the methods of the app's own controllers, services, repositories and BullMQ processors as `ClassName.method` spans nested under the request; `composeInstrument(NestrixInstrument, other)` combines it with another tool's `instrument`. "The app's own" classes are those the app's modules list statically, reached from the root module through static `imports`; providers registered by dynamic modules (`forRoot`, `register`, `forFeature`) and modules that define such factories are not traced unless named in `methods.include`. `methods.exclude` wins over everything, `methods.enhancers` opts in guard, pipe, interceptor and filter spans, and `methods.enabled: false` turns method spans off. `@Cron`, `@Interval` and `@Timeout` methods start a new trace per run, linked to the span active when they run; a processor's `process` is a child of BullMQ's consumer span when there is one. Methods are wrapped without `Proxy` and without touching prototypes, so method-level guards, `@HttpCode` and `Reflector` metadata keep applying. A method that returns a native promise returns a new promise that settles the same way, so the promise a traced method returns must be handled by its caller. Not applied under `@nestjs/testing`.
- d76bb8c: Metrics: `metrics.export` option; the owned meter provider starts at bootstrap so a host provider registered in `onModuleInit` wins; `url.scheme` on the request histogram.
- d16709a: Microservice tracing: SERVER spans for `@MessagePattern` and CONSUMER spans for `@EventPattern` handlers, parented on the trace context carried in the packet metadata (TCP, Redis, NATS, RabbitMQ, Kafka, MQTT 5); CLIENT spans for `send` and PRODUCER spans for `emit` on `ClientsModule` clients, with the trace context injected through the client's dispatch hook. `instrumentClient(client)` instruments a client created outside dependency injection, and `nestrixPreRequestHook` gives handler spans in a hybrid app (`connectMicroservice(options, { deferInitialization: true }).registerPreRequestHook(nestrixPreRequestHook)`).
- 42919f2: Node.js 26.13 or later is now required (`engines: >=26.13.0`). Node 22 and 24 are no longer supported.
- d99bd96: Outbound HTTP client spans for `node:http`/`node:https` and for `fetch`/undici (the copy bundled in Node and the `undici` package), from diagnostics channels: a child span of the active span, `traceparent` sent unless the caller set one, Nestrix's own export requests and suppressed contexts not traced, `ignore.outgoing` honoured, and query values and headers recorded under the privacy defaults.
- b92d662: Releases and users. `service.version` is now set on the Nestrix-owned resource from the new `serviceVersion` option, falling back to `resourceAttributes`, `OTEL_RESOURCE_ATTRIBUTES`, `GIT_SHA` and `npm_package_version`, and the dashboard's `meta` reports it. The opt-in `user` option reads the user behind a request (for example `(req) => req.user?.id`) and records it as `user.id` on the server span; it gets the same request object your guards see on Express, Fastify and platform-node. The query API's trace list gains `type` (`http`, `job`, `scheduled`, `other`), `release` and `user` on each item, and filters by all three.
- 6e6372c: Metrics: `http.server.request.duration` for every request (sampled or not) and runtime metrics (event-loop delay, V8 heap, RSS, CPU time), recorded through `@opentelemetry/api` so a host `MeterProvider` receives them. When Nestrix owns the tracer provider and exports traces, it also exports metrics over OTLP/HTTP to `/v1/metrics`, given the optional peers `@opentelemetry/sdk-metrics` and `@opentelemetry/exporter-metrics-otlp-http`. New option `metrics?: false | { runtime?: boolean }`.
- 7b06cb6: Query API: the lists and statistics accept an optional `service` parameter (traces, errors, routes, classes, map), and `meta` reports `mode` (`embedded` here) for the standalone server's multi-service API. The embedded dashboard serves one application, so a `service` other than its own name answers empty results.
- fdc3896: Dashboard: an SLOs page for the standalone server (objective, attainment, error-budget bar, 1 h and 6 h burn rates, create, edit and delete). It is hidden in an embedded dashboard.
- 8b3bc8c: Dashboard: slow (over 100 ms) database spans are highlighted in the trace waterfall, a Queries panel lists statements repeated three or more times with count and total time (picking one highlights its spans), a span's links open the linked trace when it is still in the store, and the request list gains a type filter (All, HTTP, Jobs, Scheduled), release and user filters, and release and user columns that show when a listed trace has them.
- a7fbe49: Dashboard for the standalone server: a service selector (shown when more than one service has data; the choice is in the URL and sent as `service` to the request, error, route, class and map queries), a map that lays several services out with their calls to each other drawn apart from their calls to external targets, a "standalone server" badge with a note that statistics come from stored spans, a sign-out button, and a redirect to the login page on a 401.

### Patch Changes

- 33f0311: The Classes page no longer says "Method spans are off" for a service that exports method spans but has been idle longer than the selected window. `GET api/v1/classes` gains `methodsState` (`on`, `off` or `no-data-in-range`); `methodsEnabled` stays and is true unless the state is `off`. The standalone server reports `off` only when the service has never sent a method span within the data kept, and the page shows "No method spans from this service in the selected range" otherwise. The setup hint now also names `NestFactory.createApplicationContext` and `NestFactory.createMicroservice`.
- 7b32873: README links to the compatibility matrix and upgrade guide; the optional `@nestjs/microservices` peer range is now `^12.0.4`, the first version with the hooks microservice tracing needs.
- bc98802: Dependencies page and request timeline. `GET api/v1/dependencies` lists each outbound target (database, cache, HTTP host, queue) with calls, errors, p50 and p95 and a per-bucket calls and p95 series; the new Dependencies view shows them by total time with sparklines and opens the slowest call's trace. `GET api/v1/traces/timeline` counts sampled requests per bucket as ok, 4xx and 5xx or error; a stacked chart above the request list sets a time range on the list by dragging or clicking a bar, through the new `fromUnixMs` and `toUnixMs` parameters of `GET api/v1/traces`. Both are built from the stored, sampled traces.
- bbd7b9b: Errors page: a "Grouped" view (the default) groups the errors of the last 15 or 60 minutes by error type, normalised message (numbers, UUIDs, hex ids, quoted strings and emails replaced) and route, with count, first and last seen, a trend sparkline and the recent occurrences linking to traces; "All" is the previous list. New `GET api/v1/errors/groups` (embedded and standalone). Built from the stored, sampled traces.
- e2f0a14: Nestrix's own resource now carries a random `service.instance.id` per process, so replicas of one service can be told apart in the standalone server. Set the attribute yourself with `resourceAttributes` or `OTEL_RESOURCE_ATTRIBUTES` to override it.
- 493bc9e: The request list's "Jobs" filter now means "traces that include job processing": `TraceSummary.hasJob` is true when any span of the trace is a consumer span or has `nestrix.entry = "job"`, and `type=job` matches it whatever the root (a request that enqueued a job appears under both HTTP and Jobs). Such rows get a "job" badge.
- 0ae7e16: Logs next to the trace: the standalone server keeps identical log lines sent in the same millisecond (a retried export is still stored once) and takes its per-trace locks in lock-key order. In the embedded dashboard, trace entries made only by log lines no longer push real traces out of the store (they are capped at 10% of `store.maxTraces`), limits are enforced from the background drain instead of inside the logger call, and `ui.logs: false` stops keeping log lines.
- c6c97d6: MCP: never echo the access value in errors; `get_trace` stays bounded on deep or cyclic traces (200 KB cap); telemetry text is kept on one line and results say it is data, not instructions; a refused profiler start explains the reverse-proxy `Host` requirement.
- c9e4067: New Queries page and `GET api/v1/queries`: database and cache statements (`db.query.text`) aggregated across the stored, sampled traces of a 15 or 60 minute window, with count, total, average, p95, max, errors, traces, the number of traces where a statement ran 3 or more times (N+1 candidates) and up to 3 example traces. Sortable, with an N+1 filter. The numbers come from sampled traces, not from every query.
- 358782c: README: method spans (level 2), database and cache spans (level 3), BullMQ jobs, microservices, releases and users, and the classes and map views.
- 818d485: Routes view: selecting a route now shows its latency histogram (counted before sampling, with p50, p95 and p99 marked); a click on a bar opens the request list for that latency range. A new Compare tab compares the last window with the previous one, or two releases seen in the stored traces, in a sortable table that highlights regressions. New query API routes `GET api/v1/routes/histogram` and `GET api/v1/routes/compare`, and a `maxDurationMs` filter on `GET api/v1/traces`, in the embedded dashboard and the standalone server.
- 1df686a: Dashboard: a Runtime view for the embedded dashboard. While the dashboard is on, a small in-process sampler (every 10 s, unref'd, stopped at shutdown, nothing per request, no MeterProvider needed) keeps 60 minutes of event loop delay (p50, p99, max), heap, RSS, external memory, CPU user and system percent and active handles, served by `GET api/v1/runtime`. The UI shows current-value tiles and four charts. `meta.runtime.available` is false in the standalone server, which hides the tab.
- 3f21a29: The standalone server gains read-only, revocable API tokens for tools such as the MCP server: `Authorization: Bearer nxt_…` reads the query API's read routes (meta, traces, trace, errors, routes, classes, map) and nothing else. The dashboard has a Settings page, shown only by the standalone server, to create a token (shown once, with a copy button), list tokens and revoke them.
- d64c251: Standalone server: browser sign-in works again. The login page's `no-referrer` policy made browsers send `Origin: null` with the form, which the origin check refused, so every browser sign-in got 403. Pages now use `Referrer-Policy: same-origin`, and a missing or `null` Origin is accepted only with `Sec-Fetch-Site: same-origin`; cross-site and same-site requests stay refused. A Playwright test now submits the real login form.
- 2bc2304: Dashboard: the trace view opens with "Where the time went" (own time by database, cache, outbound HTTP, messaging, your code and other, as a stacked bar with percentages, plus the top five classes or spans) and a "Critical path" toggle that highlights the spans that determine the trace's end time. Request rows show a duration bar relative to the slowest listed row. The request toolbar can save the current filters under a name (kept in this browser), apply or delete them, and copy a link to the filtered view.
- bc19982: Logs next to the trace. With the dashboard on, `NestrixLogger` lines written under a recording span are kept with their trace (after the logger's `redact`, cut to 8 KiB, at most 200 per trace, counted in the store's byte budget and evicted with the trace) and served by `GET api/v1/trace/logs?id=`. The trace view lists them in a Logs panel with level colouring, marks the waterfall rows of the spans that logged, and selects a line's span on click. The standalone server accepts OTLP logs on `/v1/logs` with the same protections as `/v1/traces` and keeps records that carry a trace id. Not a log backend: there is no search across lines.
- Updated dependencies [517b5b7]
- Updated dependencies [b626440]
- Updated dependencies [decbfa6]
- Updated dependencies [5d9ef74]
- Updated dependencies [6c7585e]
- Updated dependencies [5fc299f]
- Updated dependencies [33f0311]
- Updated dependencies [7b32873]
- Updated dependencies [23fcc98]
- Updated dependencies [9434a2d]
- Updated dependencies [bc98802]
- Updated dependencies [be61ad9]
- Updated dependencies [bbd7b9b]
- Updated dependencies [86d470c]
- Updated dependencies [2d69468]
- Updated dependencies [e2f0a14]
- Updated dependencies [493bc9e]
- Updated dependencies [0f55f44]
- Updated dependencies [0ae7e16]
- Updated dependencies [c6c97d6]
- Updated dependencies [3efd802]
- Updated dependencies [d76bb8c]
- Updated dependencies [41b3510]
- Updated dependencies [d76bb8c]
- Updated dependencies [d16709a]
- Updated dependencies [42919f2]
- Updated dependencies [d99bd96]
- Updated dependencies [c9e4067]
- Updated dependencies [358782c]
- Updated dependencies [b92d662]
- Updated dependencies [6e6372c]
- Updated dependencies [818d485]
- Updated dependencies [1df686a]
- Updated dependencies [3f21a29]
- Updated dependencies [d64c251]
- Updated dependencies [7b06cb6]
- Updated dependencies [fdc3896]
- Updated dependencies [2bc2304]
- Updated dependencies [8b3bc8c]
- Updated dependencies [bc19982]
- Updated dependencies [a7fbe49]
  - @nestrix-js/ui@0.1.0

## 0.1.0-alpha.3

### Minor Changes

- 3efd802: New package `@nestrix-js/mcp`: a stdio MCP server that lets an AI assistant read Nestrix data (traces, errors, route and class statistics, the app map) from an embedded dashboard or the standalone server, with `get_trace` and `explain_slowness` written for models (repeated statements, self times, slow spans) and one write tool, `start_profile`, that starts a CPU capture on an embedded dashboard. It shares one version with `@nestrix-js/nestjs` and `@nestrix-js/ui`.

### Patch Changes

- 33f0311: The Classes page no longer says "Method spans are off" for a service that exports method spans but has been idle longer than the selected window. `GET api/v1/classes` gains `methodsState` (`on`, `off` or `no-data-in-range`); `methodsEnabled` stays and is true unless the state is `off`. The standalone server reports `off` only when the service has never sent a method span within the data kept, and the page shows "No method spans from this service in the selected range" otherwise. The setup hint now also names `NestFactory.createApplicationContext` and `NestFactory.createMicroservice`.
- bc98802: Dependencies page and request timeline. `GET api/v1/dependencies` lists each outbound target (database, cache, HTTP host, queue) with calls, errors, p50 and p95 and a per-bucket calls and p95 series; the new Dependencies view shows them by total time with sparklines and opens the slowest call's trace. `GET api/v1/traces/timeline` counts sampled requests per bucket as ok, 4xx and 5xx or error; a stacked chart above the request list sets a time range on the list by dragging or clicking a bar, through the new `fromUnixMs` and `toUnixMs` parameters of `GET api/v1/traces`. Both are built from the stored, sampled traces.
- bbd7b9b: Errors page: a "Grouped" view (the default) groups the errors of the last 15 or 60 minutes by error type, normalised message (numbers, UUIDs, hex ids, quoted strings and emails replaced) and route, with count, first and last seen, a trend sparkline and the recent occurrences linking to traces; "All" is the previous list. New `GET api/v1/errors/groups` (embedded and standalone). Built from the stored, sampled traces.
- 493bc9e: The request list's "Jobs" filter now means "traces that include job processing": `TraceSummary.hasJob` is true when any span of the trace is a consumer span or has `nestrix.entry = "job"`, and `type=job` matches it whatever the root (a request that enqueued a job appears under both HTTP and Jobs). Such rows get a "job" badge.
- 0ae7e16: Logs next to the trace: the standalone server keeps identical log lines sent in the same millisecond (a retried export is still stored once) and takes its per-trace locks in lock-key order. In the embedded dashboard, trace entries made only by log lines no longer push real traces out of the store (they are capped at 10% of `store.maxTraces`), limits are enforced from the background drain instead of inside the logger call, and `ui.logs: false` stops keeping log lines.
- c6c97d6: MCP: never echo the access value in errors; `get_trace` stays bounded on deep or cyclic traces (200 KB cap); telemetry text is kept on one line and results say it is data, not instructions; a refused profiler start explains the reverse-proxy `Host` requirement.
- c9e4067: New Queries page and `GET api/v1/queries`: database and cache statements (`db.query.text`) aggregated across the stored, sampled traces of a 15 or 60 minute window, with count, total, average, p95, max, errors, traces, the number of traces where a statement ran 3 or more times (N+1 candidates) and up to 3 example traces. Sortable, with an N+1 filter. The numbers come from sampled traces, not from every query.
- 818d485: Routes view: selecting a route now shows its latency histogram (counted before sampling, with p50, p95 and p99 marked); a click on a bar opens the request list for that latency range. A new Compare tab compares the last window with the previous one, or two releases seen in the stored traces, in a sortable table that highlights regressions. New query API routes `GET api/v1/routes/histogram` and `GET api/v1/routes/compare`, and a `maxDurationMs` filter on `GET api/v1/traces`, in the embedded dashboard and the standalone server.
- 1df686a: Dashboard: a Runtime view for the embedded dashboard. While the dashboard is on, a small in-process sampler (every 10 s, unref'd, stopped at shutdown, nothing per request, no MeterProvider needed) keeps 60 minutes of event loop delay (p50, p99, max), heap, RSS, external memory, CPU user and system percent and active handles, served by `GET api/v1/runtime`. The UI shows current-value tiles and four charts. `meta.runtime.available` is false in the standalone server, which hides the tab.
- 3f21a29: The standalone server gains read-only, revocable API tokens for tools such as the MCP server: `Authorization: Bearer nxt_…` reads the query API's read routes (meta, traces, trace, errors, routes, classes, map) and nothing else. The dashboard has a Settings page, shown only by the standalone server, to create a token (shown once, with a copy button), list tokens and revoke them.
- 2bc2304: Dashboard: the trace view opens with "Where the time went" (own time by database, cache, outbound HTTP, messaging, your code and other, as a stacked bar with percentages, plus the top five classes or spans) and a "Critical path" toggle that highlights the spans that determine the trace's end time. Request rows show a duration bar relative to the slowest listed row. The request toolbar can save the current filters under a name (kept in this browser), apply or delete them, and copy a link to the filtered view.
- bc19982: Logs next to the trace. With the dashboard on, `NestrixLogger` lines written under a recording span are kept with their trace (after the logger's `redact`, cut to 8 KiB, at most 200 per trace, counted in the store's byte budget and evicted with the trace) and served by `GET api/v1/trace/logs?id=`. The trace view lists them in a Logs panel with level colouring, marks the waterfall rows of the spans that logged, and selects a line's span on click. The standalone server accepts OTLP logs on `/v1/logs` with the same protections as `/v1/traces` and keeps records that carry a trace id. Not a log backend: there is no search across lines.
- Updated dependencies [33f0311]
- Updated dependencies [bc98802]
- Updated dependencies [bbd7b9b]
- Updated dependencies [493bc9e]
- Updated dependencies [0ae7e16]
- Updated dependencies [c6c97d6]
- Updated dependencies [3efd802]
- Updated dependencies [c9e4067]
- Updated dependencies [818d485]
- Updated dependencies [1df686a]
- Updated dependencies [3f21a29]
- Updated dependencies [2bc2304]
- Updated dependencies [bc19982]
  - @nestrix-js/ui@0.1.0-alpha.3

## 0.1.0-alpha.2

### Patch Changes

- d64c251: Standalone server: browser sign-in works again. The login page's `no-referrer` policy made browsers send `Origin: null` with the form, which the origin check refused, so every browser sign-in got 403. Pages now use `Referrer-Policy: same-origin`, and a missing or `null` Origin is accepted only with `Sec-Fetch-Site: same-origin`; cross-site and same-site requests stay refused. A Playwright test now submits the real login form.
- Updated dependencies [d64c251]
  - @nestrix-js/ui@0.1.0-alpha.2

## 0.1.0-alpha.1

### Patch Changes

- e2f0a14: Nestrix's own resource now carries a random `service.instance.id` per process, so replicas of one service can be told apart in the standalone server. Set the attribute yourself with `resourceAttributes` or `OTEL_RESOURCE_ATTRIBUTES` to override it.
- Updated dependencies [e2f0a14]
  - @nestrix-js/ui@0.1.0-alpha.1

## 0.1.0-alpha.0

### Minor Changes

- b626440: 1.0 API review (D-69). Renames and removals, before anything is published:
  
  - `ignore.routes` is now `ignore.paths` (it matches literal request paths, not route templates).
  - `methods.enabled` is gone: `methods: false` turns method spans off.
  - The types `NestrixMethodOptions` and `NestrixIntegrationOptions` are now `NestrixMethodsOptions` and `NestrixIntegrationsOptions`.
  - `SpanOptions` is no longer re-exported; import it from `@opentelemetry/api`.
  - `logs.export` follows the metrics rule: it starts only when Nestrix owns the trace provider and trace export is on. A host-owned SDK gets no Nestrix `LoggerProvider` (one log line says so), and `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` alone no longer turns it on.
  - Fixed: exported metrics carried no `service.version`.
  - `user` and `authorize` accept a callback with a typed request parameter; `RedactHook` may return `void`.
  - Internal to the bundled UI: `SpanRecord.service`, a required `MetaResponse.mode`, and `statistics.windowsMinutes` renamed `windowMinutesOptions`.
- decbfa6: App map API. The dashboard serves `GET api/v1/map?windowMinutes=15|60`: the app and what it calls (databases, caches, HTTP hosts, queues), with calls, errors, p50 and p95 per target, built from the sampled traces in the in-memory store. At most 200 nodes; targets past that fold into one `other` node.
- 5d9ef74: Document BullMQ background jobs: setup with `bullmq-otel` and the trace shape (the job's processing is a child of the enqueue span).
- 6c7585e: Class statistics. While the dashboard is on, calls reported by level 2 method wrappers are counted before sampling per class and method (calls, errors, total and largest duration, bounded at 500 classes by 50 methods), and `GET /_nestrix/api/v1/classes?windowMinutes=15|60` returns the window sums plus an own-time estimate per method taken from the sampled spans in the store.
- 5fc299f: Dashboard: a Classes view (per-class calls, errors, average, total and estimated own time, expandable to methods, sortable, 15 or 60 minute window, with the `main.ts` line shown when method spans are off) and a Map view (the app in the centre and what it calls, edges labelled with calls, p95 and error rate and coloured by error rate, with the same edges in a table below).
- 23fcc98: On-demand CPU profiler in the embedded dashboard (D-70). A new Profiler tab starts a capture of 1 to 120 seconds (default 30) with `v8.startCpuProfile`, one at a time per process, and shows a flame graph, the top functions by self time and a `.cpuprofile` download; the last three captures are kept in memory. Nothing is loaded or running between captures. Starting a capture briefly pauses the app (about 10 ms per MB of compiled code); the dashboard shows the last measured pause before you start.
  
  New option `ui.profiler` (default `true`): the profiler is offered only where the dashboard is authenticated (`enabled: true` with `auth`, or `'auto'` with the startup token or `auth`); `false` removes it and its routes. Starting a capture is the dashboard's first state-changing request: besides dashboard access it requires `Sec-Fetch-Site: same-origin`, an `Origin` equal to the server's own origin, a JSON body and a `Content-Length` of at most 1 KB. Behind a reverse proxy, pass the original `Host` header. `meta` gains `profiler: { available, running }`.
- 9434a2d: Database and cache spans (level 3), with no setup and no Node flags. `pg` queries are traced whenever `pg` is installed (`integrations.pg: false` turns it off): client and pool, promise, callback, `pg-cursor` and `pg-query-stream`, including a nested `pg` copy an ORM such as MikroORM loaded at import time or in a provider factory (a copy first loaded during a request is not traced). A span covers the query only, not the wait for a pool connection, and lands in the trace of the request that issued it even when the pool is contended; a pool that cannot connect records an error span. `mysql2` (`integrations.mysql2: true`) and `ioredis` (`integrations.ioredis: true`) are opt-in, because once anything subscribes to their tracing channels mysql2 swallows an error from an event-emitter query with no `'error'` listener and ioredis swallows the rejection of a failing command nobody awaits, where either would otherwise crash the process. Redis commands that run outside any trace (connection handshakes, commands queued before the connection was ready) produce no span unless `integrations.ioredis.rootSpans` is `true`. Spans follow the current OpenTelemetry database conventions (`db.system.name`, `db.query.text`, `db.operation.name`, `db.namespace`, `server.address`, `server.port`). Statements are recorded with every literal replaced by `?`, comments removed and `IN (…)` lists collapsed, capped at 2,048 characters; a statement that cannot be parsed safely is replaced by a fixed placeholder text. For Redis only the command and its key are recorded. Bind parameters and values are never recorded.
- be61ad9: Embedded dashboard. With `@nestrix-js/ui` installed (an optional peer of `@nestrix-js/nestjs`, same version), `NestrixModule` serves a read-only dashboard at `/_nestrix` from inside the application, on Express, Fastify and platform-node: recent traces, one trace's spans, errors, and per-route statistics counted before sampling. Routes sit outside the global prefix and versioning and are registered with the adapter's own `get` in `onModuleInit`; every response is written to the raw response with the dashboard's own Content-Security-Policy and no CORS headers, whatever the host's CORS configuration. By default (`ui: 'auto'`) it is served only when `NODE_ENV` is `development` or unset, to loopback requests without forwarding headers that carry the startup token: open the link Nestrix logs once the application listens. `ui: { enabled: true, auth }` serves it in any environment behind a token or a custom `authorize(request)`. Dashboard requests are not traced, and a host route that shadows the dashboard is logged once. `ui.startupToken: false` opts out of the startup token (a same-host reverse proxy then exposes the dashboard when `NODE_ENV` is unset). A host that owns its OpenTelemetry SDK adds `nestrixSpanProcessor()` to its `spanProcessors` to feed the dashboard. The new `store` option (`maxTraces`, `maxBytes`) bounds the in-memory store, oldest trace evicted first. Route statistics are counted before sampling, and the error list holds spans with error status (5xx; a thrown 4xx is not an error).
- 86d470c: Headless tracing: `NestrixModule.forRoot()` and `forRootAsync()`, option resolution with `OTEL_*` and `NESTRIX_ENABLED` environment variables, and Nestrix's internal diagnostics.
- 2d69468: HTTP server spans on Express, Fastify and platform-node, named by route template, with handler attribution (`code.function.name`), exceptions thrown by handlers and pipes, client-abort marking (`nestrix.http.aborted`), header allowlists and query redaction. Process-level errors are observed through `uncaughtExceptionMonitor` only.
- 0f55f44: Log correlation. `NestrixLogger` (a Nest `ConsoleLogger`) adds `trace_id` and `span_id` of the active span to text and JSON log lines, and `getTraceIds()` returns them for pino, winston and `nestjs-pino`. With `logs: { export: true }` and the optional packages `@opentelemetry/sdk-logs` and `@opentelemetry/exporter-logs-otlp-http` installed, every record is also sent over OTLP/HTTP to `/v1/logs`.
- d76bb8c: Method spans: no span for a non-entry method called outside a trace; `@Global()` root modules, several apps per process, and `*Service`/`*Repository` classes with enhancer-like method names are handled.
- 41b3510: Method spans (level 2). `NestFactory.create(AppModule, { instrument: NestrixInstrument })` traces the methods of the app's own controllers, services, repositories and BullMQ processors as `ClassName.method` spans nested under the request; `composeInstrument(NestrixInstrument, other)` combines it with another tool's `instrument`. "The app's own" classes are those the app's modules list statically, reached from the root module through static `imports`; providers registered by dynamic modules (`forRoot`, `register`, `forFeature`) and modules that define such factories are not traced unless named in `methods.include`. `methods.exclude` wins over everything, `methods.enhancers` opts in guard, pipe, interceptor and filter spans, and `methods.enabled: false` turns method spans off. `@Cron`, `@Interval` and `@Timeout` methods start a new trace per run, linked to the span active when they run; a processor's `process` is a child of BullMQ's consumer span when there is one. Methods are wrapped without `Proxy` and without touching prototypes, so method-level guards, `@HttpCode` and `Reflector` metadata keep applying. A method that returns a native promise returns a new promise that settles the same way, so the promise a traced method returns must be handled by its caller. Not applied under `@nestjs/testing`.
- d76bb8c: Metrics: `metrics.export` option; the owned meter provider starts at bootstrap so a host provider registered in `onModuleInit` wins; `url.scheme` on the request histogram.
- d16709a: Microservice tracing: SERVER spans for `@MessagePattern` and CONSUMER spans for `@EventPattern` handlers, parented on the trace context carried in the packet metadata (TCP, Redis, NATS, RabbitMQ, Kafka, MQTT 5); CLIENT spans for `send` and PRODUCER spans for `emit` on `ClientsModule` clients, with the trace context injected through the client's dispatch hook. `instrumentClient(client)` instruments a client created outside dependency injection, and `nestrixPreRequestHook` gives handler spans in a hybrid app (`connectMicroservice(options, { deferInitialization: true }).registerPreRequestHook(nestrixPreRequestHook)`).
- 42919f2: Node.js 26.13 or later is now required (`engines: >=26.13.0`). Node 22 and 24 are no longer supported.
- d99bd96: Outbound HTTP client spans for `node:http`/`node:https` and for `fetch`/undici (the copy bundled in Node and the `undici` package), from diagnostics channels: a child span of the active span, `traceparent` sent unless the caller set one, Nestrix's own export requests and suppressed contexts not traced, `ignore.outgoing` honoured, and query values and headers recorded under the privacy defaults.
- b92d662: Releases and users. `service.version` is now set on the Nestrix-owned resource from the new `serviceVersion` option, falling back to `resourceAttributes`, `OTEL_RESOURCE_ATTRIBUTES`, `GIT_SHA` and `npm_package_version`, and the dashboard's `meta` reports it. The opt-in `user` option reads the user behind a request (for example `(req) => req.user?.id`) and records it as `user.id` on the server span; it gets the same request object your guards see on Express, Fastify and platform-node. The query API's trace list gains `type` (`http`, `job`, `scheduled`, `other`), `release` and `user` on each item, and filters by all three.
- 6e6372c: Metrics: `http.server.request.duration` for every request (sampled or not) and runtime metrics (event-loop delay, V8 heap, RSS, CPU time), recorded through `@opentelemetry/api` so a host `MeterProvider` receives them. When Nestrix owns the tracer provider and exports traces, it also exports metrics over OTLP/HTTP to `/v1/metrics`, given the optional peers `@opentelemetry/sdk-metrics` and `@opentelemetry/exporter-metrics-otlp-http`. New option `metrics?: false | { runtime?: boolean }`.
- 7b06cb6: Query API: the lists and statistics accept an optional `service` parameter (traces, errors, routes, classes, map), and `meta` reports `mode` (`embedded` here) for the standalone server's multi-service API. The embedded dashboard serves one application, so a `service` other than its own name answers empty results.
- fdc3896: Dashboard: an SLOs page for the standalone server (objective, attainment, error-budget bar, 1 h and 6 h burn rates, create, edit and delete). It is hidden in an embedded dashboard.
- 8b3bc8c: Dashboard: slow (over 100 ms) database spans are highlighted in the trace waterfall, a Queries panel lists statements repeated three or more times with count and total time (picking one highlights its spans), a span's links open the linked trace when it is still in the store, and the request list gains a type filter (All, HTTP, Jobs, Scheduled), release and user filters, and release and user columns that show when a listed trace has them.
- a7fbe49: Dashboard for the standalone server: a service selector (shown when more than one service has data; the choice is in the URL and sent as `service` to the request, error, route, class and map queries), a map that lays several services out with their calls to each other drawn apart from their calls to external targets, a "standalone server" badge with a note that statistics come from stored spans, a sign-out button, and a redirect to the login page on a 401.

### Patch Changes

- 7b32873: README links to the compatibility matrix and upgrade guide; the optional `@nestjs/microservices` peer range is now `^12.0.4`, the first version with the hooks microservice tracing needs.
- 358782c: README: method spans (level 2), database and cache spans (level 3), BullMQ jobs, microservices, releases and users, and the classes and map views.
- Updated dependencies [b626440]
- Updated dependencies [decbfa6]
- Updated dependencies [5d9ef74]
- Updated dependencies [6c7585e]
- Updated dependencies [5fc299f]
- Updated dependencies [7b32873]
- Updated dependencies [23fcc98]
- Updated dependencies [9434a2d]
- Updated dependencies [be61ad9]
- Updated dependencies [86d470c]
- Updated dependencies [2d69468]
- Updated dependencies [0f55f44]
- Updated dependencies [d76bb8c]
- Updated dependencies [41b3510]
- Updated dependencies [d76bb8c]
- Updated dependencies [d16709a]
- Updated dependencies [42919f2]
- Updated dependencies [d99bd96]
- Updated dependencies [358782c]
- Updated dependencies [b92d662]
- Updated dependencies [6e6372c]
- Updated dependencies [7b06cb6]
- Updated dependencies [fdc3896]
- Updated dependencies [8b3bc8c]
- Updated dependencies [a7fbe49]
  - @nestrix-js/ui@0.1.0-alpha.0
