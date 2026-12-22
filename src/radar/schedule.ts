import { istDayStartIso } from './automationsRepo.js';

/** When switched-on automations run by themselves: 7:00 AM IST, once a day, and at no other time. */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const RUN_HOUR_IST = 7;
/** Room for one slow start (a sleeping database, a restart). Past it, the day's run is skipped, never run late. */
const RUN_WINDOW_MS = 5 * MINUTE_MS;

export const SCHEDULE_TEXT = 'once a day at 7:00 AM IST';

const runTimeOn = (now: number): number => Date.parse(istDayStartIso(now)) + RUN_HOUR_IST * HOUR_MS;

/** Whether an automatic run may start now. */
export function inRunWindow(now: number): boolean {
  const at = runTimeOn(now);
  return now >= at && now < at + RUN_WINDOW_MS;
}

/** The next 7:00 AM IST after now. */
export function nextRunAt(now: number): number {
  const at = runTimeOn(now);
  return now < at ? at : at + DAY_MS;
}

/** The IST calendar day, eg 2026-12-23. */
export function istDay(now: number): string {
  // IST midnight is 18:30 UTC the day before: half a day later is the same date in UTC.
  return new Date(Date.parse(istDayStartIso(now)) + DAY_MS / 2).toISOString().slice(0, 10);
}
