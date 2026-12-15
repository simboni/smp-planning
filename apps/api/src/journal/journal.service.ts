import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import type { Role } from "@stackup/shared";
import { AccessService } from "../access/access.service";
import { AuditService } from "../audit/audit.service";
import { DbService } from "../db/db.service";
import { EventsService } from "../events/events.service";
import { insertNotification } from "../inbox/inbox.support";
import {
  BACKFILL_DAYS,
  ENERGIES,
  MAX_TEXT,
  MIN_MOOD_GROUP,
  REACTIONS,
  addDays,
  isValidTimeZone,
  isoWeekday,
  leaveDays,
  loadSettings,
  localNow,
  mondayOf,
  optionalText,
  requireDate,
  streak,
  type JournalSettings,
} from "./journal.support";

export interface UserRef {
  id: string;
  fullName: string;
  avatarUrl: string | null;
}

export interface LinkedTask {
  id: string;
  name: string;
  listId: string;
  listName: string;
  completed: boolean;
  kind: "done" | "planned";
}

export interface JournalEntry {
  id: string;
  user: UserRef;
  date: string;
  status: "draft" | "posted";
  done: string;
  plan: string;
  win: string;
  blockers: string;
  blocker: {
    open: boolean;
    raisedAt: string | null;
    resolvedAt: string | null;
    resolvedBy: UserRef | null;
    task: { id: string; name: string } | null;
    person: UserRef | null;
  } | null;
  /** Only for the author, or a manager when the author shares it. */
  mood: number | null;
  energy: string | null;
  moodShared: boolean;
  /** Only ever returned to the author. */
  privateNote?: string;
  tasks: LinkedTask[];
  comments: { id: string; user: UserRef; body: string; createdAt: string }[];
  reactions: { emoji: string; count: number; mine: boolean }[];
  /** Read-only context: time the author tracked that day. */
  trackedSeconds: number;
  postedAt: string | null;
  updatedAt: string;
  canResolveBlocker: boolean;
}

type Ctx = { workspaceId: string; userId: string; role: Role };

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

const isAdmin = (role: Role) => role === "owner" || role === "admin";

/**
 * Daily Journal (docs/journal.md). One entry per person per day: a shared
 * check-in (done · tomorrow's focus · blockers, linked to tasks) and a
 * private layer (mood and energy, private unless shared with managers, and a
 * private note only the author reads).
 *
 * Who reads a posted entry's shared part: the author; workspace admins and
 * owners; the author's department heads; and, when the workspace's
 * visibility is 'workspace', every non-guest member. Guests only see their own.
 * Linked tasks are filtered by the READER's space visibility, so a private
 * task's name never leaks through a journal.
 */
@Injectable()
export class JournalService {
  constructor(
    private readonly db: DbService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly events: EventsService,
  ) {}

  // --- visibility -------------------------------------------------------------

  /** Users whose department the viewer heads. */
  private async headedUserIds(client: PoolClient, viewerId: string): Promise<Set<string>> {
    const res = await client.query(
      `SELECT DISTINCT m.user_id FROM department_members h
         JOIN department_members m ON m.department_id = h.department_id
        WHERE h.user_id = $1 AND h.dept_role = 'head'`,
      [viewerId],
    );
    return new Set(res.rows.map((r) => r.user_id as string));
  }

  /** The people who hear about a blocker: department heads, else the admins. */
  private async managersOf(client: PoolClient, authorId: string): Promise<string[]> {
    const heads = await client.query(
      `SELECT DISTINCT h.user_id FROM department_members m
         JOIN department_members h ON h.department_id = m.department_id AND h.dept_role = 'head'
         JOIN memberships ms ON ms.user_id = h.user_id AND ms.status = 'active'
        WHERE m.user_id = $1 AND h.user_id <> $1`,
      [authorId],
    );
    if (heads.rows.length) return heads.rows.map((r) => r.user_id as string);
    const admins = await client.query(
      `SELECT user_id FROM memberships
        WHERE role IN ('owner', 'admin') AND status = 'active' AND user_id <> $1`,
      [authorId],
    );
    return admins.rows.map((r) => r.user_id as string);
  }

  private async viewerScope(client: PoolClient, ctx: Ctx, settings: JournalSettings) {
    const headed = await this.headedUserIds(client, ctx.userId);
    const everyone = isAdmin(ctx.role) || (settings.visibility === "workspace" && ctx.role !== "guest");
    return {
      canRead: (authorId: string) => authorId === ctx.userId || everyone || headed.has(authorId),
      /** May see a shared mood, and resolve blockers. */
      isManagerOf: (authorId: string) => isAdmin(ctx.role) || headed.has(authorId),
      readsOthers: everyone || headed.size > 0,
    };
  }

  // --- reading ----------------------------------------------------------------

