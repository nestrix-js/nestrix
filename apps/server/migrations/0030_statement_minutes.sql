-- The database and cache calls per statement and minute (D-144), for the Queries page: it read the
-- newest 200,000 client spans of its window with their statements, on every load. Filled in the
-- background from the stored spans, trace by trace, like the rollups of 0027
-- (src/storage/span-rollups.ts), partitioned by UTC day and dropped with the spans.
--
-- Locks: new tables only, and the function of the triggers of 0027 is replaced. Traces stored
-- before are added after the start, newest first; until then the page reads the spans.

-- What a trace called is counted in the minute of its first call of that statement, whole, so
-- traces can be summed over minutes. At most 500 statements per minute, service and environment;
-- the others are counted in one row, with `key` 0.
CREATE TABLE statement_minutes (
  minute timestamptz NOT NULL,
  service_name text NOT NULL,
  environment text,
  -- A hash of the statement and its system; both are in `statement_texts`.
  key bigint NOT NULL,
  calls integer NOT NULL,
  errors integer NOT NULL,
  total_ms double precision NOT NULL,
  max_ms double precision NOT NULL,
  -- The trace of the slowest call.
  example text NOT NULL,
  traces integer NOT NULL,
  -- Traces that ran it 3 times in a row or more, the most times, and the trace that did.
  repeated integer NOT NULL,
  repeated_times integer NOT NULL,
  repeated_in text,
  hist integer[] NOT NULL
) PARTITION BY RANGE (minute);
CREATE UNIQUE INDEX statement_minutes_key
  ON statement_minutes (minute, service_name, environment, key) NULLS NOT DISTINCT;

CREATE TABLE statement_texts (
  -- The start of the UTC day.
  day timestamptz NOT NULL,
  key bigint NOT NULL,
  system text NOT NULL,
  statement text NOT NULL,
  PRIMARY KEY (day, key)
) PARTITION BY RANGE (day);

-- The days `spans` already has (later ones: src/storage/partitions.ts).
DO $$
DECLARE
  day text;
  parent text;
BEGIN
  FOR day IN
    SELECT right(c.relname, 8) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'spans'::regclass
  LOOP
    FOREACH parent IN ARRAY ARRAY['statement_minutes', 'statement_texts']
    LOOP
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        parent || '_p' || day, parent, to_date(day, 'YYYYMMDD') || ' 00:00:00+00',
        to_date(day, 'YYYYMMDD') + 1 || ' 00:00:00+00');
    END LOOP;
  END LOOP;
END $$;

-- As `rollup_queue` and `rollup_state` (0027). A queue of its own: a replica of the previous
-- release still running during an upgrade empties `rollup_queue` and knows nothing of these tables.
CREATE TABLE statement_queue (
  seq bigint NOT NULL,
  trace_id text NOT NULL,
  PRIMARY KEY (seq, trace_id)
) WITH (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 20000);

CREATE TABLE statement_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  seq bigint NOT NULL,
  from_trace bigint NOT NULL,
  covered_from timestamptz
);

CREATE OR REPLACE FUNCTION nestrix_queue_rollup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO rollup_queue (seq, trace_id)
    SELECT s.last_value, t.trace_id FROM touched t CROSS JOIN spans_ingest_seq s
    ON CONFLICT DO NOTHING;
  INSERT INTO statement_queue (seq, trace_id)
    SELECT s.last_value, t.trace_id FROM touched t CROSS JOIN spans_ingest_seq s
    ON CONFLICT DO NOTHING;
  INSERT INTO error_occurrence_queue (seq, trace_id)
    SELECT s.last_value, t.trace_id FROM touched t CROSS JOIN spans_ingest_seq s
     WHERE t.error_count > 0
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
