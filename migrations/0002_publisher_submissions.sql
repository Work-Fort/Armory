-- SPDX-License-Identifier: Apache-2.0

-- The publisher's message to the reviewer. Never published.
ALTER TABLE submission_revisions ADD COLUMN note TEXT;

-- One pending submission per publisher and app. The Worker also allows only one
-- per published or delisted app, which an index can't express.
CREATE UNIQUE INDEX idx_submissions_one_pending
  ON submissions (app_id, submitter_github_id) WHERE status = 'pending';
