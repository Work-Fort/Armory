-- SPDX-License-Identifier: Apache-2.0
-- All timestamps are ISO 8601 UTC text.

CREATE TABLE apps (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 40), -- always equal to the manifest's name
  owner_github_id INTEGER NOT NULL,
  owner_github_login TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  category TEXT NOT NULL,
  label TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  icon_sha256 TEXT,
  icon_ext TEXT,
  status TEXT NOT NULL CHECK (status IN ('published', 'delisted')),
  published_revision_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_apps_status_category ON apps (status, category);

-- Search index of the published apps. The triggers below keep it in step with
-- apps, so no code path can leave a delisted app searchable. Rows are matched
-- by id and not by rowid, because the rowid of a table with a TEXT key is not
-- stable across a VACUUM or an export and import.
CREATE VIRTUAL TABLE apps_fts USING fts5 (
  id,
  label,
  tagline,
  description,
  category,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER apps_fts_insert AFTER INSERT ON apps
WHEN NEW.status = 'published'
BEGIN
  INSERT INTO apps_fts (id, label, tagline, description, category)
  VALUES (NEW.id, NEW.label, NEW.tagline, NEW.description, NEW.category);
END;

CREATE TRIGGER apps_fts_update AFTER UPDATE ON apps
BEGIN
  DELETE FROM apps_fts WHERE id = OLD.id;
  INSERT INTO apps_fts (id, label, tagline, description, category)
  SELECT NEW.id, NEW.label, NEW.tagline, NEW.description, NEW.category
  WHERE NEW.status = 'published';
END;

CREATE TRIGGER apps_fts_delete AFTER DELETE ON apps
BEGIN
  DELETE FROM apps_fts WHERE id = OLD.id;
END;

CREATE TABLE submissions (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  submitter_github_id INTEGER NOT NULL,
  submitter_github_login TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  latest_revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_by_github_id INTEGER,
  reviewed_at TEXT,
  review_note TEXT
);

CREATE INDEX idx_submissions_submitter ON submissions (submitter_github_id, status, created_at);
CREATE INDEX idx_submissions_app ON submissions (app_id, status);

CREATE TABLE submission_revisions (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions (id),
  revision_number INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  icon_sha256 TEXT,
  icon_ext TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (submission_id, revision_number)
);

CREATE TABLE icons (
  sha256 TEXT PRIMARY KEY,
  ext TEXT NOT NULL CHECK (ext IN ('png', 'webp')),
  content_type TEXT NOT NULL,
  bytes BLOB NOT NULL,
  size_bytes INTEGER NOT NULL,
  uploaded_by_github_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, -- SHA-256 of the cookie's token, never the token
  github_user_id INTEGER NOT NULL,
  github_login TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);

-- ADMIN_GITHUB_IDS only bootstraps the first admin. Further admins live here.
CREATE TABLE admins (
  github_user_id INTEGER PRIMARY KEY,
  github_login TEXT NOT NULL,
  added_by_github_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE blocked_publishers (
  github_user_id INTEGER PRIMARY KEY,
  github_login TEXT NOT NULL,
  reason TEXT NOT NULL,
  blocked_by_github_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

-- One row. updated_at is the time of the last catalog change, never the time of
-- a request. It and version make the catalog's ETag deterministic.
CREATE TABLE catalog_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

INSERT INTO catalog_meta (id, updated_at) VALUES (1, '2026-12-26T00:00:00Z');

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  actor_github_id INTEGER NOT NULL,
  actor_github_login TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_audit_log_created_at ON audit_log (created_at DESC);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
