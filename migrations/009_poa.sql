-- Was 008_poa.sql before the Architecture Agent took 008; IF NOT EXISTS so a database that ran it under the old name is fine.
-- Requests people raised to POA from FlightDeck. POA (through its agent in Open WebUI) holds the request
-- itself; FlightDeck keeps who asked, so it can show each person their own requests and check who may
-- decide what, plus the last status it saw, so the list needs no AI call.

CREATE TABLE IF NOT EXISTS poa_requests (
  request_id   TEXT PRIMARY KEY CHECK (request_id ~ '^RUN-[A-Z0-9]{4,16}$'),
  title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  asked_by     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  asked_by_name TEXT NOT NULL CHECK (length(asked_by_name) BETWEEN 1 AND 120),
  status       TEXT NOT NULL DEFAULT '' CHECK (length(status) <= 60),
  stage        TEXT NOT NULL DEFAULT '' CHECK (length(stage) <= 120),
  summary      TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
  needs_people BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  seen_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS poa_requests_asked_by_idx ON poa_requests (asked_by);
CREATE INDEX IF NOT EXISTS poa_requests_created_idx ON poa_requests (created_at DESC);
