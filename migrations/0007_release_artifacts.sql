-- SPDX-License-Identifier: Apache-2.0

-- Where the image of a revision is in the public artifact storage. A revision has
-- at most one, which never changes except for its status. It is in the catalog only
-- while the revision is the published one.
CREATE TABLE release_artifacts (
  release_id TEXT PRIMARY KEY,
  submission_revision_id TEXT NOT NULL UNIQUE REFERENCES submission_revisions (id),
  artifact_base_url TEXT NOT NULL,
  source_index_digest TEXT, -- NULL if the source image has no index
  content_digest TEXT NOT NULL, -- SHA-256 of what was registered, to compare a retry
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'delisted')),
  created_at TEXT NOT NULL,
  superseded_at TEXT,
  delisted_at TEXT,
  -- When the manifests of a delisted release were deleted, except those that another
  -- published release has. NULL means that the cron trigger has to try again.
  cleaned_at TEXT
);

CREATE INDEX idx_release_artifacts_cleanup ON release_artifacts (status, cleaned_at);

CREATE TABLE release_artifact_platforms (
  release_id TEXT NOT NULL REFERENCES release_artifacts (release_id),
  platform TEXT NOT NULL,
  platform_manifest_digest TEXT NOT NULL,
  manifest_media_type TEXT NOT NULL,
  manifest_size_bytes INTEGER NOT NULL CHECK (manifest_size_bytes > 0),
  config_digest TEXT NOT NULL,
  config_size_bytes INTEGER NOT NULL CHECK (config_size_bytes > 0),
  total_size_bytes INTEGER NOT NULL CHECK (total_size_bytes BETWEEN 1 AND 1073741824),
  PRIMARY KEY (release_id, platform)
);

-- Every object of a release. Releases with the same bytes share the stored object,
-- so these rows are what counts the references to it.
CREATE TABLE release_artifact_objects (
  release_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  digest TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manifest', 'config', 'layer')),
  media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  PRIMARY KEY (release_id, platform, role, digest),
  FOREIGN KEY (release_id, platform) REFERENCES release_artifact_platforms (release_id, platform)
);

CREATE INDEX idx_release_artifact_objects_digest ON release_artifact_objects (digest, role);

CREATE TRIGGER release_artifacts_immutable BEFORE UPDATE OF
  release_id, submission_revision_id, artifact_base_url, source_index_digest, content_digest, created_at
  ON release_artifacts
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;

CREATE TRIGGER release_artifacts_no_delete BEFORE DELETE ON release_artifacts
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;

CREATE TRIGGER release_artifact_platforms_no_update BEFORE UPDATE ON release_artifact_platforms
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;

CREATE TRIGGER release_artifact_platforms_no_delete BEFORE DELETE ON release_artifact_platforms
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;

CREATE TRIGGER release_artifact_objects_no_update BEFORE UPDATE ON release_artifact_objects
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;

CREATE TRIGGER release_artifact_objects_no_delete BEFORE DELETE ON release_artifact_objects
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;
