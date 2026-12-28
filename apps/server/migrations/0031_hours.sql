-- The minutes of the methods and the metrics by the hour (D-147), for Classes and the Metrics page
-- over a day or more. Made from the minutes in the background (src/storage/hours.ts), partitioned by
-- UTC day and dropped with them.
--
-- `hour_queue` names the hours whose minutes changed since they were added up, so an hour that is
-- not in it can be read here, and any other from its minutes. A writer names an hour in the
-- transaction that changes its minutes, so a page never sees one without the other. At first that
-- is every hour there is.
--
-- Locks: new tables, and triggers on three tables (SHARE ROW EXCLUSIVE: ingest waits for this file's
-- transaction, which reads no table).

CREATE TABLE class_hours (
  hour timestamptz NOT NULL,
  service_name text NOT NULL,
  environment text,
  class_name text NOT NULL,
  method_name text NOT NULL,
  class_kind text NOT NULL,
  count bigint NOT NULL,
  errors bigint NOT NULL,
  total_ms double precision NOT NULL,
  max_ms double precision NOT NULL
) PARTITION BY RANGE (hour);
CREATE INDEX class_hours_hour_idx ON class_hours (hour);

CREATE TABLE class_own_hours (
  hour timestamptz NOT NULL,
  service_name text NOT NULL,
  environment text,
  class_name text NOT NULL,
  method_name text NOT NULL,
  calls bigint NOT NULL,
  own_ms double precision NOT NULL
) PARTITION BY RANGE (hour);
CREATE INDEX class_own_hours_hour_idx ON class_own_hours (hour);

-- One row per series and hour. Histograms have no sums here: their charts read the minutes.
CREATE TABLE metric_hours (
  hour timestamptz NOT NULL,
  service_name text NOT NULL,
  environment text,
  instance_id text NOT NULL,
  metric_name text NOT NULL,
  series_key text NOT NULL,
  kind text NOT NULL,
  unit text,
  attributes jsonb NOT NULL,
  -- Rows of `metric_minutes`, and the times of the first and the last.
  minutes bigint NOT NULL,
  first_ns bigint NOT NULL,
  last_ns bigint NOT NULL,
  -- A counter: what its minutes added, each since the one before, and the seconds between them.
  increase double precision,
  seconds double precision,
  -- A gauge.
  sum_value double precision,
  count_value bigint,
  min_value double precision,
  max_value double precision
) PARTITION BY RANGE (hour);
CREATE INDEX metric_hours_hour_idx ON metric_hours (hour);
CREATE INDEX metric_hours_metric_idx ON metric_hours (metric_name, hour);

-- `source`: the table of minutes. An hour can be in it more than once.
CREATE TABLE hour_queue (
  source text NOT NULL,
  hour timestamptz NOT NULL
);
CREATE INDEX hour_queue_idx ON hour_queue (source, hour);

-- The days `spans` already has (later ones: src/storage/partitions.ts), and their hours.
DO $$
DECLARE
  day text;
  parent text;
BEGIN
  FOR day IN
    SELECT right(c.relname, 8) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'spans'::regclass
  LOOP
    FOREACH parent IN ARRAY ARRAY['class_hours', 'class_own_hours', 'metric_hours']
    LOOP
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        parent || '_p' || day, parent, to_date(day, 'YYYYMMDD') || ' 00:00:00+00',
        to_date(day, 'YYYYMMDD') + 1 || ' 00:00:00+00');
    END LOOP;
    INSERT INTO hour_queue (source, hour)
      SELECT source, (to_date(day, 'YYYYMMDD') || ' 00:00:00+00')::timestamptz + n * interval '1 hour'
        FROM unnest(ARRAY['class_minutes', 'class_own_minutes', 'metric_minutes']) source,
             generate_series(0, 23) n;
  END LOOP;
END $$;

-- Queues the hours of the minutes a statement wrote. A trigger, so that a replica of the previous
-- release is counted too. Of a minute near the end of an hour the next hour as well: a counter's
-- first minute there is counted since this one, at most 10 minutes later (`MAX_GAP_SECONDS`).
--
-- An hour that is in the queue is not added again. Its row is locked until the writer commits,
-- because whoever deletes it must see what the writer wrote; one being deleted is skipped, so a
-- writer never waits.
CREATE FUNCTION nestrix_queue_hours() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO hour_queue (source, hour)
    SELECT TG_TABLE_NAME, h.hour
      FROM (SELECT DISTINCT date_trunc('hour', m.minute + n.ahead, 'UTC') AS hour
              FROM (SELECT DISTINCT minute FROM touched) m
             CROSS JOIN (VALUES (interval '0'), (interval '10 minutes')) n (ahead)) h
     WHERE NOT EXISTS (SELECT 1 FROM hour_queue q WHERE q.source = TG_TABLE_NAME AND q.hour = h.hour
                          FOR KEY SHARE SKIP LOCKED);
  RETURN NULL;
END $$;
CREATE TRIGGER class_minutes_hours_insert AFTER INSERT ON class_minutes
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_hours();
CREATE TRIGGER class_minutes_hours_update AFTER UPDATE ON class_minutes
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_hours();
CREATE TRIGGER class_own_minutes_hours_insert AFTER INSERT ON class_own_minutes
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_hours();
CREATE TRIGGER class_own_minutes_hours_update AFTER UPDATE ON class_own_minutes
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_hours();
CREATE TRIGGER metric_minutes_hours_insert AFTER INSERT ON metric_minutes
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_hours();
CREATE TRIGGER metric_minutes_hours_update AFTER UPDATE ON metric_minutes
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_queue_hours();
