-- The rest of the crew: the Testing agent (hidden tests before code, then a check of every code change), the
-- AWS DevOps agent (the release plan), the Coding agent (code for a story, when a developer asks), the release
-- gate, and the smoke and load tests of a running site.

ALTER TABLE delivery_requests DROP CONSTRAINT delivery_requests_stage_check;
ALTER TABLE delivery_requests ADD CONSTRAINT delivery_requests_stage_check CHECK (stage IN (
  'analyse', 'clarify', 'brd_review', 'interview', 'design', 'design_review', 'plan', 'test_plan', 'release_plan', 'build', 'release', 'done', 'cancelled'));
-- Set when the person who asked said it is the same as an earlier request.
ALTER TABLE delivery_requests ADD COLUMN duplicate_of TEXT REFERENCES delivery_requests (id) ON DELETE SET NULL;

ALTER TABLE delivery_documents DROP CONSTRAINT delivery_documents_kind_check;
ALTER TABLE delivery_documents ADD CONSTRAINT delivery_documents_kind_check CHECK (kind IN ('brd', 'mockup', 'architecture', 'test_plan', 'release_plan'));
-- The document as data, for the agents that work from it. Never sent to a browser: the hidden tests are in it.
ALTER TABLE delivery_documents ADD COLUMN data JSONB;

ALTER TABLE jira_links DROP CONSTRAINT jira_links_role_check;
ALTER TABLE jira_links ADD CONSTRAINT jira_links_role_check CHECK (role IN ('root', 'questions', 'brd', 'design_questions', 'design', 'story', 'release'));

-- One row per version of the code for a story. Files are kept whole; nothing here ever runs on the server.
CREATE TABLE delivery_code (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id    TEXT NOT NULL,
  story_ref     TEXT NOT NULL,
  version       INTEGER NOT NULL CHECK (version >= 1),
  -- asked: the Coding agent is due. written: the Testing agent is due. checked: a person is due.
  status        TEXT NOT NULL DEFAULT 'asked' CHECK (status IN ('asked', 'written', 'checked', 'approved', 'changes_requested', 'stopped')),
  -- How often the Testing agent sent it back by itself since a person last spoke.
  auto_round    INTEGER NOT NULL DEFAULT 0,
  -- What the last version got wrong, or what a person asked for.
  feedback      TEXT NOT NULL DEFAULT '',
  summary       TEXT NOT NULL DEFAULT '',
  notes         JSONB NOT NULL DEFAULT '[]'::jsonb,
  files         JSONB NOT NULL DEFAULT '[]'::jsonb,
  covers        JSONB NOT NULL DEFAULT '[]'::jsonb,
  packages      JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The commit the agent read before it wrote; empty when no repository is connected.
  base_commit   TEXT NOT NULL DEFAULT '',
  verdict       TEXT CHECK (verdict IN ('pass', 'fail', 'unsure')),
  findings      JSONB,
  -- By test id: only for seats that may see the hidden tests.
  hidden_results JSONB,
  asked_by      INTEGER REFERENCES users (id) ON DELETE SET NULL,
  asked_by_name TEXT NOT NULL,
  decided_by    TEXT,
  decided_via   TEXT CHECK (decided_via IS NULL OR decided_via IN ('flightdeck', 'jira')),
  decided_at    TIMESTAMPTZ,
  note          TEXT,
  pull_url      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_at    TIMESTAMPTZ,
  UNIQUE (request_id, story_ref, version),
  FOREIGN KEY (request_id, story_ref) REFERENCES delivery_stories (request_id, ref) ON DELETE CASCADE
);
CREATE INDEX delivery_code_due_idx ON delivery_code (request_id, id) WHERE status IN ('asked', 'written');

-- Smoke and load tests FlightDeck ran against a test site.
CREATE TABLE delivery_checks (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id   TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('smoke', 'load')),
  target       TEXT NOT NULL,
  passed       BOOLEAN NOT NULL,
  result       JSONB NOT NULL,
  run_by       TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX delivery_checks_request_idx ON delivery_checks (request_id, id DESC);
