-- SPDX-License-Identifier: Apache-2.0

-- What GET /advisories.json says: workfort/armory/v1/advisory.proto. src/worker/advisories.ts works
-- it out from the security scans of everything that was ever published.
CREATE TABLE advisories (
  kind TEXT NOT NULL CHECK (kind IN ('app', 'workflow')),
  entry_id TEXT NOT NULL,
  advisory_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'resolved', 'waived', 'withdrawn')),
  severity TEXT NOT NULL CHECK (severity IN ('critical')),
  summary TEXT NOT NULL,
  -- JSON lists of digests, unique and sorted.
  entry_digests_json TEXT NOT NULL,
  content_digests_json TEXT NOT NULL,
  fixed_version TEXT,
  published_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (kind, entry_id, advisory_id),
  CHECK (status <> 'resolved' OR fixed_version IS NOT NULL)
);

-- Readers ignore a smaller version than one that they have seen, and an advisory never leaves the feed.
CREATE TRIGGER advisories_version_grows BEFORE UPDATE ON advisories
WHEN NEW.version <= OLD.version OR NEW.published_at <> OLD.published_at
BEGIN
  SELECT RAISE(ABORT, 'the version of an advisory must grow');
END;

CREATE TRIGGER advisories_no_delete BEFORE DELETE ON advisories
BEGIN
  SELECT RAISE(ABORT, 'an advisory is never deleted');
END;

-- One row. The ETag comes from version, and both change exactly if an advisory does. `writer` is
-- who wrote last, so that the other statements of that transaction know whether it may write.
CREATE TABLE advisory_feed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  generated_at TEXT NOT NULL,
  writer TEXT NOT NULL
);

INSERT INTO advisory_feed VALUES (1, 1, '2027-01-02T00:00:00Z', '');

-- The entries that a user chose to get mail about. Armory adds none itself. Only that user can
-- read it, and it says nothing about what is installed.
CREATE TABLE watchlist (
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  kind TEXT NOT NULL CHECK (kind IN ('app', 'workflow')),
  entry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, kind, entry_id)
);

CREATE INDEX idx_watchlist_entry ON watchlist (kind, entry_id);

-- Mail about advisories, one row for each release and recipient. It is written in the transaction
-- that changes the advisory, and the row stays, so nobody gets the same mail twice. It never has
-- an address: that is read when the mail is sent.
CREATE TABLE advisory_deliveries (
  advisory_id TEXT NOT NULL,
  entry_digest TEXT NOT NULL,
  recipient_iss TEXT NOT NULL,
  recipient_sub TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('app', 'workflow')),
  entry_id TEXT NOT NULL,
  release_version TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('publisher', 'watchlist')),
  -- 'skipped': the recipient may no longer get it, or the advisory no longer needs it.
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (advisory_id, entry_digest, recipient_iss, recipient_sub)
);

CREATE INDEX idx_advisory_deliveries_pending ON advisory_deliveries (created_at) WHERE status = 'pending';
