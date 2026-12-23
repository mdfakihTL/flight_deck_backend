-- FlightDeck's own delivery pipeline: the POA and Architecture agents, and the two-way link with Jira.
-- Replaces the outside POA (009_poa) and Architecture Agent (008_architecture) integrations. Their tables go
-- only if they are empty, so a request somebody raised through them is never lost.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM poa_requests) THEN DROP TABLE poa_requests; END IF;
  IF NOT EXISTS (SELECT 1 FROM architecture_runs) THEN DROP TABLE architecture_runs; END IF;
END $$;

CREATE SEQUENCE delivery_request_no START 1001;

-- One request: its case file's head. Everything that happened to it is in delivery_events.
CREATE TABLE delivery_requests (
  id               TEXT PRIMARY KEY DEFAULT ('REQ-' || nextval('delivery_request_no')) CHECK (id ~ '^REQ-[0-9]{1,9}$'),
  title            TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  -- What was asked, in the person's own words (personal details removed). Agents never change it.
  source_text      TEXT NOT NULL CHECK (char_length(source_text) <= 120000),
  -- Goes up when a person changes what they asked, so an agent's answer to older words is never used.
  source_version   INTEGER NOT NULL DEFAULT 1,
  origin           TEXT NOT NULL CHECK (origin IN ('flightdeck', 'jira')),
  asked_by         INTEGER REFERENCES users (id) ON DELETE SET NULL,
  asked_by_name    TEXT NOT NULL CHECK (char_length(asked_by_name) BETWEEN 1 AND 120),
  -- The Jira account of a person who asked by making an item in Jira. Linking it to a seat later fills asked_by.
  asked_by_account TEXT,
  stage            TEXT NOT NULL DEFAULT 'analyse' CHECK (stage IN (
                     'analyse', 'clarify', 'brd_review', 'interview', 'design', 'design_review', 'plan', 'build', 'done', 'cancelled')),
  stage_since      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Where a cancelled request goes back to if a person reopens it.
  previous_stage   TEXT,
  on_hold          BOOLEAN NOT NULL DEFAULT FALSE,
  -- One agent job at a time. The token tells a job that came back late that it is no longer wanted.
  busy_since       TIMESTAMPTZ,
  busy_token       TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  analysis         JSONB,
  clarify_rounds   INTEGER NOT NULL DEFAULT 0,
  needs_design     BOOLEAN,
  design           JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key  TEXT UNIQUE,
  -- Something here is newer than what Jira shows.
  jira_dirty       BOOLEAN NOT NULL DEFAULT TRUE,
  -- Counts those changes, so a push only clears the flag if nothing changed while it ran.
  jira_changes     INTEGER NOT NULL DEFAULT 1,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX delivery_requests_recent_idx ON delivery_requests (updated_at DESC);
CREATE INDEX delivery_requests_asked_idx ON delivery_requests (asked_by);
CREATE INDEX delivery_requests_search_idx ON delivery_requests USING GIN (to_tsvector('english', title || ' ' || left(source_text, 20000)));

-- Every version of every document the agents wrote. A version never changes once written; only its decision is added.
CREATE TABLE delivery_documents (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id   TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('brd', 'mockup', 'architecture')),
  version      INTEGER NOT NULL CHECK (version >= 1),
  title        TEXT NOT NULL,
  format       TEXT NOT NULL CHECK (format IN ('markdown', 'html')),
  body         TEXT NOT NULL,
  meta         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'changes_requested', 'superseded')),
  decided_by   TEXT,
  decided_via  TEXT CHECK (decided_via IS NULL OR decided_via IN ('flightdeck', 'jira')),
  decided_at   TIMESTAMPTZ,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (request_id, kind, version)
);

-- What an agent asked, and the answer. One round is answered together.
CREATE TABLE delivery_questions (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  stage         TEXT NOT NULL CHECK (stage IN ('clarify', 'interview')),
  kind          TEXT NOT NULL DEFAULT 'question' CHECK (kind IN ('question', 'readback')),
  round         INTEGER NOT NULL,
  round_title   TEXT NOT NULL DEFAULT '',
  seq           INTEGER NOT NULL,
  -- The decision in the architecture catalogue this settles, if any.
  decision      TEXT,
  question      TEXT NOT NULL,
  why           TEXT NOT NULL DEFAULT '',
  options       JSONB NOT NULL DEFAULT '[]'::jsonb,
  multi         BOOLEAN NOT NULL DEFAULT FALSE,
  answer        JSONB,
  answered_by   TEXT,
  answered_via  TEXT,
  answered_at   TIMESTAMPTZ,
  -- No longer asked: what was asked for changed before anyone answered.
  dropped       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (request_id, stage, round, seq)
);

CREATE TABLE delivery_stories (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  ref           TEXT NOT NULL,
  title         TEXT NOT NULL,
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done', 'removed')),
  origin        TEXT NOT NULL DEFAULT 'flightdeck' CHECK (origin IN ('flightdeck', 'jira')),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (request_id, ref)
);

