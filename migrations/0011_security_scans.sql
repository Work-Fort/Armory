-- SPDX-License-Identifier: Apache-2.0

-- Results of security scans, for apps and for workflows. One row per attempt that the
-- coordinating service handed in, as in verification_records, but never mixed with those: a
-- scan says nothing about compatibility. A row counts only for its own revision.
CREATE TABLE security_scan_records (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('app', 'workflow')),
  -- Of submissions or of workflow_submissions, by kind.
  submission_id TEXT NOT NULL,
  submission_revision_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  entry_digest TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  report_type TEXT NOT NULL,
  report_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed', 'advisories', 'failed', 'inconclusive')),
  scanner_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  db_version TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  -- policy_version, scanner_version, db_version and scanned_at in one text whose bytes sort
  -- as they do. The current record is the greatest, never the last that arrived.
  precedence TEXT NOT NULL,
  -- What the public may see: a CatalogSecurityScan without what a waiver changes.
  public_json TEXT NOT NULL,
  -- A JSON array with a text for each critical and high finding. A waiver counts only for those
  -- that it was given for.
  blocking_json TEXT NOT NULL,
  -- The evidence that the coordinating service checked itself, as in
  -- verification_evidence_bindings. '[]' means unbound.
  bindings_json TEXT NOT NULL,
  bindings_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The report's exact text, at most 1 MiB. Last, so that the other columns are read without it.
  report_json TEXT NOT NULL,
  UNIQUE (run_id, attempt_id)
);

CREATE INDEX idx_security_scan_records_current
  ON security_scan_records (submission_revision_id, precedence DESC, id DESC, policy_version);

CREATE TRIGGER security_scan_records_no_update BEFORE UPDATE ON security_scan_records
BEGIN
  SELECT RAISE(ABORT, 'security_scan_records is append-only');
END;

CREATE TRIGGER security_scan_records_no_delete BEFORE DELETE ON security_scan_records
BEGIN
  SELECT RAISE(ABORT, 'security_scan_records is append-only');
END;

-- The exceptions that admins made, each for one exact entry_digest. The last one counts.
CREATE TABLE security_waivers (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_digest TEXT NOT NULL,
  reason TEXT NOT NULL, -- public
  findings_json TEXT NOT NULL, -- the blocking_json of the scan that it was given for
  audit_id TEXT NOT NULL UNIQUE REFERENCES audit_log (id), -- says who made it
  created_at TEXT NOT NULL
);

CREATE INDEX idx_security_waivers_entry ON security_waivers (entry_digest, sequence DESC);

CREATE TRIGGER security_waivers_no_update BEFORE UPDATE ON security_waivers
BEGIN
  SELECT RAISE(ABORT, 'security_waivers is append-only');
END;

CREATE TRIGGER security_waivers_no_delete BEFORE DELETE ON security_waivers
BEGIN
  SELECT RAISE(ABORT, 'security_waivers is append-only');
END;
