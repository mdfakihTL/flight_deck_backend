-- Where a project FlightDeck made runs: Vercel, or TLE's own AWS. Null: nobody was asked yet. The AWS DevOps agent
-- asks the tech lead once, and from then on every agent knows.

ALTER TABLE delivery_projects ADD COLUMN runs_on TEXT CHECK (runs_on IN ('vercel', 'aws'));
