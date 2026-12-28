-- What a histogram's minutes added to each bucket, by the hour (D-151): its charts read each minute of
-- the range before, unlike those of the other metrics (0031). A series that changed its bounds within
-- an hour has a row for each.
--
-- Null for the other kinds. The hours added up before get them after the start, the newest first
-- (src/storage/hours.ts); until then the charts read their minutes, as before.
--
-- Locks: ACCESS EXCLUSIVE on `metric_hours`, without rewriting it. Ingest does not use that table.
ALTER TABLE metric_hours
  ADD COLUMN bounds double precision[],
  ADD COLUMN buckets double precision[];

INSERT INTO hour_queue (source, hour)
  SELECT DISTINCT 'metric_minutes', hour FROM metric_hours WHERE kind = 'histogram';
