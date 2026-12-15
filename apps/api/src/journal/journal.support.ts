import { BadRequestException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { insertNotification } from "../inbox/inbox.support";

/**
 * Daily Journal helpers (docs/journal.md). Dates are plain `YYYY-MM-DD`
 * strings in the WORKSPACE's time zone (journal_settings.timezone), so "today"
 * means the same day for everyone in the workspace, wherever the server runs.
 */

export const MOODS = [1, 2, 3, 4, 5] as const;
export const MOOD_LABELS = ["Awful", "Rough", "Okay", "Good", "Great"] as const;
export const ENERGIES = ["low", "ok", "high"] as const;
export const REACTIONS = ["👍", "🎉", "❤️", "💡", "🙌"] as const;
/** Entries can be written or repaired for today and the 7 days before it. */
export const BACKFILL_DAYS = 7;
/** Free-text fields: enough for a real day, short enough to stay a check-in. */
export const MAX_TEXT = 4000;
/** Mood is only shown to a team as an anonymous aggregate of at least this many answers. */
export const MIN_MOOD_GROUP = 5;

export interface JournalSettings {
  visibility: "workspace" | "managers";
  reminderTime: string;
  reminders: boolean;
  timezone: string;
  workdays: number[];
}

export const DEFAULT_SETTINGS: JournalSettings = {
  visibility: "workspace",
  reminderTime: "16:30",
  reminders: true,
  timezone: "Africa/Nairobi",
  workdays: [1, 2, 3, 4, 5],
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The calendar date and HH:MM of an instant in a time zone. */
export function localNow(now: Date, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday of a date: 1 = Monday … 7 = Sunday. */
export function isoWeekday(day: string): number {
  const w = new Date(`${day}T00:00:00Z`).getUTCDay();
  return w === 0 ? 7 : w;
}

export function mondayOf(day: string): string {
  return addDays(day, 1 - isoWeekday(day));
}

/** A well-formed real date. */
export function requireDate(v: unknown, field = "date"): string {
  if (typeof v !== "string" || !DATE_RE.test(v)) {
    throw new BadRequestException(`${field} must be a YYYY-MM-DD date`);
  }
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw new BadRequestException(`${field} must be a valid date`);
  }
  return v;
}

export function optionalText(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (v === null) return "";
  if (typeof v !== "string") throw new BadRequestException(`${field} must be text`);
  const t = v.trim();
  if (t.length > MAX_TEXT) throw new BadRequestException(`${field} is too long (max ${MAX_TEXT} characters)`);
  return t;
}

/**
 * Personal streak: consecutive expected workdays with a posted entry, counting
 * back from today. Today does not break it while it is still unwritten, and
 * days on leave or outside the workdays are skipped. `posted` and `leave` are
 * sets of YYYY-MM-DD dates.
 */
export function streak(today: string, workdays: number[], posted: Set<string>, leave: Set<string>, maxDays = 400): number {
  let count = 0;
  for (let i = 0; i < maxDays; i++) {
    const day = addDays(today, -i);
    if (posted.has(day)) {
      count++;
      continue;
    }
    if (!workdays.includes(isoWeekday(day)) || leave.has(day)) continue;
    if (i === 0) continue; // today is still open
    break;
  }
  return count;
}

/** Days in [from, to] the person was on approved leave. */
export async function leaveDays(client: PoolClient, userId: string, from: string, to: string): Promise<Set<string>> {
  return (await leaveDaysByUser(client, [userId], from, to)).get(userId) ?? new Set();
}

/** leaveDays for many people in one query: user id → set of YYYY-MM-DD dates. */
export async function leaveDaysByUser(client: PoolClient, userIds: string[], from: string, to: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!userIds.length) return out;
  const res = await client.query(
    `SELECT user_id, start_date::text AS s, end_date::text AS e FROM leave_requests
      WHERE user_id = ANY($1::uuid[]) AND status = 'approved' AND end_date >= $2::date AND start_date <= $3::date`,
    [userIds, from, to],
  );
  for (const r of res.rows) {
    const set = out.get(r.user_id as string) ?? new Set<string>();
    out.set(r.user_id as string, set);
    for (let d = (r.s as string) < from ? from : (r.s as string); d <= (r.e as string) && d <= to; d = addDays(d, 1)) set.add(d);
  }
  return out;
}

export async function loadSettings(client: PoolClient): Promise<JournalSettings> {
  const res = await client.query(
    `SELECT visibility, reminder_time, reminders, timezone, workdays FROM journal_settings LIMIT 1`,
  );
  const r = res.rows[0];
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    visibility: r.visibility,
    reminderTime: r.reminder_time,
    reminders: r.reminders,
    timezone: isValidTimeZone(r.timezone) ? r.timezone : DEFAULT_SETTINGS.timezone,
    workdays: (r.workdays as number[]).map(Number),
  };
}

/**
 * The end-of-day reminder, surfaced lazily when the person opens their inbox
 * (like due task reminders): once a day, after the reminder time, on a
 * workday, when they are not on leave and have not posted today. Returns true
 * when a notification was added. Runs on the caller's withWorkspace client.
 */
export async function surfaceJournalNudge(
  client: PoolClient,
  workspaceId: string,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  // The app shell polls the inbox, so this runs on every poll: exit on the
  // cheapest checks first (settings, then one combined lookup), and only
  // write when a reminder is actually due.
  const s = await loadSettings(client);
  if (!s.reminders) return false;
  const { date, time } = localNow(now, s.timezone);
  if (time < s.reminderTime || !s.workdays.includes(isoWeekday(date))) return false;
  const state = await client.query(
    `SELECT EXISTS (SELECT 1 FROM journal_nudges WHERE user_id = $1 AND day = $2::date) AS nudged,
            (SELECT role FROM memberships WHERE workspace_id = $3 AND user_id = $1 AND status = 'active') AS role,
            EXISTS (SELECT 1 FROM journal_entries WHERE user_id = $1 AND entry_date = $2::date AND status = 'posted') AS posted,
            EXISTS (SELECT 1 FROM leave_requests WHERE user_id = $1 AND status = 'approved'
                     AND start_date <= $2::date AND end_date >= $2::date) AS on_leave`,
    [userId, date, workspaceId],
  );
  const st = state.rows[0];
  // memberships is filtered by workspace_id explicitly: its RLS policy also
  // admits the caller's own rows in OTHER workspaces (the workspace picker).
  if (st.nudged || !st.role || st.role === "guest" || st.posted || st.on_leave) return false;
  const claimed = await client.query(
    `INSERT INTO journal_nudges (workspace_id, user_id, day) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING day`,
    [workspaceId, userId, date],
  );
  if (!claimed.rows[0]) return false;
  await insertNotification(client, {
    workspaceId,
    userId,
    kind: "journal",
    message: "Time for today's journal: what got done, tomorrow's focus, anything blocking you. Two minutes.",
  });
  return true;
}
