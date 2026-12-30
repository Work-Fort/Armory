-- SPDX-License-Identifier: Apache-2.0

-- The evidence that the coordinating service checked itself, written with the
-- record and never later. One row for each record, because a report can have
-- thousands of pieces of evidence. A record from before this table has no row and
-- counts as unbound.
CREATE TABLE verification_evidence_bindings (
  verification_id TEXT PRIMARY KEY REFERENCES verification_records (id),
  -- A JSON array of { evidence_id, store, key, digest, size_bytes, media_type },
  -- sorted by evidence_id. '[]' means unbound.
  bindings_json TEXT NOT NULL,
  -- SHA-256 of bindings_json in hex, to compare a retry.
  bindings_digest TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER verification_evidence_bindings_no_update BEFORE UPDATE ON verification_evidence_bindings
BEGIN
  SELECT RAISE(ABORT, 'verification_evidence_bindings is append-only');
END;

CREATE TRIGGER verification_evidence_bindings_no_delete BEFORE DELETE ON verification_evidence_bindings
BEGIN
  SELECT RAISE(ABORT, 'verification_evidence_bindings is append-only');
END;
