-- Where a project's code lives. A new project gets a row when a person says "GitHub" or "in-house AWS"; its
-- repository is made later, when a developer starts the build. Every agent reads this record before every job.
CREATE TABLE delivery_projects (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name           TEXT NOT NULL UNIQUE CHECK (name ~ '^[a-z][a-z0-9-]{1,59}$'),
  about          TEXT NOT NULL DEFAULT '',
  home           TEXT NOT NULL CHECK (home IN ('github', 'aws')),
  -- owner/name on GitHub, the repository's name in CodeCommit. Empty until it is made.
  repo           TEXT,
  url            TEXT,
  base_branch    TEXT,
  -- Goes into the repository's description with the request: no other FlightDeck takes it for its own.
  tag            TEXT NOT NULL DEFAULT left(replace(gen_random_uuid()::text, '-', ''), 12),
  first_request  TEXT REFERENCES delivery_requests (id) ON DELETE SET NULL,
  chosen_by      TEXT NOT NULL,
  made_by        TEXT,
  made_at        TIMESTAMPTZ,
  -- Whether the team's own project memory (the code graph) has this project too, and when FlightDeck last looked.
  in_graph       BOOLEAN NOT NULL DEFAULT FALSE,
  graph_seen_at  TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((repo IS NULL) = (made_at IS NULL))
);

-- What happened to a project's code, in one line each: the memory the agents get of it.
CREATE TABLE delivery_project_notes (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  BIGINT NOT NULL REFERENCES delivery_projects (id) ON DELETE CASCADE,
  request_id  TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('chosen', 'made', 'pushed')),
  text        TEXT NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX delivery_project_notes_idx ON delivery_project_notes (project_id, id DESC);

ALTER TABLE delivery_requests ADD COLUMN project_id BIGINT REFERENCES delivery_projects (id) ON DELETE SET NULL;

-- The tools an agent used in a job, in order: name, what it asked for, whether it worked.
ALTER TABLE delivery_runs ADD COLUMN tools JSONB;