-- The request's life, one line per thing that happened. Written in the same transaction as the change itself,
-- so nothing can move without a line here. Never updated, except to note that Jira was told.
CREATE TABLE delivery_events (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id   TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  kind         TEXT NOT NULL,
  actor_type   TEXT NOT NULL CHECK (actor_type IN ('person', 'agent', 'flight_control')),
  actor_name   TEXT NOT NULL,
  user_id      INTEGER REFERENCES users (id) ON DELETE SET NULL,
  via          TEXT NOT NULL DEFAULT 'flightdeck' CHECK (via IN ('flightdeck', 'jira')),
  text         TEXT NOT NULL,
  from_stage   TEXT,
  to_stage     TEXT,
  data         JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Lines worth a comment in Jira wait here until they are posted.
  tell_jira    BOOLEAN NOT NULL DEFAULT FALSE,
  jira_comment TEXT
);
CREATE INDEX delivery_events_request_idx ON delivery_events (request_id, id);
CREATE INDEX delivery_events_recent_idx ON delivery_events (id DESC);
CREATE INDEX delivery_events_jira_idx ON delivery_events (request_id, id) WHERE tell_jira AND jira_comment IS NULL;

-- Every agent job: what it was given, what it read from memory and context, what it said, how long it took.
CREATE TABLE delivery_runs (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id   TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  agent        TEXT NOT NULL,
  job          TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('ok', 'error', 'not_used')),
  prompt       TEXT NOT NULL DEFAULT '',
  reply        TEXT NOT NULL DEFAULT '',
  error        TEXT,
  tries        INTEGER NOT NULL DEFAULT 1,
  memory       JSONB,
  context      JSONB,
  past         JSONB,
  duration_ms  INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX delivery_runs_request_idx ON delivery_runs (request_id, id);
CREATE INDEX delivery_runs_created_idx ON delivery_runs (created_at);

-- Which Jira item stands for what. root: the request; brd, design, questions, design_questions: a decision; story: a story.
CREATE TABLE jira_links (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id       TEXT NOT NULL REFERENCES delivery_requests (id) ON DELETE CASCADE,
  role             TEXT NOT NULL CHECK (role IN ('root', 'questions', 'brd', 'design_questions', 'design', 'story')),
  ref              TEXT NOT NULL DEFAULT '',
  -- Null while it is being created: a create that never answered is looked up by its label before it is tried again.
  issue_key        TEXT UNIQUE,
  label            TEXT NOT NULL UNIQUE,
  origin           TEXT NOT NULL DEFAULT 'flightdeck' CHECK (origin IN ('flightdeck', 'jira')),
  -- The root is an epic (its items are tasks and stories) or an ordinary item (its items are sub-tasks).
  is_epic          BOOLEAN NOT NULL DEFAULT FALSE,
  -- The state both sides last agreed on. A different one in Jira means a person changed it there.
  category         TEXT NOT NULL DEFAULT 'new' CHECK (category IN ('new', 'indeterminate', 'done')),
  -- A move FlightDeck sent and has no answer to yet. Its Jira account may be a person's too, so without this a move
  -- whose answer was lost would look like that person's approval.
  moving_to        TEXT CHECK (moving_to IN ('new', 'indeterminate', 'done')),
  moving_at        TIMESTAMPTZ,
  -- When FlightDeck last asked Jira to make this item, until it knows the key.
  making_at        TIMESTAMPTZ,
  status_name      TEXT NOT NULL DEFAULT '',
  summary          TEXT NOT NULL DEFAULT '',
  description      TEXT NOT NULL DEFAULT '',
  -- FlightDeck wrote the text above and has not read back yet how Jira keeps it: a difference is not a person's edit.
  text_unread      BOOLEAN NOT NULL DEFAULT FALSE,
  -- The document version or question round this item shows.
  shown_version    INTEGER NOT NULL DEFAULT 0,
  -- When that version reached Jira: a decision written before it was about an older one.
  shown_at         TIMESTAMPTZ,
  links_done       BOOLEAN NOT NULL DEFAULT FALSE,
  jira_updated     TEXT NOT NULL DEFAULT '',
  gone             BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (request_id, role, ref)
);
CREATE INDEX jira_links_request_idx ON jira_links (request_id);

-- Files sent to Jira (out) and read from it (in), so neither happens twice.
CREATE TABLE jira_files (
  link_id     BIGINT NOT NULL REFERENCES jira_links (id) ON DELETE CASCADE,
  direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  name        TEXT NOT NULL,
  jira_id     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, direction, name, jira_id)
);

-- Comments already dealt with: FlightDeck's own, and people's it has read.
CREATE TABLE jira_comments (
  comment_id  TEXT PRIMARY KEY,
  link_id     BIGINT NOT NULL REFERENCES jira_links (id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Whose Jira account is which FlightDeck seat. Only the super admin changes it: it decides who may approve from Jira.
CREATE TABLE jira_people (
  account_id    TEXT PRIMARY KEY CHECK (char_length(account_id) BETWEEN 1 AND 128),
  display_name  TEXT NOT NULL,
  user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  linked_by     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  linked_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per Jira project: when it was first joined, the last good pass, and whose turn it is to sync.
CREATE TABLE jira_sync (
  project_key   TEXT PRIMARY KEY,
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_ok_at    TIMESTAMPTZ,
  -- The last pass that also looked for deleted items.
  last_full_at  TIMESTAMPTZ,
  last_error    TEXT,
  last_error_at TIMESTAMPTZ,
  lease_token   TEXT,
  lease_until   TIMESTAMPTZ
);
