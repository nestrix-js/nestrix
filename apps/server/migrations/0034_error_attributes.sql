-- The indexed attributes of an error's trace, beside the error like its root's route and release
-- (D-152): the filter by an attribute looked up the trace of every error.
--
-- Null in the rows that the previous release writes, beside this one or after a downgrade: their
-- traces are looked up as before. The other rows are copied again after the start, the newest first
-- (src/storage/span-rollups.ts); until then the errors are read from the spans.
--
-- Locks: ACCESS EXCLUSIVE on `error_occurrences`. Ingest does not use that table.
ALTER TABLE error_occurrences ADD COLUMN root_attributes jsonb;
TRUNCATE error_occurrences;
UPDATE error_occurrence_state SET complete_from = 'infinity';