  /** Load entries by id, shaped for this viewer. */
  private async hydrate(client: PoolClient, ctx: Ctx, ids: string[], settings: JournalSettings): Promise<JournalEntry[]> {
    if (!ids.length) return [];
    const scope = await this.viewerScope(client, ctx, settings);
    const visibleSpaces = await this.access.visibleSpaceIds(client, ctx.userId, ctx.role);
    const rows = await client.query(
      `SELECT e.*, e.entry_date::text AS day,
              u.full_name, u.avatar_url,
              bt.name AS bt_name, bl.space_id AS bt_space,
              bu.full_name AS bu_name, bu.avatar_url AS bu_avatar,
              ru.full_name AS ru_name, ru.avatar_url AS ru_avatar
         FROM journal_entries e
         JOIN users u ON u.id = e.user_id
         LEFT JOIN tasks bt ON bt.id = e.blocker_task_id
         LEFT JOIN lists bl ON bl.id = bt.list_id
         LEFT JOIN users bu ON bu.id = e.blocker_user_id
         LEFT JOIN users ru ON ru.id = e.blocker_resolved_by
        WHERE e.id = ANY($1::uuid[])
        ORDER BY e.entry_date DESC, u.full_name`,
      [ids],
    );
    const tasks = await client.query(
      `SELECT jt.entry_id, jt.kind, t.id, t.name, t.completed_at, l.id AS list_id, l.name AS list_name, l.space_id
         FROM journal_entry_tasks jt
         JOIN tasks t ON t.id = jt.task_id
         JOIN lists l ON l.id = t.list_id
        WHERE jt.entry_id = ANY($1::uuid[])
        ORDER BY jt.kind, jt.position`,
      [ids],
    );
    const comments = await client.query(
      `SELECT c.id, c.entry_id, c.body, c.created_at, u.id AS u_id, u.full_name, u.avatar_url
         FROM journal_comments c JOIN users u ON u.id = c.user_id
        WHERE c.entry_id = ANY($1::uuid[]) ORDER BY c.created_at`,
      [ids],
    );
    const reactions = await client.query(
      `SELECT entry_id, emoji, count(*)::int AS n, bool_or(user_id = $2) AS mine
         FROM journal_reactions WHERE entry_id = ANY($1::uuid[]) GROUP BY entry_id, emoji`,
      [ids, ctx.userId],
    );
    const tracked = await client.query(
      `SELECT e.id AS entry_id, COALESCE(SUM(t.duration_seconds), 0)::int AS secs
         FROM journal_entries e
         LEFT JOIN time_entries t ON t.user_id = e.user_id AND t.ended_at IS NOT NULL
          AND (t.started_at AT TIME ZONE $2)::date = e.entry_date
        WHERE e.id = ANY($1::uuid[]) GROUP BY e.id`,
      [ids, settings.timezone],
    );
    const trackedBy = new Map(tracked.rows.map((r) => [r.entry_id as string, r.secs as number]));
    const out: JournalEntry[] = [];
    for (const r of rows.rows) {
      const authorId = r.user_id as string;
      const own = authorId === ctx.userId;
      if (!own && (!scope.canRead(authorId) || r.status !== "posted")) continue;
      const manager = scope.isManagerOf(authorId);
      const showMood = own || (manager && (r.mood_shared as boolean));
      const raised = r.blocker_raised_at !== null;
      out.push({
        id: r.id,
        user: { id: authorId, fullName: r.full_name, avatarUrl: r.avatar_url ?? null },
        date: r.day,
        status: r.status,
        done: r.done,
        plan: r.plan,
        win: r.win,
        blockers: r.blockers,
        blocker: raised || r.blockers
          ? {
              open: raised && r.blocker_resolved_at === null,
              raisedAt: iso(r.blocker_raised_at),
              resolvedAt: iso(r.blocker_resolved_at),
              resolvedBy: r.blocker_resolved_by ? { id: r.blocker_resolved_by, fullName: r.ru_name, avatarUrl: r.ru_avatar ?? null } : null,
              task: r.blocker_task_id && visibleSpaces.has(r.bt_space) ? { id: r.blocker_task_id, name: r.bt_name } : null,
              person: r.blocker_user_id ? { id: r.blocker_user_id, fullName: r.bu_name, avatarUrl: r.bu_avatar ?? null } : null,
            }
          : null,
        mood: showMood ? (r.mood as number | null) : null,
        energy: showMood ? (r.energy as string | null) : null,
        moodShared: r.mood_shared,
        ...(own ? { privateNote: r.private_note as string } : {}),
        tasks: tasks.rows
          .filter((t) => t.entry_id === r.id && visibleSpaces.has(t.space_id))
          .map((t) => ({ id: t.id, name: t.name, listId: t.list_id, listName: t.list_name, completed: t.completed_at !== null, kind: t.kind })),
        comments: comments.rows
          .filter((c) => c.entry_id === r.id)
          .map((c) => ({ id: c.id, user: { id: c.u_id, fullName: c.full_name, avatarUrl: c.avatar_url ?? null }, body: c.body, createdAt: iso(c.created_at)! })),
        reactions: reactions.rows.filter((x) => x.entry_id === r.id).map((x) => ({ emoji: x.emoji, count: x.n, mine: x.mine })),
        trackedSeconds: trackedBy.get(r.id) ?? 0,
        postedAt: iso(r.posted_at),
        updatedAt: iso(r.updated_at)!,
        canResolveBlocker: raised && r.blocker_resolved_at === null && (own || manager || r.blocker_user_id === ctx.userId),
      });
    }
    return out;
  }

