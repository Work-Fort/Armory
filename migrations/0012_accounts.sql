-- SPDX-License-Identifier: Apache-2.0

-- Users are accounts at the OpenID Connect issuer that Armory is configured with. Only the pair
-- of issuer and subject identifies one. The handle, the display name and the address can change
-- hands, so nothing may ever look up, link or give rights to an account by them.
--
-- id is a number of Armory's own, which the other tables refer to. Users from before accounts
-- have their GitHub ID as id, and neither issuer nor subject until they are linked
-- (src/worker/accounts.ts), so they can't sign in.
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issuer TEXT,
  subject TEXT,
  handle TEXT,
  display_name TEXT,
  -- Private, and only for mail: never in a response, the audit log or a log. NULL unless the issuer
  -- said at the last sign-in that it is verified.
  verified_email TEXT,
  -- Only a GitHub identity that was verified.
  github_user_id INTEGER UNIQUE,
  github_login TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (issuer, subject),
  CHECK ((issuer IS NULL) = (subject IS NULL)),
  CHECK (issuer IS NOT NULL OR github_user_id IS NOT NULL)
);

-- Everybody who is known by a GitHub ID, with the latest login. One table at a time, because D1
-- takes no more than five in a UNION.
CREATE TABLE known_users (id INTEGER NOT NULL, login TEXT, at TEXT NOT NULL);
INSERT INTO known_users SELECT github_user_id, github_login, created_at FROM sessions;
INSERT INTO known_users SELECT owner_github_id, owner_github_login, created_at FROM apps;
INSERT INTO known_users SELECT owner_github_id, owner_github_login, created_at FROM workflows;
INSERT INTO known_users SELECT submitter_github_id, submitter_github_login, created_at FROM submissions;
INSERT INTO known_users SELECT submitter_github_id, submitter_github_login, created_at FROM workflow_submissions;
INSERT INTO known_users SELECT github_user_id, github_login, created_at FROM admins;
INSERT INTO known_users SELECT github_user_id, github_login, created_at FROM blocked_publishers;
INSERT INTO known_users SELECT github_user_id, NULL, created_at FROM icon_uploads;
INSERT INTO known_users SELECT uploaded_by_github_id, NULL, created_at FROM icons;
INSERT INTO known_users SELECT actor_github_id, actor_github_login, created_at FROM audit_log;
INSERT INTO accounts (id, github_user_id, github_login, created_at, updated_at)
SELECT id, id, login, first_seen, last_seen FROM (
  SELECT id, login, min(at) OVER (PARTITION BY id) AS first_seen, max(at) OVER (PARTITION BY id) AS last_seen,
    row_number() OVER (PARTITION BY id ORDER BY login IS NULL, at DESC) AS place
  FROM known_users WHERE id > 0
) WHERE place = 1;
DROP TABLE known_users;

-- The sessions of GitHub sign-ins end.
DROP TABLE sessions;
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, -- SHA-256 of the cookie's token, never the token
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);

-- From here on these are accounts.id.
-- apps.owner_github_login and workflows.owner_github_login are no longer used. They stay, so that
-- the public routes of the Worker from before this migration work until the new one is deployed.
ALTER TABLE apps RENAME COLUMN owner_github_id TO owner_account;
ALTER TABLE workflows RENAME COLUMN owner_github_id TO owner_account;
ALTER TABLE submissions RENAME COLUMN submitter_github_id TO submitter_account;
ALTER TABLE submissions RENAME COLUMN reviewed_by_github_id TO reviewed_by_account;
ALTER TABLE submissions DROP COLUMN submitter_github_login;
ALTER TABLE workflow_submissions RENAME COLUMN submitter_github_id TO submitter_account;
ALTER TABLE workflow_submissions RENAME COLUMN reviewed_by_github_id TO reviewed_by_account;
ALTER TABLE workflow_submissions DROP COLUMN submitter_github_login;
ALTER TABLE icons RENAME COLUMN uploaded_by_github_id TO uploaded_by_account;
ALTER TABLE icon_uploads RENAME COLUMN github_user_id TO account_id;
-- ADMIN_SUBJECTS only bootstraps the first admins. Further ones live here.
ALTER TABLE admins RENAME COLUMN github_user_id TO account_id;
ALTER TABLE admins RENAME COLUMN added_by_github_id TO added_by_account;
ALTER TABLE admins DROP COLUMN github_login;
ALTER TABLE blocked_publishers RENAME COLUMN github_user_id TO account_id;
ALTER TABLE blocked_publishers RENAME COLUMN blocked_by_github_id TO blocked_by_account;
ALTER TABLE blocked_publishers DROP COLUMN github_login;

CREATE INDEX idx_apps_owner ON apps (owner_account);
CREATE INDEX idx_workflows_owner ON workflows (owner_account);

-- The account that acted, with its names at that time. NULL before there were accounts, and for
-- Armory itself. The GitHub columns are 0 and '' for an account without a GitHub identity.
ALTER TABLE audit_log ADD COLUMN actor_issuer TEXT;
ALTER TABLE audit_log ADD COLUMN actor_subject TEXT;
ALTER TABLE audit_log ADD COLUMN actor_handle TEXT;
ALTER TABLE audit_log ADD COLUMN actor_display_name TEXT;
-- If the target is a user with an account: target_id is the subject.
ALTER TABLE audit_log ADD COLUMN target_issuer TEXT;
