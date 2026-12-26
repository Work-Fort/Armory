-- SPDX-License-Identifier: Apache-2.0

-- Why an app is delisted. NULL while it is published.
ALTER TABLE apps ADD COLUMN delist_reason TEXT;

-- Who uploaded which icon. Two publishers can upload the same picture, so
-- icons.uploaded_by_github_id only names the first and gives no rights.
CREATE TABLE icon_uploads (
  sha256 TEXT NOT NULL,
  github_user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL, -- of the last upload
  PRIMARY KEY (sha256, github_user_id)
);

CREATE INDEX idx_icon_uploads_user ON icon_uploads (github_user_id, created_at);

INSERT INTO icon_uploads (sha256, github_user_id, created_at)
SELECT sha256, uploaded_by_github_id, created_at FROM icons;

-- For the search of unused icons.
CREATE INDEX idx_apps_icon ON apps (icon_sha256);
CREATE INDEX idx_submission_revisions_icon ON submission_revisions (icon_sha256);

-- The cleanup of unused icons can run between the check of a submission and its
-- insert. The insert fails then, so that no revision lacks its icon.
CREATE TRIGGER submission_revisions_icon_exists BEFORE INSERT ON submission_revisions
WHEN NEW.icon_sha256 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM icons WHERE sha256 = NEW.icon_sha256)
BEGIN
  SELECT RAISE(ABORT, 'the icon does not exist');
END;

-- For the review queue.
CREATE INDEX idx_submissions_status ON submissions (status, created_at);
