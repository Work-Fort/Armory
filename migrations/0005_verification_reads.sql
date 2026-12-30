-- SPDX-License-Identifier: Apache-2.0

-- Finds the latest record of each platform manifest without reading the rows,
-- where created_at comes after a report of up to 1 MiB.
CREATE INDEX idx_verification_records_latest
  ON verification_records (submission_revision_id, shell_channel, platform_manifest_digest, created_at, id, shell_version);

-- For the join of the catalog and the regressions.
CREATE INDEX idx_apps_published_revision ON apps (published_revision_id, status);