  /** Today's page: the caller's entry, suggestions from their work, streak. */
  async today(ctx: Ctx, dateRaw?: unknown) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const today = localNow(new Date(), settings.timezone).date;
      const date = dateRaw === undefined || dateRaw === "" ? today : requireDate(dateRaw);
      this.assertWritable(date, today);
      const own = await client.query(`SELECT id FROM journal_entries WHERE user_id = $1 AND entry_date = $2`, [ctx.userId, date]);
      const [entry] = await this.hydrate(client, ctx, own.rows.map((r) => r.id as string), settings);
      const suggestions = await this.suggestions(client, ctx, date, settings);
      const from = addDays(today, -400);
      const posted = await client.query(
        `SELECT entry_date::text AS d FROM journal_entries
          WHERE user_id = $1 AND status = 'posted' AND entry_date >= $2`,
        [ctx.userId, from],
      );
      const leave = await leaveDays(client, ctx.userId, from, today);
      return {
        date,
        today,
        isWorkday: settings.workdays.includes(isoWeekday(date)),
        onLeave: leave.has(date),
        entry: entry ?? null,
        suggestions,
        streak: streak(today, settings.workdays, new Set(posted.rows.map((r) => r.d as string)), leave),
        settings,
      };
    });
  }

  /**
   * Draft material from the author's own work that day (never posted by
   * itself): tasks completed, tasks with time tracked, and yesterday's
   * planned tasks that are still open (to carry over). Only tasks in spaces
   * the author can see.
   */
  private async suggestions(client: PoolClient, ctx: Ctx, date: string, settings: JournalSettings) {
    const visible = [...(await this.access.visibleSpaceIds(client, ctx.userId, ctx.role))];
    const tz = settings.timezone;
    const completed = await client.query(
      `SELECT t.id, t.name, l.name AS list_name FROM tasks t
         JOIN lists l ON l.id = t.list_id
        WHERE l.space_id = ANY($4::uuid[]) AND t.completed_at IS NOT NULL
          AND (t.completed_at AT TIME ZONE $3)::date = $2::date
          AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = $1)
        ORDER BY t.completed_at`,
      [ctx.userId, date, tz, visible],
    );
    const worked = await client.query(
      `SELECT t.id, t.name, l.name AS list_name, SUM(e.duration_seconds)::int AS secs
         FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN lists l ON l.id = t.list_id
        WHERE e.user_id = $1 AND e.ended_at IS NOT NULL AND l.space_id = ANY($4::uuid[])
          AND (e.started_at AT TIME ZONE $3)::date = $2::date
        GROUP BY t.id, t.name, l.name ORDER BY secs DESC`,
      [ctx.userId, date, tz, visible],
    );
    const carry = await client.query(
      `SELECT t.id, t.name, l.name AS list_name FROM journal_entries e
         JOIN journal_entry_tasks jt ON jt.entry_id = e.id AND jt.kind = 'planned'
         JOIN tasks t ON t.id = jt.task_id JOIN lists l ON l.id = t.list_id
        WHERE e.id = (SELECT id FROM journal_entries WHERE user_id = $1 AND status = 'posted'
                       AND entry_date < $2 ORDER BY entry_date DESC LIMIT 1)
          AND t.completed_at IS NULL AND l.space_id = ANY($3::uuid[])
        ORDER BY jt.position`,
      [ctx.userId, date, visible],
    );
    // The caller's open tasks: due soonest first, then the most recently touched.
    const dueSoon = await client.query(
      `SELECT t.id, t.name, l.name AS list_name FROM tasks t
         JOIN lists l ON l.id = t.list_id
        WHERE l.space_id = ANY($2::uuid[]) AND t.completed_at IS NULL AND NOT t.archived
          AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = $1)
        ORDER BY t.due_date NULLS LAST, t.updated_at DESC LIMIT 8`,
      [ctx.userId, visible],
    );
    const map = (r: Record<string, unknown>) => ({ id: r.id as string, name: r.name as string, listName: r.list_name as string });
    return {
      completed: completed.rows.map(map),
      worked: worked.rows.map((r) => ({ ...map(r), seconds: r.secs as number })),
      trackedSeconds: worked.rows.reduce((t, r) => t + (r.secs as number), 0),
      carryOver: carry.rows.map(map),
      dueSoon: dueSoon.rows.map(map),
    };
  }

  /** The caller's own entries, newest first (with private fields). */
  async mine(ctx: Ctx, fromRaw?: unknown, toRaw?: unknown) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const today = localNow(new Date(), settings.timezone).date;
      const to = toRaw ? requireDate(toRaw, "to") : today;
      const from = fromRaw ? requireDate(fromRaw, "from") : addDays(to, -30);
      const ids = await client.query(
        `SELECT id FROM journal_entries WHERE user_id = $1 AND entry_date BETWEEN $2 AND $3`,
        [ctx.userId, from, to],
      );
      return { from, to, entries: await this.hydrate(client, ctx, ids.rows.map((r) => r.id as string), settings) };
    });
  }

  /** One person's posted entries the caller may read. */
  async person(ctx: Ctx, authorId: string, fromRaw?: unknown, toRaw?: unknown) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const scope = await this.viewerScope(client, ctx, settings);
      if (!scope.canRead(authorId)) throw new ForbiddenException("You can't read this person's journal");
      const today = localNow(new Date(), settings.timezone).date;
      const to = toRaw ? requireDate(toRaw, "to") : today;
      const from = fromRaw ? requireDate(fromRaw, "from") : addDays(to, -30);
      const ids = await client.query(
        `SELECT id FROM journal_entries WHERE user_id = $1 AND entry_date BETWEEN $2 AND $3`,
        [authorId, from, to],
      );
      const user = await client.query(`SELECT id, full_name, avatar_url FROM users WHERE id = $1`, [authorId]);
      if (!user.rows[0]) throw new NotFoundException("Person not found");
      return {
        user: { id: authorId, fullName: user.rows[0].full_name, avatarUrl: user.rows[0].avatar_url ?? null },
        from,
        to,
        entries: await this.hydrate(client, ctx, ids.rows.map((r) => r.id as string), settings),
      };
    });
  }

  /**
   * The team for a day: everyone expected to write (active non-guests),
   * with their state, open blockers first, and the mood as an anonymous
   * aggregate only when enough people answered.
   */
  async team(ctx: Ctx, dateRaw?: unknown) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const scope = await this.viewerScope(client, ctx, settings);
      if (!scope.readsOthers) throw new ForbiddenException("Your journal is private to you here; team views are for admins and department heads.");
      const today = localNow(new Date(), settings.timezone).date;
      const date = dateRaw ? requireDate(dateRaw) : today;
      const members = await client.query(
        `SELECT u.id, u.full_name, u.avatar_url FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.status = 'active' AND m.role <> 'guest' ORDER BY u.full_name, u.id`,
      );
      const people = members.rows.filter((m) => scope.canRead(m.id as string));
      const ids = people.map((p) => p.id as string);
      const entries = await client.query(
        `SELECT id, user_id, status, mood FROM journal_entries WHERE entry_date = $1 AND user_id = ANY($2::uuid[])`,
        [date, ids],
      );
      const onLeave = await client.query(
        `SELECT DISTINCT user_id FROM leave_requests
          WHERE status = 'approved' AND $1::date BETWEEN start_date AND end_date AND user_id = ANY($2::uuid[])`,
        [date, ids],
      );
      const leaveSet = new Set(onLeave.rows.map((r) => r.user_id as string));
      const postedIds = entries.rows.filter((e) => e.status === "posted").map((e) => e.id as string);
      const hydrated = await this.hydrate(client, ctx, postedIds, settings);
      const byUser = new Map(hydrated.map((e) => [e.user.id, e]));
      // Yesterday's plan: how many of the planned tasks are now done.
      const plans = await client.query(
        `SELECT DISTINCT ON (e.user_id) e.user_id,
                count(jt.task_id) FILTER (WHERE jt.kind = 'planned')::int AS planned,
                count(jt.task_id) FILTER (WHERE jt.kind = 'planned' AND t.completed_at IS NOT NULL)::int AS done
           FROM journal_entries e
           LEFT JOIN journal_entry_tasks jt ON jt.entry_id = e.id
           LEFT JOIN tasks t ON t.id = jt.task_id
          WHERE e.status = 'posted' AND e.entry_date < $1 AND e.user_id = ANY($2::uuid[])
          GROUP BY e.user_id, e.entry_date ORDER BY e.user_id, e.entry_date DESC`,
        [date, ids],
      );
      const planBy = new Map(plans.rows.map((r) => [r.user_id as string, { planned: r.planned as number, done: r.done as number }]));
      const workday = settings.workdays.includes(isoWeekday(date));
      const rows = people.map((p) => {
        const id = p.id as string;
        const entry = byUser.get(id) ?? null;
        const state = entry ? "posted" : leaveSet.has(id) ? "on_leave" : !workday ? "off" : "missing";
        return {
          user: { id, fullName: p.full_name as string, avatarUrl: (p.avatar_url as string | null) ?? null },
          state,
          entry,
          blocked: !!entry?.blocker?.open,
          lastPlan: planBy.get(id) ?? null,
        };
      });
      rows.sort((a, b) => Number(b.blocked) - Number(a.blocked) || ["posted", "missing", "on_leave", "off"].indexOf(a.state) - ["posted", "missing", "on_leave", "off"].indexOf(b.state));
      const moods = entries.rows.filter((e) => e.status === "posted" && e.mood !== null).map((e) => e.mood as number);
      return {
        date,
        today,
        isWorkday: workday,
        counts: {
          expected: rows.filter((r) => r.state === "posted" || r.state === "missing").length,
          posted: rows.filter((r) => r.state === "posted").length,
          onLeave: rows.filter((r) => r.state === "on_leave").length,
          blocked: rows.filter((r) => r.blocked).length,
        },
        mood: moods.length >= MIN_MOOD_GROUP
          ? { responses: moods.length, average: Math.round((moods.reduce((a, b) => a + b, 0) / moods.length) * 10) / 10, distribution: [1, 2, 3, 4, 5].map((m) => moods.filter((x) => x === m).length) }
          : { responses: moods.length, average: null, distribution: null, minimum: MIN_MOOD_GROUP },
        rows,
      };
    });
  }

  /** Open blockers the caller can see, oldest first. */
  async openBlockers(ctx: Ctx) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const res = await client.query(
        `SELECT id FROM journal_entries
          WHERE status = 'posted' AND blocker_raised_at IS NOT NULL AND blocker_resolved_at IS NULL
          ORDER BY blocker_raised_at LIMIT 200`,
      );
      return { entries: await this.hydrate(client, ctx, res.rows.map((r) => r.id as string), settings) };
    });
  }

  /**
   * A week at a glance. For the caller: their own entries, wins, the tasks
   * they finished and their tracked hours by list (a ready brag-doc). For a
   * manager: each visible person's days posted and open blockers — never
   * hours or streaks ranked against each other.
   */
  async week(ctx: Ctx, weekStartRaw?: unknown) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const today = localNow(new Date(), settings.timezone).date;
      const weekStart = mondayOf(weekStartRaw ? requireDate(weekStartRaw, "weekStart") : today);
      const weekEnd = addDays(weekStart, 6);
      const ids = await client.query(
        `SELECT id FROM journal_entries WHERE user_id = $1 AND entry_date BETWEEN $2 AND $3`,
        [ctx.userId, weekStart, weekEnd],
      );
      const mineEntries = await this.hydrate(client, ctx, ids.rows.map((r) => r.id as string), settings);
      const visible = [...(await this.access.visibleSpaceIds(client, ctx.userId, ctx.role))];
      const finished = await client.query(
        `SELECT t.id, t.name, l.name AS list_name FROM tasks t JOIN lists l ON l.id = t.list_id
          WHERE l.space_id = ANY($4::uuid[]) AND t.completed_at IS NOT NULL
            AND (t.completed_at AT TIME ZONE $5)::date BETWEEN $2 AND $3
            AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = $1)
          ORDER BY t.completed_at`,
        [ctx.userId, weekStart, weekEnd, visible, settings.timezone],
      );
      const hours = await client.query(
        `SELECT l.name AS list_name, SUM(e.duration_seconds)::int AS secs
           FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN lists l ON l.id = t.list_id
          WHERE e.user_id = $1 AND e.ended_at IS NOT NULL AND l.space_id = ANY($4::uuid[])
            AND (e.started_at AT TIME ZONE $5)::date BETWEEN $2 AND $3
          GROUP BY l.name ORDER BY secs DESC`,
        [ctx.userId, weekStart, weekEnd, visible, settings.timezone],
      );
      const scope = await this.viewerScope(client, ctx, settings);
      let team: { user: UserRef; posted: number; expected: number; openBlockers: number }[] | null = null;
      if (scope.readsOthers) {
        const members = await client.query(
          `SELECT u.id, u.full_name, u.avatar_url FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.status = 'active' AND m.role <> 'guest' ORDER BY u.full_name, u.id`,
        );
        const people = members.rows.filter((m) => scope.canRead(m.id as string));
        const counts = await client.query(
          `SELECT user_id, count(*) FILTER (WHERE status = 'posted')::int AS posted,
                  count(*) FILTER (WHERE status = 'posted' AND blocker_raised_at IS NOT NULL AND blocker_resolved_at IS NULL)::int AS open
             FROM journal_entries WHERE entry_date BETWEEN $1 AND $2 GROUP BY user_id`,
          [weekStart, weekEnd],
        );
        const by = new Map(counts.rows.map((r) => [r.user_id as string, r]));
        const lastDay = weekEnd < today ? weekEnd : today;
        team = [];
        for (const p of people) {
          const leave = await leaveDays(client, p.id as string, weekStart, weekEnd);
          let expected = 0;
          for (let d = weekStart; d <= lastDay; d = addDays(d, 1)) {
            if (settings.workdays.includes(isoWeekday(d)) && !leave.has(d)) expected++;
          }
          const c = by.get(p.id as string);
          team.push({ user: { id: p.id, fullName: p.full_name, avatarUrl: p.avatar_url ?? null }, posted: c?.posted ?? 0, expected, openBlockers: c?.open ?? 0 });
        }
      }
      return {
        weekStart,
        weekEnd,
        mine: {
          entries: mineEntries,
          wins: mineEntries.filter((e) => e.win).map((e) => ({ date: e.date, win: e.win })),
          finishedTasks: finished.rows.map((r) => ({ id: r.id as string, name: r.name as string, listName: r.list_name as string })),
          hoursByList: hours.rows.map((r) => ({ listName: r.list_name as string, seconds: r.secs as number })),
          openBlockers: mineEntries.filter((e) => e.blocker?.open).length,
        },
        team,
      };
    });
  }

  // --- writing ----------------------------------------------------------------

  private assertWritable(date: string, today: string) {
    if (date > today) throw new BadRequestException("You can't write a journal for a future day.");
    if (date < addDays(today, -BACKFILL_DAYS)) throw new BadRequestException(`Entries can be written up to ${BACKFILL_DAYS} days back.`);
  }

  /** Create or update the caller's entry for a day; `post: true` shares it. */
  async save(
    ctx: Ctx,
    dateRaw: unknown,
    body: {
      done?: unknown;
      plan?: unknown;
      win?: unknown;
      blockers?: unknown;
      blockerTaskId?: unknown;
      blockerUserId?: unknown;
      mood?: unknown;
      energy?: unknown;
      moodShared?: unknown;
      privateNote?: unknown;
      doneTaskIds?: unknown;
      plannedTaskIds?: unknown;
      post?: unknown;
    },
  ) {
    const date = requireDate(dateRaw);
    const fields: Record<string, unknown> = {};
    for (const k of ["done", "plan", "win", "blockers"] as const) {
      const v = optionalText(body[k], k);
      if (v !== undefined) fields[k] = v;
    }
    const note = optionalText(body.privateNote, "privateNote");
    if (note !== undefined) fields.private_note = note;
    if (body.mood !== undefined) {
      if (body.mood !== null && !(Number.isInteger(body.mood) && (body.mood as number) >= 1 && (body.mood as number) <= 5)) throw new BadRequestException("mood must be 1 to 5");
      fields.mood = body.mood;
    }
    if (body.energy !== undefined) {
      if (body.energy !== null && !(ENERGIES as readonly unknown[]).includes(body.energy)) throw new BadRequestException("energy must be low, ok or high");
      fields.energy = body.energy;
    }
    if (body.moodShared !== undefined) {
      if (typeof body.moodShared !== "boolean") throw new BadRequestException("moodShared must be true or false");
      fields.mood_shared = body.moodShared;
    }
    const idList = (v: unknown, field: string): string[] | undefined => {
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string") || v.length > 20) throw new BadRequestException(`${field} must be a list of up to 20 task ids`);
      return [...new Set(v as string[])];
    };
    const doneIds = idList(body.doneTaskIds, "doneTaskIds");
    const plannedIds = idList(body.plannedTaskIds, "plannedTaskIds");
    if (plannedIds && plannedIds.length > 5) throw new BadRequestException("Pick at most 5 tasks for tomorrow's focus (1 to 3 works best).");
    const optionalId = (v: unknown, field: string): string | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null || v === "") return null;
      if (typeof v !== "string" || !/^[0-9a-f-]{36}$/i.test(v)) throw new BadRequestException(`${field} must be an id`);
      return v;
    };
    const blockerTaskId = optionalId(body.blockerTaskId, "blockerTaskId");
    const blockerUserId = optionalId(body.blockerUserId, "blockerUserId");
    const post = body.post === true;

    const notify: string[] = [];
    const result = await this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const today = localNow(new Date(), settings.timezone).date;
      this.assertWritable(date, today);
      const visible = await this.access.visibleSpaceIds(client, ctx.userId, ctx.role);
      const checkTasks = async (ids: string[]) => {
        if (!ids.length) return;
        const res = await client.query(`SELECT t.id, l.space_id FROM tasks t JOIN lists l ON l.id = t.list_id WHERE t.id = ANY($1::uuid[])`, [ids]);
        if (res.rows.length !== ids.length || res.rows.some((r) => !visible.has(r.space_id))) throw new BadRequestException("One of the linked tasks was not found.");
      };
      await checkTasks([...(doneIds ?? []), ...(plannedIds ?? []), ...(blockerTaskId ? [blockerTaskId] : [])]);
      if (blockerUserId) {
        const m = await client.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND status = 'active'`, [blockerUserId]);
        if (!m.rows[0]) throw new BadRequestException("The person you named is not in this workspace.");
        fields.blocker_user_id = blockerUserId;
      } else if (blockerUserId === null) fields.blocker_user_id = null;
      if (blockerTaskId !== undefined) fields.blocker_task_id = blockerTaskId;

      const existing = await client.query(
        `SELECT * FROM journal_entries WHERE user_id = $1 AND entry_date = $2 FOR UPDATE`,
        [ctx.userId, date],
      );
      let row = existing.rows[0];
      if (!row) {
        const ins = await client.query(
          `INSERT INTO journal_entries (workspace_id, user_id, entry_date) VALUES ($1, $2, $3) RETURNING *`,
          [ctx.workspaceId, ctx.userId, date],
        );
        row = ins.rows[0];
      }
      const next = { ...row, ...fields };
      if (post || row.status === "posted") {
        if (!String(next.done).trim() && !String(next.plan).trim() && !String(next.blockers).trim() && !(doneIds ?? []).length) {
          throw new BadRequestException("Write at least one line about what you got done, your focus, or a blocker.");
        }
      }
      const becomingPosted = post && row.status !== "posted";
      if (becomingPosted) {
        fields.status = "posted";
        fields.posted_at = new Date();
      }
      // Blockers: raised once when the posted entry first carries one; an
      // emptied blocker counts as resolved by the author.
      const isPosted = becomingPosted || row.status === "posted";
      const hasBlocker = String(next.blockers).trim().length > 0;
      if (isPosted && hasBlocker && !row.blocker_raised_at) {
        fields.blocker_raised_at = new Date();
        fields.blocker_resolved_at = null;
        fields.blocker_resolved_by = null;
        notify.push(...(await this.managersOf(client, ctx.userId)));
        if (next.blocker_user_id && next.blocker_user_id !== ctx.userId) notify.push(next.blocker_user_id as string);
      } else if (!hasBlocker && row.blocker_raised_at && !row.blocker_resolved_at) {
        fields.blocker_resolved_at = new Date();
        fields.blocker_resolved_by = ctx.userId;
      }
      const keys = Object.keys(fields);
      if (keys.length) {
        await client.query(
          `UPDATE journal_entries SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`,
          [row.id, ...keys.map((k) => fields[k])],
        );
      }
      const setLinks = async (kind: "done" | "planned", ids: string[] | undefined) => {
        if (ids === undefined) return;
        await client.query(`DELETE FROM journal_entry_tasks WHERE entry_id = $1 AND kind = $2`, [row.id, kind]);
        for (const [i, id] of ids.entries()) {
          await client.query(
            `INSERT INTO journal_entry_tasks (workspace_id, entry_id, task_id, kind, position) VALUES ($1, $2, $3, $4, $5)`,
            [ctx.workspaceId, row.id, id, kind, i],
          );
        }
      };
      await setLinks("done", doneIds);
      await setLinks("planned", plannedIds);
      const recipients = [...new Set(notify)].filter((u) => u !== ctx.userId);
      if (recipients.length) {
        const me = await client.query(`SELECT full_name FROM users WHERE id = $1`, [ctx.userId]);
        const text = String(next.blockers).trim().replace(/\s+/g, " ");
        for (const u of recipients) {
          await insertNotification(client, {
            workspaceId: ctx.workspaceId,
            userId: u,
            kind: "journal",
            actorUserId: ctx.userId,
            taskId: (next.blocker_task_id as string | null) ?? null,
            message: `${me.rows[0]?.full_name ?? "Someone"} is blocked: ${text.length > 140 ? `${text.slice(0, 137)}…` : text}`,
          });
        }
      }
      if (becomingPosted || fields.blocker_raised_at) {
        await this.audit.record(client, {
          workspaceId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: becomingPosted ? "journal.posted" : "journal.blocker_raised",
          entity: "journal_entry",
          entityId: row.id,
          data: { date, blocker: !!fields.blocker_raised_at },
        });
      }
      const [entry] = await this.hydrate(client, ctx, [row.id], settings);
      return { entry, recipients };
    });
    this.events.publish(ctx.workspaceId, { type: "journal.changed", payload: { userId: ctx.userId, date } });
    for (const u of result.recipients) this.events.publish(ctx.workspaceId, { type: "notification.new", payload: { userId: u } });
    return { entry: result.entry };
  }

  async remove(ctx: Ctx, dateRaw: unknown) {
    const date = requireDate(dateRaw);
    await this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const res = await client.query(`DELETE FROM journal_entries WHERE user_id = $1 AND entry_date = $2 RETURNING id`, [ctx.userId, date]);
      if (!res.rows[0]) throw new NotFoundException("No entry for that day");
      await this.audit.record(client, { workspaceId: ctx.workspaceId, actorUserId: ctx.userId, action: "journal.deleted", entity: "journal_entry", entityId: res.rows[0].id, data: { date } });
    });
    this.events.publish(ctx.workspaceId, { type: "journal.changed", payload: { userId: ctx.userId, date } });
  }

  /** Close a blocker: the author, their managers, or the person it named. */
  async resolveBlocker(ctx: Ctx, entryId: string) {
    let authorId = "";
    await this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const res = await client.query(`SELECT *, entry_date::text AS day FROM journal_entries WHERE id = $1 FOR UPDATE`, [entryId]);
      const e = res.rows[0];
      if (!e || e.status !== "posted") throw new NotFoundException("Entry not found");
      const scope = await this.viewerScope(client, ctx, settings);
      const allowed = e.user_id === ctx.userId || scope.isManagerOf(e.user_id) || e.blocker_user_id === ctx.userId;
      if (!allowed) throw new ForbiddenException("Only the author, their managers or the person named can resolve this blocker");
      if (!e.blocker_raised_at || e.blocker_resolved_at) throw new BadRequestException("This blocker is not open");
      await client.query(`UPDATE journal_entries SET blocker_resolved_at = now(), blocker_resolved_by = $2, updated_at = now() WHERE id = $1`, [entryId, ctx.userId]);
      authorId = e.user_id;
      if (e.user_id !== ctx.userId) {
        await insertNotification(client, { workspaceId: ctx.workspaceId, userId: e.user_id, kind: "journal", actorUserId: ctx.userId, message: `marked your blocker from ${e.day as string} as resolved` });
      }
      await this.audit.record(client, { workspaceId: ctx.workspaceId, actorUserId: ctx.userId, action: "journal.blocker_resolved", entity: "journal_entry", entityId: entryId, data: {} });
    });
    this.events.publish(ctx.workspaceId, { type: "journal.changed", payload: { userId: authorId } });
    if (authorId !== ctx.userId) this.events.publish(ctx.workspaceId, { type: "notification.new", payload: { userId: authorId } });
  }

  /** Anyone who can read an entry can comment; the author hears about it. */
  async comment(ctx: Ctx, entryId: string, bodyRaw: unknown) {
    if (typeof bodyRaw !== "string" || !bodyRaw.trim()) throw new BadRequestException("Write a comment");
    const body = bodyRaw.trim();
    if (body.length > MAX_TEXT) throw new BadRequestException("Comment is too long");
    let authorId = "";
    const comment = await this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      const e = await this.readable(client, ctx, entryId, settings);
      authorId = e.user_id;
      const res = await client.query(
        `INSERT INTO journal_comments (workspace_id, entry_id, user_id, body) VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
        [ctx.workspaceId, entryId, ctx.userId, body],
      );
      if (e.user_id !== ctx.userId) {
        await insertNotification(client, {
          workspaceId: ctx.workspaceId,
          userId: e.user_id,
          kind: "journal",
          actorUserId: ctx.userId,
          message: `commented on your journal: ${body.length > 120 ? `${body.slice(0, 117)}…` : body}`,
        });
      }
      return { id: res.rows[0].id as string, body, createdAt: iso(res.rows[0].created_at)! };
    });
    this.events.publish(ctx.workspaceId, { type: "journal.changed", payload: { userId: authorId } });
    if (authorId !== ctx.userId) this.events.publish(ctx.workspaceId, { type: "notification.new", payload: { userId: authorId } });
    return { comment };
  }

  async deleteComment(ctx: Ctx, commentId: string) {
    await this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const res = await client.query(`SELECT user_id FROM journal_comments WHERE id = $1`, [commentId]);
      if (!res.rows[0]) throw new NotFoundException("Comment not found");
      if (res.rows[0].user_id !== ctx.userId && !isAdmin(ctx.role)) throw new ForbiddenException("Only the writer or an admin can delete a comment");
      await client.query(`DELETE FROM journal_comments WHERE id = $1`, [commentId]);
    });
    this.events.publish(ctx.workspaceId, { type: "journal.changed", payload: {} });
  }

  /** Toggle a reaction (no notification: kudos, not noise). */
  async react(ctx: Ctx, entryId: string, emoji: unknown) {
    if (!(REACTIONS as readonly unknown[]).includes(emoji)) throw new BadRequestException(`emoji must be one of ${REACTIONS.join(" ")}`);
    await this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const settings = await loadSettings(client);
      await this.readable(client, ctx, entryId, settings);
      const del = await client.query(`DELETE FROM journal_reactions WHERE entry_id = $1 AND user_id = $2 AND emoji = $3 RETURNING 1`, [entryId, ctx.userId, emoji]);
      if (!del.rows[0]) {
        await client.query(`INSERT INTO journal_reactions (workspace_id, entry_id, user_id, emoji) VALUES ($1, $2, $3, $4)`, [ctx.workspaceId, entryId, ctx.userId, emoji]);
      }
    });
    this.events.publish(ctx.workspaceId, { type: "journal.changed", payload: {} });
  }

  private async readable(client: PoolClient, ctx: Ctx, entryId: string, settings: JournalSettings) {
    const res = await client.query(`SELECT id, user_id, status FROM journal_entries WHERE id = $1`, [entryId]);
    const e = res.rows[0];
    const scope = await this.viewerScope(client, ctx, settings);
    if (!e || (e.user_id !== ctx.userId && (e.status !== "posted" || !scope.canRead(e.user_id)))) throw new NotFoundException("Entry not found");
    return e;
  }

  // --- settings ---------------------------------------------------------------

  async getSettings(ctx: Ctx) {
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, (client) => loadSettings(client));
  }

  async updateSettings(ctx: Ctx, body: Partial<Record<keyof JournalSettings, unknown>>) {
    if (!isAdmin(ctx.role)) throw new ForbiddenException("Only admins can change journal settings");
    return this.db.withWorkspace(ctx.workspaceId, ctx.userId, async (client) => {
      const s = { ...(await loadSettings(client)) };
      if (body.visibility !== undefined) {
        if (body.visibility !== "workspace" && body.visibility !== "managers") throw new BadRequestException("visibility must be workspace or managers");
        s.visibility = body.visibility;
      }
      if (body.reminderTime !== undefined) {
        if (typeof body.reminderTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.reminderTime)) throw new BadRequestException("reminderTime must be HH:MM");
        s.reminderTime = body.reminderTime;
      }
      if (body.reminders !== undefined) {
        if (typeof body.reminders !== "boolean") throw new BadRequestException("reminders must be true or false");
        s.reminders = body.reminders;
      }
      if (body.timezone !== undefined) {
        if (!isValidTimeZone(body.timezone)) throw new BadRequestException("timezone must be a time zone like Africa/Nairobi");
        s.timezone = body.timezone;
      }
      if (body.workdays !== undefined) {
        const w = body.workdays;
        if (!Array.isArray(w) || !w.length || w.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw new BadRequestException("workdays must list days 1 (Monday) to 7 (Sunday)");
        s.workdays = [...new Set(w as number[])].sort();
      }
      await client.query(
        `INSERT INTO journal_settings (workspace_id, visibility, reminder_time, reminders, timezone, workdays, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (workspace_id) DO UPDATE SET visibility = $2, reminder_time = $3, reminders = $4,
           timezone = $5, workdays = $6, updated_by = $7, updated_at = now()`,
        [ctx.workspaceId, s.visibility, s.reminderTime, s.reminders, s.timezone, s.workdays, ctx.userId],
      );
      await this.audit.record(client, { workspaceId: ctx.workspaceId, actorUserId: ctx.userId, action: "journal.settings_updated", entity: "journal_settings", entityId: ctx.workspaceId, data: { ...s } });
      return s;
    });
  }
}
