-- How TLE's applications look (npm run looks:push), so mockups on the live server start from the real screens.
-- Holds parts of in-house applications: no route may send it out, and it never goes into the public repository.
CREATE TABLE app_looks (
  app       TEXT PRIMARY KEY CHECK (app ~ '^[a-z0-9_-]{1,64}$'),
  -- The commit of the application's code it was taken from, and when.
  commit    TEXT NOT NULL,
  taken_at  TIMESTAMPTZ NOT NULL,
  body      JSONB NOT NULL,
  saved_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
