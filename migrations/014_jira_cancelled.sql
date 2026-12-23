-- A cancelled request's items go to the board's Cancelled column, where it has one, instead of Done.
-- Whether the move that FlightDeck noted (moving_to) aims there. Without it, its own move whose answer was lost
-- would look like a person dropping a story.
ALTER TABLE jira_links ADD COLUMN moving_cancelled BOOLEAN NOT NULL DEFAULT FALSE;

-- Requests cancelled before this are looked at once more, so their items move over too.
UPDATE delivery_requests SET jira_dirty = TRUE, jira_changes = jira_changes + 1 WHERE stage = 'cancelled';
