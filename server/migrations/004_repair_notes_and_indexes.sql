-- Migration 003 ran with a predicate that skipped every newly added NULL value.
UPDATE notes SET content = body WHERE content IS NULL;

CREATE INDEX leads_created_at_idx ON leads(created_at);
CREATE INDEX notes_lead_id_idx ON notes(lead_id);
CREATE UNIQUE INDEX leads_submission_id_unique_idx
  ON leads(submission_id) WHERE submission_id IS NOT NULL;
