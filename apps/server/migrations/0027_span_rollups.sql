-- Rollups of the stored spans for the Overview, Map, Dependencies and Classes pages (D-136), which
-- read every span of the window before this. Filled in the background from the stored spans
-- (src/storage/span-rollups.ts), not by the writer: what they count (a span's own time, the call
-- that turns out to be to another service, the root of a trace) changes when a trace's later spans
-- arrive. One row per minute of the span's start (or of the trace's root, `trace_minutes`).
-- Partitioned by UTC day and dropped with the spans.
--
-- Locks: new tables only, and two triggers on `traces` (SHARE ROW EXCLUSIVE: ingest waits for this
-- file's transaction, which reads no table). Stored spans are rolled up after the start, in the
-- background, newest first; nothing here reads them.

-- Own time (duration minus the children's) of every span, by what it was spent on, and per
-- service and environment of the span.
CREATE TABLE kind_minutes (
  minute timestamptz NOT NULL,
  service_name text NOT NULL,
  environment text,
  db_ms double precision NOT NULL,
  http_ms double precision NOT NULL,
  redis_ms double precision NOT NULL,
  messaging_ms double precision NOT NULL,
  app_ms double precision NOT NULL,
  other_ms double precision NOT NULL
) PARTITION BY RANGE (minute);
CREATE UNIQUE INDEX kind_minutes_key
  ON kind_minutes (minute, service_name, environment) NULLS NOT DISTINCT;

-- Own time of the method spans. Calls, errors and total time are in `class_minutes`.
CREATE TABLE class_own_minutes (
  minute timestamptz NOT NULL,
  service_name text NOT NULL,
  environment text,
  class_name text NOT NULL,
  method_name text NOT NULL,
  calls integer NOT NULL,
  own_ms double precision NOT NULL
) PARTITION BY RANGE (minute);
CREATE UNIQUE INDEX class_own_minutes_key
  ON class_own_minutes (minute, service_name, environment, class_name, method_name) NULLS NOT DISTINCT;

-- Client and producer spans: to another service that is traced too (`to_service`, one row per
-- server or consumer child there), or else to the target their attributes name (`target`, the keys
-- of src/query/targets.ts). `key` is a hash of what names the row, so a long name cannot be too
-- long for the index. At most 200 targets per minute, service and environment; the others are
-- counted in one row whose target is `{}`.
CREATE TABLE call_minutes (
  minute timestamptz NOT NULL,
  key bigint NOT NULL,
  service_name text NOT NULL,
  environment text,
  to_service text,
  to_environment text,
  target jsonb,
  calls integer NOT NULL,
  errors integer NOT NULL,
  total_ms double precision NOT NULL,
  max_ms double precision NOT NULL,
  -- The trace of the slowest call.
  example text,
  hist integer[] NOT NULL
) PARTITION BY RANGE (minute);
CREATE UNIQUE INDEX call_minutes_key ON call_minutes (minute, key);

-- Traces, by the minute and the names of their root. `method` and `route` are set for an HTTP
-- request, whose row also has the own time of all its spans, whichever service they are from.
CREATE TABLE trace_minutes (
  minute timestamptz NOT NULL,
  key bigint NOT NULL,
  service_name text NOT NULL,
  environment text,
  method text,
  route text,
  release text,
  traces integer NOT NULL,
  -- Outcomes; the rest of `traces` ended well.
  server_errors integer NOT NULL,
  client_errors integer NOT NULL,
  redirects integer NOT NULL,
  db_ms double precision NOT NULL,
  http_ms double precision NOT NULL,
  redis_ms double precision NOT NULL,
  messaging_ms double precision NOT NULL,
  app_ms double precision NOT NULL,
  other_ms double precision NOT NULL
) PARTITION BY RANGE (minute);
CREATE UNIQUE INDEX trace_minutes_key ON trace_minutes (minute, key);

-- The days `spans` already has (later ones: src/storage/partitions.ts).
DO $$
DECLARE
  day text;
  rollup text;
BEGIN
  FOR day IN
    SELECT right(c.relname, 8) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'spans'::regclass
  LOOP
    FOREACH rollup IN ARRAY ARRAY['kind_minutes', 'class_own_minutes', 'call_minutes', 'trace_minutes']
    LOOP
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        rollup || '_p' || day, rollup, to_date(day, 'YYYYMMDD') || ' 00:00:00+00',
        to_date(day, 'YYYYMMDD') + 1 || ' 00:00:00+00');
    END LOOP;
  END LOOP;
END $$;

-- The traces that got spans, with the newest `spans.ingest_seq` when they did. A trigger, so that
-- a replica of the previous release still running during an upgrade is counted too. Every writer
-- holds TRACES_LOCK (D-114), so the sequence's value here is the writer's own newest.
CREATE TABLE rollup_queue (
  seq bigint NOT NULL,
  trace_id text NOT NULL,
  PRIMARY KEY (seq, trace_id)
) WITH (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 20000);

CREATE FUNCTION nestrix_queue_rollup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO rollup_queue (seq, trace_id)
    SELECT s.last_value, t.trace_id FROM touched t CROSS JOIN spans_ingest_seq s
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER traces_rollup_insert AFTER INSERT ON traces
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_rollup();
CREATE TRIGGER traces_rollup_update AFTER UPDATE ON traces
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_rollup();

-- What the rollups hold: the spans with an `ingest_seq` up to `seq` (or none) of the traces whose
-- `traces.seq` is at least `from_trace`. The background fill lowers `from_trace` to 0;
-- `covered_from` is when the trace it stopped at started. The first run adds the row.
CREATE TABLE rollup_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  seq bigint NOT NULL,
  from_trace bigint NOT NULL,
  covered_from timestamptz
);
