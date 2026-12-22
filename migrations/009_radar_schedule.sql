-- The Radar's daily run happens at 7:00 AM IST or not at all. The server's own timer starts it, and a
-- wake-up call can land in the same minute (or a second server during a deploy), so each day's run is
-- claimed here first: whoever sets the day runs it, everyone else finds it taken.

ALTER TABLE radar_automations
  -- The last IST day whose 7:00 AM run was decided, for switched-on and switched-off automations alike:
  -- one switched on at 7:02 AM waits for tomorrow.
  ADD COLUMN schedule_day DATE;
