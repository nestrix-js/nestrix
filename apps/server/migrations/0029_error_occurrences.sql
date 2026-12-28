-- The error occurrences on their own (D-138): what the Overview, the error groups and the error
-- insights show of each, copied from `spans` and `traces` in the background
-- (src/storage/span-rollups.ts). Read from `spans`, 10,000 of them are 157,000 pages of a table of
-- 11 GB: the span, its events, its children (the legacy rule) and its trace, each somewhere else.
-- Here they lie together, whatever else is stored. Partitioned by UTC day and dropped with the spans.
--
-- Locks: new tables only, and the function of the triggers of 0027 is replaced. Occurrences stored
-- before are copied after the start, in the background, newest first; until then they are read
-- from `spans`.
CREATE TABLE error_occurrences (
  start_time timestamptz NOT NULL,
  trace_id text NOT NULL,
  span_id text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  status_message text,
  -- The span's events without the stack traces.
  events jsonb NOT NULL,
  start_ns bigint NOT NULL,
  end_ns bigint NOT NULL,
  http_route text,
  http_method text,
  http_status integer,
  service_name text NOT NULL,
  environment text,
  -- Of the trace's root.
  root_route text,
  root_method text,
  root_status integer,
  root_release text,
  PRIMARY KEY (start_time, trace_id, span_id)
) PARTITION BY RANGE (start_time);
CREATE INDEX error_occurrences_trace_idx ON error_occurrences (trace_id);

-- The days `spans` already has (later ones: src/storage/partitions.ts).
DO $$
DECLARE
  day text;
BEGIN
  FOR day IN
    SELECT right(c.relname, 8) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'spans'::regclass
  LOOP
    EXECUTE format('CREATE TABLE %I PARTITION OF error_occurrences FOR VALUES FROM (%L) TO (%L)',
      'error_occurrences_p' || day, to_date(day, 'YYYYMMDD') || ' 00:00:00+00',
      to_date(day, 'YYYYMMDD') + 1 || ' 00:00:00+00');
  END LOOP;
END $$;

-- The traces with an error that got spans. A queue of its own: a replica of the previous release
-- still running during an upgrade empties `rollup_queue` and knows nothing of this table.
CREATE TABLE error_occurrence_queue (
  seq bigint NOT NULL,
  trace_id text NOT NULL,
  PRIMARY KEY (seq, trace_id)
) WITH (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 5000);

CREATE OR REPLACE FUNCTION nestrix_queue_rollup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO rollup_queue (seq, trace_id)
    SELECT s.last_value, t.trace_id FROM touched t CROSS JOIN spans_ingest_seq s
    ON CONFLICT DO NOTHING;
  INSERT INTO error_occurrence_queue (seq, trace_id)
    SELECT s.last_value, t.trace_id FROM touched t CROSS JOIN spans_ingest_seq s
     WHERE t.error_count > 0
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

-- `error_occurrences` holds every occurrence that started at or after `complete_from`, but for the
-- traces in the queue. The background copy lowers it to the epoch.
CREATE TABLE error_occurrence_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  complete_from timestamptz NOT NULL
);
INSERT INTO error_occurrence_state (id, complete_from) VALUES (1, 'infinity');
