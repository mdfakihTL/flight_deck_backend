-- The pipeline FlightDeck's screens always showed: fifteen steps from Intake to the release, seven gates, and the
-- agents of the Blueprint. It takes the place of the flow of 011 to 013 (POA, Architecture). Nothing is deleted:
-- finished requests stay finished, and open ones wait, on hold, to start again from Intake with the same words.

ALTER TABLE delivery_requests DROP CONSTRAINT IF EXISTS delivery_requests_stage_check;
ALTER TABLE delivery_requests
  ADD COLUMN kind         TEXT NOT NULL DEFAULT 'change' CHECK (kind IN ('change', 'bug', 'question')),
  ADD COLUMN channel      TEXT NOT NULL DEFAULT 'request_app',
  ADD COLUMN priority     TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  ADD COLUMN dept         TEXT NOT NULL DEFAULT 'tech',
  ADD COLUMN projects     JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN due_at       TIMESTAMPTZ,
  -- The app's name for the person who asked: their seat, or a mark of their own.
  ADD COLUMN asker_id     TEXT NOT NULL DEFAULT 'people',
  ADD COLUMN pii_removed  INTEGER NOT NULL DEFAULT 0,
  -- The needs Intake found, with the ones the requester ticked.
  ADD COLUMN candidates   JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The signatures on the gate it waits at now. Older ones are in the history.
  ADD COLUMN approvals    JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- What each agent worked out, as data, for the agents after it.
  ADD COLUMN facts        JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN builder      TEXT,
  ADD COLUMN build_way    TEXT CHECK (build_way IN ('A', 'B')),
  -- none: nobody asked the Coding agent. asked: it is reading. ready: its plan waits for /confirm.
  ADD COLUMN readback     TEXT NOT NULL DEFAULT 'none' CHECK (readback IN ('none', 'asked', 'ready')),
  ADD COLUMN branch       TEXT,
  ADD COLUMN pull_url     TEXT,
  ADD COLUMN merged       BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN touched_by   JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN agents_on    BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN hold_reason  TEXT,
  ADD COLUMN rework_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN outcome      TEXT,
  ADD COLUMN split_from   TEXT REFERENCES delivery_requests (id) ON DELETE SET NULL;

UPDATE delivery_requests r SET asker_id = coalesce((SELECT u.persona_id FROM users u WHERE u.id = r.asked_by), CASE WHEN r.asked_by_account IS NOT NULL THEN 'jira-' || r.asked_by_account ELSE 'people' END), due_at = r.created_at + interval '21 days';
UPDATE delivery_requests SET outcome = CASE stage WHEN 'done' THEN 'Finished in the earlier flow' ELSE 'Stopped' END, previous_stage = CASE stage WHEN 'cancelled' THEN 'intake' END,
  stage = CASE stage WHEN 'done' THEN 'closed' ELSE 'not_taken' END, on_hold = FALSE WHERE stage IN ('done', 'cancelled');
UPDATE delivery_requests SET stage = 'intake', stage_since = now(), on_hold = TRUE, hold_reason = 'Held by the move to the new flow: press Resume and it starts again from Intake, with the same words.',
  busy_since = NULL, busy_token = NULL, attempts = 0, last_error = NULL, analysis = NULL, previous_stage = NULL, jira_dirty = FALSE WHERE stage NOT IN ('closed', 'not_taken');

ALTER TABLE delivery_requests ALTER COLUMN stage SET DEFAULT 'intake';
ALTER TABLE delivery_requests ADD CONSTRAINT delivery_requests_stage_check CHECK (stage IN (
  'intake', 'h0', 'research', 'h1', 'spec', 'h2', 'branch', 'h3', 'build', 'h4', 'test', 'h5', 'h6', 'release', 'closed', 'not_taken'));

