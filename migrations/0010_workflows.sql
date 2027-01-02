-- SPDX-License-Identifier: Apache-2.0

-- Flow workflows, beside the apps and with the same rules: see 0001 to 0003 and 0009.
-- An app and a workflow can have the same id.
--
-- manifest_json is a CatalogWorkflow without its addresses, its icon and its entry_digest.
-- The Worker adds those when it reads one.
CREATE TABLE workflows (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 40),
  owner_github_id INTEGER NOT NULL,
  owner_github_login TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  category TEXT NOT NULL,
  label TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  icon_sha256 TEXT,
  icon_ext TEXT,
  bundle_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('published', 'delisted')),
  delist_reason TEXT, -- NULL while it is published
  published_revision_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_workflows_status_category ON workflows (status, category);
CREATE INDEX idx_workflows_icon ON workflows (icon_sha256);
CREATE INDEX idx_workflows_bundle ON workflows (bundle_sha256);
CREATE INDEX idx_workflows_revision ON workflows (published_revision_id);

CREATE VIRTUAL TABLE workflows_fts USING fts5 (
  id,
  label,
  tagline,
  description,
  category,
  tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER workflows_fts_insert AFTER INSERT ON workflows
WHEN NEW.status = 'published'
BEGIN
  INSERT INTO workflows_fts (id, label, tagline, description, category, tags)
  VALUES (NEW.id, NEW.label, NEW.tagline, NEW.description, NEW.category, json_extract(NEW.manifest_json, '$.tags'));
END;

CREATE TRIGGER workflows_fts_update AFTER UPDATE ON workflows
BEGIN
  DELETE FROM workflows_fts WHERE id = OLD.id;
  INSERT INTO workflows_fts (id, label, tagline, description, category, tags)
  SELECT NEW.id, NEW.label, NEW.tagline, NEW.description, NEW.category, json_extract(NEW.manifest_json, '$.tags')
  WHERE NEW.status = 'published';
END;

CREATE TRIGGER workflows_fts_delete AFTER DELETE ON workflows
BEGIN
  DELETE FROM workflows_fts WHERE id = OLD.id;
END;

CREATE TABLE workflow_submissions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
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

CREATE INDEX idx_workflow_submissions_submitter ON workflow_submissions (submitter_github_id, status, created_at);
CREATE INDEX idx_workflow_submissions_workflow ON workflow_submissions (workflow_id, status);
CREATE INDEX idx_workflow_submissions_status ON workflow_submissions (status, created_at);
CREATE UNIQUE INDEX idx_workflow_submissions_one_pending
  ON workflow_submissions (workflow_id, submitter_github_id) WHERE status = 'pending';

-- bundle_sha256 stays when the bytes of an old revision are deleted from workflow_bundles,
-- so that a version can never come back with other bytes.
CREATE TABLE workflow_submission_revisions (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES workflow_submissions (id),
  revision_number INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  bundle_sha256 TEXT NOT NULL,
  icon_sha256 TEXT,
  icon_ext TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (submission_id, revision_number)
);

CREATE INDEX idx_workflow_submission_revisions_icon ON workflow_submission_revisions (icon_sha256);
CREATE INDEX idx_workflow_submission_revisions_bundle ON workflow_submission_revisions (bundle_sha256);

CREATE TRIGGER workflow_submission_revisions_icon_exists BEFORE INSERT ON workflow_submission_revisions
WHEN NEW.icon_sha256 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM icons WHERE sha256 = NEW.icon_sha256)
BEGIN
  SELECT RAISE(ABORT, 'the icon does not exist');
END;

-- The exact text of each bundle.
CREATE TABLE workflow_bundles (
  sha256 TEXT PRIMARY KEY,
  bundle TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- The pictures of each revision. Their bytes are in icons.
CREATE TABLE workflow_pictures (
  revision_id TEXT NOT NULL REFERENCES workflow_submission_revisions (id),
  sha256 TEXT NOT NULL,
  PRIMARY KEY (revision_id, sha256)
);

CREATE INDEX idx_workflow_pictures_sha256 ON workflow_pictures (sha256);

CREATE TRIGGER workflow_pictures_exists BEFORE INSERT ON workflow_pictures
WHEN NOT EXISTS (SELECT 1 FROM icons WHERE sha256 = NEW.sha256)
BEGIN
  SELECT RAISE(ABORT, 'the picture does not exist');
END;
