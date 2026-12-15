# Daily Journal

An end-of-day check-in for every member: what got done, tomorrow's focus, and anything
blocking them. It takes about two minutes, and most of it is filled in from the work StackUp
already knows about.

## Why this model

We compared the main async check-in and journaling tools: Geekbot, Range, Steady (Status Hero),
DailyBot, Basecamp Automatic Check-ins, 15Five, Linear updates, ClickUp AI StandUp, Day One,
Daylio, the Five Minute Journal, Cal Newport's shutdown ritual, Bullet Journal migration and
brag documents. We also looked at the research behind them:
- **Amabile & Kramer:** progress on meaningful work drives motivation, and setbacks weigh 2–3×.
- **Di Stefano et al.:** reflecting on work improved performance by 22.8%.
- **Silverman & Barasch:** a broken streak lowers motivation, and a chance to repair it helps.
- **APA:** people who know they are monitored feel more stress.

The model we adopted takes the best of each:

| From | What we took |
|---|---|
| Geekbot / Steady / Range | Three short questions (done · next · blockers) and an optional mood |
| Range / Steady / ClickUp | Draft suggestions from real work: tasks finished, time tracked, open tasks |
| Bullet Journal | Unfinished focus tasks carry over to the next day |
| 15Five / Range flags | Blockers raised to the manager and kept open until resolved |
| Daylio / 15Five Pulse | 5-point mood (Awful → Great) plus energy, private by default |
| Basecamp | End-of-day reminder in the workspace's time zone; comments and reactions |
| Brag documents / weekly reviews | A weekly rollup (wins, finished tasks, time by list) the person can copy |
| Streak research | Personal streaks only, counted in workdays, with leave skipped and 7 days to fill in a missed day |

What we deliberately avoid:
- More than 3 core questions.
- Making mood required, or showing anyone's mood to the team.
- Ranking people by hours or streaks.
- Posting anything on a person's behalf.
- Reminding people more than once a day.

## What a person sees (Journal → Today)

1. **What did you get done?** Tap suggestions to link them: tasks you finished today and tasks
   you tracked time on (with the time). Then add your own words.
2. **What's your focus for tomorrow?** Pick 1–3 tasks. Yesterday's unfinished focus and your
   open tasks are suggested.
3. **Anything blocking you?** This is optional. You can name a person who can help and the task
   that is blocked.
4. **A win or something you learned.** Optional, and prompted on Fridays.
5. **Just for you:**
   - mood and energy, private unless you choose "share with my managers";
   - a private note that nobody else ever reads.

**Save draft** keeps it to yourself. **Post** shares it. You can write or repair the past 7 days.

## Who reads what

| | Author | Their department head(s) and admins | Other members | Guests |
|---|---|---|---|---|
| Done / next / blockers / win (posted) | ✓ | ✓ | ✓ if Settings say "Everyone" | – |
| Drafts | ✓ | – | – | – |
| Mood and energy | ✓ | ✓ only if the author shares it | – | – |
| Private note | ✓ | – | – | – |

- **Team mood:** teams see only an anonymous average, and only when at least 5 people answered.
- **Linked tasks:** these are filtered by each reader's own space access, so a private task's name
  never leaks through a journal.

## How it connects to the rest of StackUp

| Module | Connection |
|---|---|
| Tasks | Suggestions come from tasks completed or assigned; linked tasks open the task |
| Time tracking | Today's tracked time is shown read-only and drives suggestions; the weekly rollup shows time by list |
| Leave | Days on approved leave are never "missing" and don't break streaks |
| Departments | Department heads read and resolve their members' blockers; with no head, the workspace admins get blockers instead |
| Inbox and push | Blockers, comments and resolved blockers arrive as notifications; a once-a-day reminder after the reminder time |
| Home | "Today's journal" card with your streak |
| Command palette | Type "journal" |
| Realtime | `journal.changed` refreshes open pages |
| Audit log | Posting, raising and resolving blockers, deleting, and settings changes |

## Settings (admins)

- **Who reads check-ins:** everyone (not guests), or only admins and department heads.
- **Reminder:** the reminder time (default 16:30), the time zone (default Africa/Nairobi), and
  reminders on or off.
- **Workdays:** the days a check-in is expected (default Monday–Friday).

## Technical notes

- **Migration:** `db/migrations/0047_journal.sql` adds `journal_settings`, `journal_entries`,
  `journal_entry_tasks`, `journal_comments`, `journal_reactions` and `journal_nudges`. Every table
  has `FORCE ROW LEVEL SECURITY` with the standard tenant policy. Deploys apply it automatically.
- **API:** `apps/api/src/journal/` under `/journal/*`. The reminder is surfaced by
  `surfaceJournalNudge()` when the inbox is listed, so there is no new background job.
- **Web:** `apps/web/app/(app)/journal/page.tsx` and `components/JournalHomeCard.tsx`.
- **Indexes:** `db/migrations/0048_journal_indexes.sql` adds `tasks (workspace_id, completed_at)`
  for the "finished today / this week" lookups.
- **Performance notes:** under `FORCE ROW LEVEL SECURITY`, a non-leakproof qual such as
  `(col AT TIME ZONE tz)::date = day` can never be an index condition. The journal therefore
  computes each local day's UTC bounds first (a `MATERIALIZED` CTE) and compares the raw
  timestamp with them. The team view finds each person's last plan with one index probe per
  person, the week view loads everyone's leave in one query, and the inbox nudge checks the
  settings first and everything else in one combined lookup, so a poll before the reminder
  time costs one query and a poll after it two.
- **Memberships:** the `memberships` RLS policy also admits the caller's own rows in their other
  workspaces (for the workspace picker), so every journal query on it filters `workspace_id`
  explicitly.
- **Realtime:** `journal.changed` carries the entry author's `userId`; Home and the Today tab only
  reload for the caller's own entry, and the app shell only refetches the inbox for the
  caller's own `notification.new`.
- **Tests:** `apps/api/test/journal.e2e-spec.ts` covers privacy, task filtering, blockers,
  reminders, comments, the week rollup and streaks. `apps/api/test/journal-hardening.e2e-spec.ts`
  covers concurrent saves, time-zone boundaries, workdays and leave, suspended members and
  guests, deleted tasks, comment permissions, cross-workspace isolation, the blocker lifecycle
  and input validation.
