-- What the request list and its timeline filter by, one narrow row per trace (D-150). A filter read
-- `traces`, whose rows are mostly their list of span names: a gigabyte for a million traces.
--
-- What traces have in common is kept once a day, under a hash of it: the names of the root and how it
-- ended (`trace_kinds`), the user and the indexed attributes (`trace_tags`), the names a search looks
-- in (`trace_texts`). Partitioned by UTC day and dropped with `traces`.
--
-- Written by triggers on `traces`, so that a replica of the previous release is counted too. Traces
-- stored before are added after the start, newest first (src/storage/span-rollups.ts); until then
-- they are looked for in `traces`.
--
-- Locks: new tables, and two triggers on `traces` (SHARE ROW EXCLUSIVE: ingest waits for this file's
-- transaction, which reads no more than the newest `seq`).

CREATE TABLE trace_kinds (
  -- The start of the UTC day of `traces.partition_time`, here and below.
  day timestamptz NOT NULL,
  id bigint NOT NULL,
  service_name text NOT NULL,
  environment text,
  http_method text,
  http_route text,
  http_status integer,
  is_error boolean NOT NULL,
  trace_type text NOT NULL,
  release text,
  has_job boolean NOT NULL,
  has_errors boolean NOT NULL,
  PRIMARY KEY (day, id)
) PARTITION BY RANGE (day);

CREATE TABLE trace_tags (
  day timestamptz NOT NULL,
  id bigint NOT NULL,
  user_id text,
  indexed_attributes jsonb,
  PRIMARY KEY (day, id)
) PARTITION BY RANGE (day);
-- For an app where they are different in every trace. A hash: a b-tree refuses a long value, and so
-- would ingest.
CREATE INDEX trace_tags_user_idx ON trace_tags USING hash (user_id);
CREATE INDEX trace_tags_attributes_idx ON trace_tags USING gin (indexed_attributes jsonb_path_ops);

CREATE TABLE trace_texts (
  day timestamptz NOT NULL,
  id bigint NOT NULL,
  -- The route and the names of the spans, in lower case, with U+001F between them.
  names text NOT NULL,
  PRIMARY KEY (day, id)
) PARTITION BY RANGE (day);

-- Traces per minute of their start and kind, for the timeline.
CREATE TABLE trace_kind_minutes (
  day timestamptz NOT NULL,
  minute timestamptz NOT NULL,
  kind bigint NOT NULL,
  traces integer NOT NULL,
  PRIMARY KEY (day, minute, kind)
) PARTITION BY RANGE (day);

CREATE TABLE trace_facts (
  seq bigint NOT NULL,
  partition_time timestamptz NOT NULL,
  start_ns bigint NOT NULL,
  duration_ns bigint NOT NULL,
  -- `trace_kinds.id`, `trace_tags.id` and `trace_texts.id`.
  kind bigint NOT NULL,
  tags bigint NOT NULL,
  names bigint NOT NULL,
  PRIMARY KEY (seq, partition_time)
) PARTITION BY RANGE (partition_time);
CREATE INDEX trace_facts_kind_idx ON trace_facts (kind, seq);
CREATE INDEX trace_facts_tags_idx ON trace_facts (tags, seq);
CREATE INDEX trace_facts_names_idx ON trace_facts (names, seq);
-- Rows are stored about in the order of both: a few pages say which part of the table has a range.
CREATE INDEX trace_facts_range_idx ON trace_facts USING brin (start_ns, seq)
  WITH (pages_per_range = 32, autosummarize = on);

-- The days `traces` already has (later ones: src/storage/partitions.ts).
DO $$
DECLARE
  day text;
  parent text;
BEGIN
  FOR day IN
    SELECT right(c.relname, 8) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'traces'::regclass
  LOOP
    FOREACH parent IN ARRAY ARRAY['trace_kinds', 'trace_tags', 'trace_texts', 'trace_kind_minutes', 'trace_facts']
    LOOP
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        parent || '_p' || day, parent, to_date(day, 'YYYYMMDD') || ' 00:00:00+00',
        to_date(day, 'YYYYMMDD') + 1 || ' 00:00:00+00');
    END LOOP;
  END LOOP;
END $$;

-- The traces from this `seq` on have their facts.
CREATE TABLE trace_facts_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  from_trace bigint NOT NULL
);

