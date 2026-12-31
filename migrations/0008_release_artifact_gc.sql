-- SPDX-License-Identifier: Apache-2.0

-- The objects of a release that was superseded or delisted 30 days ago can be deleted
-- from the artifact storage, and their rows with them. src/worker/release-artifacts.ts
-- has the same 30 days. The release itself and its platforms stay.
DROP TRIGGER release_artifact_objects_no_delete;

CREATE TRIGGER release_artifact_objects_no_delete BEFORE DELETE ON release_artifact_objects
WHEN NOT EXISTS (
  SELECT 1 FROM release_artifacts AS b
  WHERE b.release_id = OLD.release_id AND b.status IN ('superseded', 'delisted')
    AND coalesce(b.delisted_at, b.superseded_at, '9999') < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
)
BEGIN
  SELECT RAISE(ABORT, 'a release binding is immutable');
END;