-- What the steps make. The old test plan holds the hidden tests, so it goes behind their wall.
ALTER TABLE delivery_documents DROP CONSTRAINT IF EXISTS delivery_documents_kind_check;
UPDATE delivery_documents SET kind = CASE kind WHEN 'architecture' THEN 'spec' WHEN 'test_plan' THEN 'hidden_tests' WHEN 'release_plan' THEN 'release_notes' ELSE kind END;
ALTER TABLE delivery_documents ADD CONSTRAINT delivery_documents_kind_check CHECK (kind IN (
  'candidates', 'tdrf_item', 'brd', 'mockup', 'spec', 'acceptance', 'hidden_tests', 'test_plan', 'context_pack', 'branch',
  'code_diff', 'agent_prompts', 'scan_summary', 'test_report', 'uat_guide', 'release_notes', 'rollback_point'));
ALTER TABLE delivery_documents ADD COLUMN made_by TEXT NOT NULL DEFAULT 'specs', ADD COLUMN preview TEXT NOT NULL DEFAULT '';
UPDATE delivery_documents d SET status = 'superseded' FROM delivery_requests r WHERE r.id = d.request_id AND r.stage = 'intake' AND d.status IN ('draft', 'approved');
-- The same for stopped ones: opened again, they start from Intake too.
UPDATE delivery_stories s SET status = 'removed' FROM delivery_requests r WHERE r.id = s.request_id AND r.stage IN ('intake', 'not_taken');
UPDATE delivery_code c SET status = 'stopped' FROM delivery_requests r WHERE r.id = c.request_id AND r.stage IN ('intake', 'not_taken') AND c.status IN ('asked', 'written');

-- A question goes to one role, from one agent, at any step.
ALTER TABLE delivery_questions DROP CONSTRAINT IF EXISTS delivery_questions_stage_check;
ALTER TABLE delivery_questions ADD COLUMN to_role TEXT NOT NULL DEFAULT 'product_owner', ADD COLUMN from_agent TEXT NOT NULL DEFAULT 'requirements';
UPDATE delivery_questions SET dropped = TRUE WHERE answered_at IS NULL;

-- The history doubles as the case file: a message from somebody to somebody.
ALTER TABLE delivery_events ADD COLUMN msg_type TEXT NOT NULL DEFAULT 'NOTE', ADD COLUMN from_id TEXT NOT NULL DEFAULT '', ADD COLUMN to_id TEXT NOT NULL DEFAULT 'fc', ADD COLUMN tech TEXT;

-- The Cost Meter: what each call of an agent used.
ALTER TABLE delivery_runs ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0, ADD COLUMN cost NUMERIC(12, 4) NOT NULL DEFAULT 0, ADD COLUMN stage TEXT NOT NULL DEFAULT '', ADD COLUMN sub BOOLEAN NOT NULL DEFAULT FALSE,
  -- The main agent whose job it was, for its ceiling.
  ADD COLUMN lead TEXT NOT NULL DEFAULT '';
UPDATE delivery_runs SET lead = agent;
CREATE INDEX delivery_runs_agent_idx ON delivery_runs (agent, created_at DESC);

-- What people did and what was refused, for the black box.
CREATE TABLE delivery_audit (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor      TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person', 'agent', 'system')),
  role       TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  level      INTEGER,
  result     TEXT NOT NULL CHECK (result IN ('ok', 'blocked', 'pending', 'undone')),
  detail     TEXT,
  control    TEXT
);
CREATE INDEX delivery_audit_recent_idx ON delivery_audit (id DESC);

-- Agents on pause, their ceilings, and the departments' AI budgets. One row for each thing that was ever set.
CREATE TABLE floor_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The Context Agent's fresh schematic of a repository, one for each repository, for the commit it was read at.
CREATE TABLE repo_context (
  repo       TEXT PRIMARY KEY,
  commit     TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Jira: one item for each gate that waits for people. Items of the earlier flow keep their role and are left as they are.
ALTER TABLE jira_links DROP CONSTRAINT IF EXISTS jira_links_role_check;
ALTER TABLE jira_links ADD CONSTRAINT jira_links_role_check CHECK (role IN ('root', 'questions', 'gate', 'story', 'brd', 'design_questions', 'design', 'release'));
