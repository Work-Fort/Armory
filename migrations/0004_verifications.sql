-- SPDX-License-Identifier: Apache-2.0

-- One row per attempt that the coordinating service handed in. A rerun is a new
-- attempt with a row of its own. A row counts only for its own revision.
CREATE TABLE verification_records (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions (id),
  submission_revision_id TEXT NOT NULL REFERENCES submission_revisions (id),
  revision INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  report_type TEXT NOT NULL,
  report_digest TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed', 'inconclusive')),
  shell_channel TEXT NOT NULL CHECK (shell_channel IN ('stable', 'candidate')),
  shell_version TEXT NOT NULL,
  shell_digest TEXT NOT NULL,
  suite_version TEXT NOT NULL,
  suite_digest TEXT NOT NULL,
  verifier_image_digest TEXT,
  index_digest TEXT,
  platform_manifest_digest TEXT NOT NULL,
  platform TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  journeys_digest TEXT,
  fixtures_digest TEXT,
  -- The report's exact text, at most 1 MiB. It names evidence by storage key and
  -- never has the content.
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, attempt_id)
);

CREATE INDEX idx_verification_records_submission
  ON verification_records (submission_id, revision, created_at DESC);
CREATE INDEX idx_verification_records_revision
  ON verification_records (submission_revision_id, shell_channel, created_at DESC);

CREATE TRIGGER verification_records_no_update BEFORE UPDATE ON verification_records
BEGIN
  SELECT RAISE(ABORT, 'verification_records is append-only');
END;

CREATE TRIGGER verification_records_no_delete BEFORE DELETE ON verification_records
BEGIN
  SELECT RAISE(ABORT, 'verification_records is append-only');
END;
