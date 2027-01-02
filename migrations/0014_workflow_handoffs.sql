-- SPDX-License-Identifier: Apache-2.0

-- Workflows that the Workflows app left here, until their publisher takes them on the website.
-- Anybody can add one, and nothing ever lists them. None is a submission.
CREATE TABLE workflow_handoffs (
  token_hash TEXT PRIMARY KEY, -- SHA-256 of the token, never the token
  -- SHA-256 of the client's network address, to limit how many one client stores.
  client_hash TEXT NOT NULL,
  -- SHA-256 of the state of the sign-in that took the handoff. From then on its token is used up.
  sign_in_hash TEXT UNIQUE,
  bundle TEXT NOT NULL,
  metadata_json TEXT, -- a checked WorkflowHandoffMetadata
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_workflow_handoffs_client ON workflow_handoffs (client_hash);
CREATE INDEX idx_workflow_handoffs_expires_at ON workflow_handoffs (expires_at);

-- The handoffs that were taken, each for one account only, until they are sent.
CREATE TABLE workflow_drafts (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  -- SHA-256 of the state of a sign-in that its owner started to go on with another account.
  sign_in_hash TEXT UNIQUE,
  bundle TEXT NOT NULL,
  metadata_json TEXT,
  handed_off_at TEXT NOT NULL,
  handoff_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_workflow_drafts_account ON workflow_drafts (account_id, created_at);
CREATE INDEX idx_workflow_drafts_expires_at ON workflow_drafts (expires_at);
