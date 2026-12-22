-- App-wide switches. Only the super admin changes them (POST /api/admin/demo-data); every signed-in
-- account reads them with its sign-in. One row per switch, so a new switch is a new row here.

CREATE TABLE app_settings (
  id          TEXT PRIMARY KEY CHECK (id IN ('demo_data')),
  enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Off: FlightDeck shows real data only, until the super admin brings the made-up demo data back.
INSERT INTO app_settings (id) VALUES ('demo_data');
