-- Error occurrences by start time: the Overview, the error list and the error groups read a day of
-- them and more, newest first. Most error spans are not one: an error that passes through a guard,
-- a handler and the request is on each of their spans, and only one of them is the occurrence.
-- `spans_errors_idx` holds them all, so a read of 9,659 occurrences fetched 234,000 rows, and ran
-- into the statement timeout on a server with little memory. The predicate is written as in
-- `occurrenceSql` (src/query/error-sql.ts), so the planner can use it; rows stored before 0012
-- hold NULL and are in it.
--
-- Locks: as 0024. A SHARE lock on `spans` and on each partition while the index builds: reads go
-- on, span ingest waits (exports wait, or are answered 503 and retried). A large install can
-- pre-build it without blocking ingest (apps/server/README.md, upgrade notes).
CREATE INDEX IF NOT EXISTS spans_occurrences_idx ON spans (start_time DESC, trace_id DESC, span_id DESC)
  WHERE is_error AND is_occurrence IS NOT FALSE;
