-- The requests that no route took are stored without a route, which `traces_route_seq_idx` leaves
-- out: the page of `(unmatched)` looks for them here (`routeSql` in src/query/trace-filters.ts).
--
-- Locks: SHARE on `traces` and each partition while the index builds, which reads those tables once
-- (seconds per gigabyte): reads go on, ingest waits. As for 0013, a large install can build it
-- before the upgrade, per partition and CONCURRENTLY (apps/server/README.md, upgrade notes).
CREATE INDEX IF NOT EXISTS traces_unmatched_seq_idx ON traces (seq DESC)
  WHERE http_route IS NULL AND trace_type = 'http';