-- Adds the facts of these rows of `traces`, or replaces them.
CREATE FUNCTION nestrix_add_trace_facts(rows traces[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  WITH t AS MATERIALIZED (
    SELECT r.seq, r.partition_time, r.start_ns, r.duration_ns, date_trunc('day', r.partition_time, 'UTC') AS day,
           r.service_name, r.environment, r.http_method, r.http_route, r.http_status, r.is_error, r.trace_type,
           r.release, r.has_job, e.has_errors, r.user_id, r.indexed_attributes, r.span_names,
           hash_record_extended(ROW(r.service_name, r.environment, r.http_method, r.http_route, r.http_status,
             r.is_error, r.trace_type, r.release, r.has_job, e.has_errors), 0) AS kind,
           hash_record_extended(ROW(r.user_id, r.indexed_attributes), 0) AS tags,
           -- The same for the names in any order: spans arrive in any.
           hash_record_extended(ROW(r.http_route,
             (SELECT bit_xor(hashtextextended(n, 0)) FROM unnest(r.span_names) n)), 0) AS names
      FROM unnest(rows) r
     CROSS JOIN LATERAL (SELECT coalesce(r.has_errors, r.error_count > 0) OR r.is_error AS has_errors) e
  ), new_kinds AS (
    INSERT INTO trace_kinds
    SELECT DISTINCT ON (day, kind) day, kind, service_name, environment, http_method, http_route, http_status,
           is_error, trace_type, release, has_job, has_errors
      FROM t ORDER BY day, kind
    ON CONFLICT DO NOTHING
  ), new_tags AS (
    INSERT INTO trace_tags
    SELECT DISTINCT ON (day, tags) day, tags, user_id, indexed_attributes FROM t ORDER BY day, tags
    ON CONFLICT DO NOTHING
  ), new_texts AS (
    INSERT INTO trace_texts
    SELECT day, names, lower(concat_ws(E'\x1f', http_route, array_to_string(span_names, E'\x1f')) COLLATE "pg_c_utf8")
      FROM (SELECT DISTINCT ON (day, names) day, names, http_route, span_names FROM t ORDER BY day, names) n
    ON CONFLICT DO NOTHING
  ), changed AS (
    INSERT INTO trace_facts AS f (seq, partition_time, start_ns, duration_ns, kind, tags, names)
    SELECT seq, partition_time, start_ns, duration_ns, kind, tags, names FROM t ORDER BY seq
    ON CONFLICT (seq, partition_time) DO UPDATE
      SET start_ns = EXCLUDED.start_ns, duration_ns = EXCLUDED.duration_ns, kind = EXCLUDED.kind,
          tags = EXCLUDED.tags, names = EXCLUDED.names
      WHERE (f.start_ns, f.duration_ns, f.kind, f.tags, f.names)
         IS DISTINCT FROM (EXCLUDED.start_ns, EXCLUDED.duration_ns, EXCLUDED.kind, EXCLUDED.tags, EXCLUDED.names)
    RETURNING NEW.partition_time, NEW.start_ns, NEW.kind, OLD.start_ns AS old_ns, OLD.kind AS old_kind
  )
  INSERT INTO trace_kind_minutes AS m (day, minute, kind, traces)
  SELECT date_trunc('day', c.partition_time, 'UTC'), to_timestamp(x.ns / 60000000000 * 60), x.kind, sum(x.n)
    FROM changed c CROSS JOIN LATERAL (VALUES (c.start_ns, c.kind, 1), (c.old_ns, c.old_kind, -1)) x (ns, kind, n)
   WHERE x.ns IS NOT NULL
   GROUP BY 1, 2, 3 HAVING sum(x.n) <> 0 ORDER BY 1, 2, 3
  ON CONFLICT (day, minute, kind) DO UPDATE SET traces = m.traces + EXCLUDED.traces;
END $$;

CREATE FUNCTION nestrix_trace_facts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  skipped bigint;
BEGIN
  -- After a downgrade, the previous release makes days without these tables. Ingest goes on: its
  -- traces are added like those stored before, once this release is back.
  SELECT max(seq) INTO skipped FROM touched
  HAVING bool_or(to_regclass('trace_facts_p' || to_char(partition_time AT TIME ZONE 'UTC', 'YYYYMMDD')) IS NULL);
  IF skipped IS NOT NULL THEN
    UPDATE trace_facts_state SET from_trace = greatest(from_trace, skipped + 1);
  ELSE
    PERFORM nestrix_add_trace_facts(ARRAY(SELECT ROW(t.*)::traces FROM touched t));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER traces_facts_insert AFTER INSERT ON traces
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_trace_facts();
CREATE TRIGGER traces_facts_update AFTER UPDATE ON traces
  REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION nestrix_trace_facts();

-- After the triggers, whose lock keeps writers out: every trace is on one side of it.
INSERT INTO trace_facts_state SELECT 1, coalesce(max(seq) + 1, 0) FROM traces;
