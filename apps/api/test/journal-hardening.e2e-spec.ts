import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { addDays, isoWeekday, localNow } from "../src/journal/journal.support";

/**
 * Daily Journal edge cases (docs/journal.md): concurrent saves, time-zone
 * boundaries, workdays and leave, suspended members and guests, deleted
 * tasks, comment permissions, cross-workspace isolation, blocker lifecycle
 * and settings validation.
 */

let app: INestApplication;
let http: ReturnType<typeof request>;
// Schema owner (BYPASSRLS): only for arranging exact timestamps and bulk rows.
const admin = new Pool({ connectionString: "postgres://stackup_migrator:migrator_dev_pw@localhost:5432/stackup_test" });
// Runtime role: RLS applies, used to prove tenant isolation at the database.
const appRole = new Pool({ connectionString: "postgres://stackup_app:app_dev_pw@localhost:5432/stackup_test" });

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  http = request(app.getHttpServer());
});

afterAll(async () => {
  await app.close();
  await admin.end();
  await appRole.end();
});

const uniqueEmail = () => `u${Date.now()}${Math.floor(Math.random() * 1e6)}@t.test`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const NAIROBI = "Africa/Nairobi";
const TODAY = (tz = NAIROBI) => localNow(new Date(), tz).date;

type Person = { email: string; identityToken: string; userId: string; accessToken: string };

async function signup() {
  const email = uniqueEmail();
  const res = await http.post("/auth/signup").send({ email, fullName: `User ${email.slice(1, 6)}`, password: "password123" }).expect(201);
  return { email, identityToken: res.body.identityToken as string, userId: res.body.user.id as string };
}

async function tokenFor(identityToken: string, workspaceId: string) {
  return (await http.post(`/workspaces/${workspaceId}/token`).set(auth(identityToken)).expect(200)).body.accessToken as string;
}

async function ownerWorkspace(): Promise<Person & { workspaceId: string }> {
  const owner = await signup();
  const created = await http.post("/workspaces").set(auth(owner.identityToken)).send({ name: "Journal WS" }).expect(201);
  const workspaceId = created.body.workspace.id as string;
  return { ...owner, workspaceId, accessToken: await tokenFor(owner.identityToken, workspaceId) };
}

async function join(ownerToken: string, workspaceId: string, user: { email: string; identityToken: string; userId: string }, role: "member" | "admin" | "guest" = "member"): Promise<Person> {
  await http.post("/workspaces/current/members").set(auth(ownerToken)).send({ email: user.email, role }).expect(201);
  return { ...user, accessToken: await tokenFor(user.identityToken, workspaceId) };
}

async function memberOf(ownerToken: string, workspaceId: string, role: "member" | "admin" | "guest" = "member") {
  return join(ownerToken, workspaceId, await signup(), role);
}

async function spaceAndList(token: string) {
  const space = (await http.post("/spaces").set(auth(token)).send({ name: "Space" }).expect(201)).body.space;
  const list = (await http.post(`/spaces/${space.id}/lists`).set(auth(token)).send({ name: "List" }).expect(201)).body.list;
  return { space, list };
}

async function task(token: string, listId: string, name: string, assignee?: string) {
  const t = (await http.post(`/lists/${listId}/tasks`).set(auth(token)).send({ name }).expect(201)).body.task;
  if (assignee) await http.post(`/tasks/${t.id}/assignees`).set(auth(token)).send({ userId: assignee }).expect(201);
  return t;
}

async function department(ownerToken: string, headId: string, memberIds: string[]) {
  const dept = (await http.post("/departments").set(auth(ownerToken)).send({ name: `Ops ${Math.random()}`, kind: "operations" }).expect(201)).body.department;
  await http.post(`/departments/${dept.id}/members`).set(auth(ownerToken)).send({ userId: headId, deptRole: "head" }).expect(201);
  for (const id of memberIds) await http.post(`/departments/${dept.id}/members`).set(auth(ownerToken)).send({ userId: id }).expect(201);
  return dept.id as string;
}

async function inbox(token: string) {
  return (await http.get("/notifications").set(auth(token)).expect(200)).body.notifications as { kind: string; message: string }[];
}

const nudges = async (token: string) => (await inbox(token)).filter((n) => n.kind === "journal" && n.message.startsWith("Time for today")).length;
const rowOf = (team: { rows: { user: { id: string } }[] }, id: string) => team.rows.find((r) => r.user.id === id) as { state: string; entry: { id: string } | null; blocked: boolean } | undefined;

/** The UTC instant of local `HH:MM` on `day` in a fixed-offset zone. */
function localInstant(day: string, hhmm: string, offsetMinutes: number): Date {
  return new Date(Date.parse(`${day}T${hhmm}:00Z`) - offsetMinutes * 60_000);
}

describe("concurrency", () => {
  it("parallel first saves of the same day all succeed and leave exactly one entry", async () => {
    const owner = await ownerWorkspace();
    const day = TODAY();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => http.put(`/journal/entries/${day}`).set(auth(owner.accessToken)).send({ done: `Attempt ${i}`, ...(i % 2 ? { post: true } : {}) })),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    const rows = await admin.query(`SELECT status FROM journal_entries WHERE workspace_id = $1 AND user_id = $2 AND entry_date = $3`, [owner.workspaceId, owner.userId, day]);
    expect(rows.rows).toHaveLength(1);
    // One of the posting saves won, and a later draft save never un-posts it.
    expect(rows.rows[0].status).toBe("posted");
  });

  it("two managers resolving the same blocker at once: one wins, the other is told it is closed", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, [worker.userId]);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ done: "x", blockers: "No VPN", post: true }).expect(200)).body.entry;
    const [a, b] = await Promise.all([
      http.post(`/journal/entries/${e.id}/resolve-blocker`).set(auth(owner.accessToken)),
      http.post(`/journal/entries/${e.id}/resolve-blocker`).set(auth(head.accessToken)),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const resolvedNotes = (await inbox(worker.accessToken)).filter((n) => n.message.includes("as resolved"));
    expect(resolvedNotes).toHaveLength(1);
  });
  it("a double-tapped reaction never errors and ends in a consistent state", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ done: "x", post: true }).expect(200)).body.entry;
    const taps = await Promise.all([1, 2, 3].map(() => http.post(`/journal/entries/${e.id}/reactions`).set(auth(owner.accessToken)).send({ emoji: "🙌" })));
    expect(taps.map((t) => t.status)).toEqual([200, 200, 200]);
    const read = (await http.get(`/journal/people/${member.userId}`).set(auth(owner.accessToken)).expect(200)).body.entries[0];
    expect(read.reactions.length).toBeLessThanOrEqual(1);
  });
});

describe("linking tasks", () => {
  it("the same task can be done today, tomorrow's focus and the blocked task at once", async () => {
    const owner = await ownerWorkspace();
    const { list } = await spaceAndList(owner.accessToken);
    const t = await task(owner.accessToken, list.id, "Long-running migration", owner.userId);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken))
      .send({ done: "Half the tables", blockers: "Lock timeouts", blockerTaskId: t.id, doneTaskIds: [t.id, t.id], plannedTaskIds: [t.id], post: true }).expect(200)).body.entry;
    expect(e.tasks.map((x: { kind: string; id: string }) => `${x.kind}:${x.id}`).sort()).toEqual([`done:${t.id}`, `planned:${t.id}`]);
    expect(e.blocker.task.id).toBe(t.id);
  });
});

describe("time zones", () => {
  it("'today' follows the workspace zone, and an entry just after local midnight belongs to the new day", async () => {
    const owner = await ownerWorkspace();
    // Asia/Kolkata is UTC+05:30 all year (no DST), so local midnight is exact.
    const tz = "Asia/Kolkata";
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ timezone: tz }).expect(200);
    const today = (await http.get("/journal/today").set(auth(owner.accessToken)).expect(200)).body;
    expect(today.today).toBe(TODAY(tz));
    // A day after the workspace's today is in the future, wherever the server is.
    await http.put(`/journal/entries/${addDays(TODAY(tz), 1)}`).set(auth(owner.accessToken)).send({ done: "x" }).expect(400);

    const { list } = await spaceAndList(owner.accessToken);
    const day = addDays(TODAY(tz), -1);
    const justAfter = await task(owner.accessToken, list.id, "Finished at 00:05", owner.userId);
    const justBefore = await task(owner.accessToken, list.id, "Finished at 23:55 the day before", owner.userId);
    const offset = 330;
    await admin.query(`UPDATE tasks SET completed_at = $2 WHERE id = $1`, [justAfter.id, localInstant(day, "00:05", offset)]);
    await admin.query(`UPDATE tasks SET completed_at = $2 WHERE id = $1`, [justBefore.id, localInstant(addDays(day, -1), "23:55", offset)]);
    // Tracked time: 00:05–00:35 on `day` counts; 23:20–23:55 the night before does not.
    const t1 = localInstant(day, "00:05", offset);
    const t0 = localInstant(addDays(day, -1), "23:20", offset);
    await http.post(`/tasks/${justAfter.id}/time-entries`).set(auth(owner.accessToken)).send({ startedAt: t1.toISOString(), endedAt: new Date(t1.getTime() + 1800_000).toISOString() }).expect(201);
    await http.post(`/tasks/${justBefore.id}/time-entries`).set(auth(owner.accessToken)).send({ startedAt: t0.toISOString(), endedAt: new Date(t0.getTime() + 2100_000).toISOString() }).expect(201);

    const s = (await http.get(`/journal/today?date=${day}`).set(auth(owner.accessToken)).expect(200)).body.suggestions;
    expect(s.completed.map((t: { id: string }) => t.id)).toEqual([justAfter.id]);
    expect(s.worked.map((t: { id: string }) => t.id)).toEqual([justAfter.id]);
    expect(s.trackedSeconds).toBe(1800);
    const prev = (await http.get(`/journal/today?date=${addDays(day, -1)}`).set(auth(owner.accessToken)).expect(200)).body.suggestions;
    expect(prev.completed.map((t: { id: string }) => t.id)).toEqual([justBefore.id]);
    expect(prev.trackedSeconds).toBe(2100);

    const saved = (await http.put(`/journal/entries/${day}`).set(auth(owner.accessToken)).send({ done: "Late night", post: true }).expect(200)).body.entry;
    expect(saved.date).toBe(day);
    expect(saved.trackedSeconds).toBe(1800);
    const week = (await http.get(`/journal/week?weekStart=${day}`).set(auth(owner.accessToken)).expect(200)).body;
    const inWeek = (d: string) => d >= week.weekStart && d <= week.weekEnd;
    expect(week.mine.finishedTasks.map((t: { id: string }) => t.id).includes(justAfter.id)).toBe(inWeek(day));
    expect(week.mine.finishedTasks.map((t: { id: string }) => t.id).includes(justBefore.id)).toBe(inWeek(addDays(day, -1)));
  });
});

describe("workdays and leave", () => {
  it("a day outside the workdays is 'off', never 'missing', and does not break a streak", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const today = TODAY();
    const wd = isoWeekday(today);
    const yesterday = addDays(today, -1);
    // Today is not a workday: nobody is missing.
    const others = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== wd);
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ workdays: others }).expect(200);
    let team = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(team.isWorkday).toBe(false);
    expect(rowOf(team, member.userId)!.state).toBe("off");
    expect(team.counts.expected).toBe(0);
    expect((await http.get("/journal/today").set(auth(member.accessToken))).body.isWorkday).toBe(false);
    // No reminder on a day off, even after the reminder time.
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ reminderTime: "00:00" }).expect(200);
    expect(await nudges(member.accessToken)).toBe(0);

    // Every day is a workday: the member is missing today.
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ workdays: [1, 2, 3, 4, 5, 6, 7] }).expect(200);
    team = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(rowOf(team, member.userId)!.state).toBe("missing");
    expect(team.counts.expected).toBe(2);

    // Streak: posted two days ago and today; yesterday is a day off → 2, a workday → 1.
    await http.put(`/journal/entries/${addDays(today, -2)}`).set(auth(member.accessToken)).send({ done: "a", post: true }).expect(200);
    await http.put(`/journal/entries/${today}`).set(auth(member.accessToken)).send({ done: "b", post: true }).expect(200);
    expect((await http.get("/journal/today").set(auth(member.accessToken))).body.streak).toBe(1);
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ workdays: [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== isoWeekday(yesterday)) }).expect(200);
    expect((await http.get("/journal/today").set(auth(member.accessToken))).body.streak).toBe(2);

    // Week: managers see expected days that follow the workdays setting.
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ workdays: [1, 2, 3, 4, 5, 6, 7] }).expect(200);
    const week = (await http.get("/journal/week").set(auth(owner.accessToken)).expect(200)).body;
    const row = week.team.find((r: { user: { id: string } }) => r.user.id === member.userId);
    expect(row.expected).toBe(wd); // Monday through today, all workdays
    expect(row.posted).toBe(addDays(today, -2) >= week.weekStart ? 2 : 1);
  });

  it("approved leave shows 'on_leave' in the team view, skips the reminder and the week's expected days", async () => {
    const owner = await ownerWorkspace();
    const away = await memberOf(owner.accessToken, owner.workspaceId);
    const pending = await memberOf(owner.accessToken, owner.workspaceId);
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ reminderTime: "00:00", workdays: [1, 2, 3, 4, 5, 6, 7] }).expect(200);
    const type = (await http.post("/leave/types").set(auth(owner.accessToken)).send({ name: "Annual", daysPerYear: 21 }).expect(201)).body.type;
    const today = TODAY();
    const range = { leaveTypeId: type.id, startDate: addDays(today, -3), endDate: addDays(today, 3) };
    const req = (await http.post("/leave/requests").set(auth(away.accessToken)).send(range).expect(201)).body.request;
    await http.post("/leave/requests").set(auth(pending.accessToken)).send(range).expect(201); // never approved
    await http.post(`/leave/requests/${req.id}/decide`).set(auth(owner.accessToken)).send({ approve: true }).expect(201);

    const team = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(rowOf(team, away.userId)!.state).toBe("on_leave");
    expect(rowOf(team, pending.userId)!.state).toBe("missing");
    expect(team.counts.onLeave).toBe(1);
    const mine = (await http.get("/journal/today").set(auth(away.accessToken)).expect(200)).body;
    expect(mine.onLeave).toBe(true);
    expect(await nudges(away.accessToken)).toBe(0);
    expect(await nudges(pending.accessToken)).toBe(1);
    const week = (await http.get("/journal/week").set(auth(owner.accessToken)).expect(200)).body.team;
    // Expected days run Monday → today; leave covers today-3 … today+3.
    expect(week.find((r: { user: { id: string } }) => r.user.id === away.userId).expected).toBe(Math.max(0, isoWeekday(today) - 4));
    expect(week.find((r: { user: { id: string } }) => r.user.id === pending.userId).expected).toBe(isoWeekday(today));
    // Posting while on leave still counts as posted.
    await http.put(`/journal/entries/${today}`).set(auth(away.accessToken)).send({ done: "Checked in anyway", post: true }).expect(200);
    const after = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(rowOf(after, away.userId)!.state).toBe("posted");
  });
});

describe("suspended members and guests", () => {
  it("a suspended member drops out of the team, can't be named on a blocker, and a suspended head hands blockers to the admins", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    const gone = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, [worker.userId]);
    await http.patch(`/workspaces/current/members/${gone.userId}`).set(auth(owner.accessToken)).send({ status: "suspended" }).expect(200);
    await http.patch(`/workspaces/current/members/${head.userId}`).set(auth(owner.accessToken)).send({ status: "suspended" }).expect(200);

    const team = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(rowOf(team, gone.userId)).toBeUndefined();
    expect(rowOf(team, head.userId)).toBeUndefined();
    const week = (await http.get("/journal/week").set(auth(owner.accessToken)).expect(200)).body.team;
    expect(week.some((r: { user: { id: string } }) => r.user.id === gone.userId)).toBe(false);

    await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ done: "x", blockers: "Stuck", blockerUserId: gone.userId, post: true }).expect(400);
    await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ done: "x", blockers: "Stuck", post: true }).expect(200);
    // The only head is suspended, so the owner (admin) hears about it instead.
    expect((await inbox(owner.accessToken)).some((n) => n.message.includes("is blocked"))).toBe(true);
    const headRows = await admin.query(`SELECT count(*)::int AS n FROM notifications WHERE workspace_id = $1 AND user_id = $2 AND message LIKE '%is blocked%'`, [owner.workspaceId, head.userId]);
    expect(headRows.rows[0].n).toBe(0);
  });

  it("a guest writes only their own journal: no team views, no reading or commenting on others, no reminder", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const guest = await memberOf(owner.accessToken, owner.workspaceId, "guest");
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ reminderTime: "00:00", workdays: [1, 2, 3, 4, 5, 6, 7] }).expect(200);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ done: "Member work", post: true }).expect(200)).body.entry;
    await http.get("/journal/team").set(auth(guest.accessToken)).expect(403);
    await http.get(`/journal/people/${member.userId}`).set(auth(guest.accessToken)).expect(403);
    await http.post(`/journal/entries/${e.id}/comments`).set(auth(guest.accessToken)).send({ body: "hi" }).expect(404);
    await http.post(`/journal/entries/${e.id}/reactions`).set(auth(guest.accessToken)).send({ emoji: "👍" }).expect(404);
    expect((await http.get("/journal/blockers").set(auth(guest.accessToken)).expect(200)).body.entries).toEqual([]);
    const week = (await http.get("/journal/week").set(auth(guest.accessToken)).expect(200)).body;
    expect(week.team).toBeNull();
    const own = (await http.put(`/journal/entries/${TODAY()}`).set(auth(guest.accessToken)).send({ done: "Guest work", post: true }).expect(200)).body.entry;
    expect(own.status).toBe("posted");
    expect(await nudges(guest.accessToken)).toBe(0);
    // Guests are not expected to write, so they are not on the team view.
    const team = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(rowOf(team, guest.userId)).toBeUndefined();
  });
});

describe("deleted tasks", () => {
  it("a linked task that is deleted drops out of the entry, the blocker keeps its text, and saving still works", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const { list } = await spaceAndList(owner.accessToken);
    const keep = await task(owner.accessToken, list.id, "Keep me", member.userId);
    const doomed = await task(owner.accessToken, list.id, "Delete me", member.userId);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken))
      .send({ done: "Worked", blockers: "Blocked on the doomed task", blockerTaskId: doomed.id, doneTaskIds: [keep.id, doomed.id], plannedTaskIds: [doomed.id], post: true }).expect(200)).body.entry;
    expect(e.tasks).toHaveLength(3);
    expect(e.blocker.task.id).toBe(doomed.id);
    await http.delete(`/tasks/${doomed.id}`).set(auth(owner.accessToken)).expect(204);

    const read = (await http.get(`/journal/people/${member.userId}`).set(auth(owner.accessToken)).expect(200)).body.entries[0];
    expect(read.tasks.map((t: { id: string }) => t.id)).toEqual([keep.id]);
    expect(read.blocker.task).toBeNull();
    expect(read.blocker.open).toBe(true);
    expect(read.blockers).toBe("Blocked on the doomed task");
    const today = (await http.get("/journal/today").set(auth(member.accessToken)).expect(200)).body;
    expect(today.entry.tasks).toHaveLength(1);
    // Re-saving the old link list (as a stale client would) is refused cleanly, not a 500.
    await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ doneTaskIds: [keep.id, doomed.id] }).expect(400);
    await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ done: "Worked more", doneTaskIds: [keep.id] }).expect(200);
    const blockers = (await http.get("/journal/blockers").set(auth(owner.accessToken)).expect(200)).body.entries;
    expect(blockers.find((b: { id: string }) => b.id === e.id).blocker.task).toBeNull();
  });
});

describe("comments and reading permissions", () => {
  it("someone who can't read an entry can't comment on or react to it; nobody else can comment on a draft", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    const peer = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, [worker.userId]);
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ visibility: "managers" }).expect(200);
    const draft = (await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ done: "Draft only" }).expect(200)).body.entry;
    await http.post(`/journal/entries/${draft.id}/comments`).set(auth(owner.accessToken)).send({ body: "Peeking" }).expect(404);
    await http.post(`/journal/entries/${draft.id}/comments`).set(auth(head.accessToken)).send({ body: "Peeking" }).expect(404);

    await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ post: true }).expect(200);
    await http.post(`/journal/entries/${draft.id}/comments`).set(auth(peer.accessToken)).send({ body: "Hello" }).expect(404);
    await http.post(`/journal/entries/${draft.id}/reactions`).set(auth(peer.accessToken)).send({ emoji: "🎉" }).expect(404);
    const c = (await http.post(`/journal/entries/${draft.id}/comments`).set(auth(head.accessToken)).send({ body: "Nice" }).expect(201)).body.comment;
    // Only the writer or an admin deletes a comment.
    await http.delete(`/journal/comments/${c.id}`).set(auth(worker.accessToken)).expect(403);
    await http.post(`/journal/entries/${draft.id}/comments`).set(auth(head.accessToken)).send({ body: "   " }).expect(400);
    await http.post(`/journal/entries/${draft.id}/comments`).set(auth(head.accessToken)).send({ body: "x".repeat(4001) }).expect(400);
    await http.post(`/journal/entries/${draft.id}/reactions`).set(auth(head.accessToken)).send({ emoji: "💩" }).expect(400);
    const read = (await http.get(`/journal/people/${worker.userId}`).set(auth(head.accessToken)).expect(200)).body.entries[0];
    expect(read.comments.map((x: { body: string }) => x.body)).toEqual(["Nice"]);
  });
});

describe("cross-workspace isolation", () => {
  it("a user from workspace B can never read A's entries, by id or by listing, and RLS hides them at the database", async () => {
    const a = await ownerWorkspace();
    const aWorker = await memberOf(a.accessToken, a.workspaceId);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(aWorker.accessToken)).send({ done: "Secret A work", blockers: "A blocker", post: true }).expect(200)).body.entry;
    const b = await ownerWorkspace();

    await http.post(`/journal/entries/${e.id}/comments`).set(auth(b.accessToken)).send({ body: "x" }).expect(404);
    await http.post(`/journal/entries/${e.id}/reactions`).set(auth(b.accessToken)).send({ emoji: "👍" }).expect(404);
    await http.post(`/journal/entries/${e.id}/resolve-blocker`).set(auth(b.accessToken)).expect(404);
    // Not even the author's name leaks through the people route.
    const p = await http.get(`/journal/people/${aWorker.userId}`).set(auth(b.accessToken));
    expect([403, 404]).toContain(p.status);
    expect(JSON.stringify(p.body)).not.toContain("Secret A work");
    expect(p.body.user).toBeUndefined();
    const lists = await Promise.all(["/journal/blockers", "/journal/team", "/journal/me", "/journal/week", "/journal/today"].map((u) => http.get(u).set(auth(b.accessToken)).expect(200)));
    for (const res of lists) {
      expect(JSON.stringify(res.body)).not.toContain(e.id);
      expect(JSON.stringify(res.body)).not.toContain("Secret A work");
    }
    // Directly at the database: B's tenant context sees none of A's journal rows.
    const client = await appRole.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_workspace', $1, true), set_config('app.current_user', $2, true)", [b.workspaceId, b.userId]);
      for (const table of ["journal_entries", "journal_entry_tasks", "journal_comments", "journal_reactions", "journal_nudges", "journal_settings"]) {
        const r = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE workspace_id = $1`, [a.workspaceId]);
        expect(r.rows[0].n).toBe(0);
      }
      expect((await client.query(`SELECT 1 FROM journal_entries WHERE id = $1`, [e.id])).rows).toHaveLength(0);
      await expect(client.query(`INSERT INTO journal_entries (workspace_id, user_id, entry_date) VALUES ($1, $2, '2020-01-01')`, [a.workspaceId, b.userId])).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("someone in two workspaces is listed once per team and gets the reminder by their role in that workspace", async () => {
    const a = await ownerWorkspace();
    const b = await ownerWorkspace();
    // B's owner is a guest in A; A's member is also an admin in B.
    const bOwnerInA = await join(a.accessToken, a.workspaceId, b, "guest");
    const both = await memberOf(a.accessToken, a.workspaceId);
    await join(b.accessToken, b.workspaceId, both, "admin");
    for (const t of [a.accessToken, b.accessToken]) {
      await http.patch("/journal/settings").set(auth(t)).send({ reminderTime: "00:00", workdays: [1, 2, 3, 4, 5, 6, 7] }).expect(200);
    }
    const team = (await http.get("/journal/team").set(auth(both.accessToken)).expect(200)).body;
    expect(team.rows.filter((r: { user: { id: string } }) => r.user.id === both.userId)).toHaveLength(1);
    expect(team.rows.filter((r: { user: { id: string } }) => r.user.id === b.userId)).toHaveLength(0); // a guest in A
    expect(team.counts.expected).toBe(2); // A's owner and `both`
    const week = (await http.get("/journal/week").set(auth(both.accessToken)).expect(200)).body.team;
    expect(week.filter((r: { user: { id: string } }) => r.user.id === both.userId)).toHaveLength(1);
    // A guest in A is never reminded there, even though they own B.
    expect(await nudges(bOwnerInA.accessToken)).toBe(0);
    expect(await nudges(b.accessToken)).toBe(1);
  });
});

describe("blocker lifecycle", () => {
  it("emptying a blocker resolves it as the author; a new blocker later is raised again", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, [worker.userId]);
    const day = TODAY();
    const e = (await http.put(`/journal/entries/${day}`).set(auth(worker.accessToken)).send({ done: "x", blockers: "Need the API key", post: true }).expect(200)).body.entry;
    expect(e.blocker.open).toBe(true);
    const emptied = (await http.put(`/journal/entries/${day}`).set(auth(worker.accessToken)).send({ blockers: "" }).expect(200)).body.entry;
    expect(emptied.blocker.open).toBe(false);
    expect(emptied.blocker.resolvedBy.id).toBe(worker.userId);
    expect(emptied.canResolveBlocker).toBe(false);
    expect((await http.get("/journal/blockers").set(auth(head.accessToken)).expect(200)).body.entries.map((x: { id: string }) => x.id)).not.toContain(e.id);
    await http.post(`/journal/entries/${e.id}/resolve-blocker`).set(auth(head.accessToken)).expect(400);
    // Editing other fields doesn't reopen anything.
    const again = (await http.put(`/journal/entries/${day}`).set(auth(worker.accessToken)).send({ done: "y" }).expect(200)).body.entry;
    expect(again.blocker?.open ?? false).toBe(false);

    // A new blocker the same day is raised again and reaches the head again.
    const reopened = (await http.put(`/journal/entries/${day}`).set(auth(worker.accessToken)).send({ blockers: "Now the build is broken" }).expect(200)).body.entry;
    expect(reopened.blocker.open).toBe(true);
    expect(reopened.blocker.resolvedAt).toBeNull();
    const told = (await inbox(head.accessToken)).filter((n) => n.message.includes("is blocked"));
    expect(told).toHaveLength(2);
    expect(told[0].message).toContain("Now the build is broken");
    // Resolved by the head, then the author edits other fields with the same text: stays resolved.
    await http.post(`/journal/entries/${e.id}/resolve-blocker`).set(auth(head.accessToken)).expect(200);
    const same = (await http.put(`/journal/entries/${day}`).set(auth(worker.accessToken)).send({ done: "z", blockers: "Now the build is broken" }).expect(200)).body.entry;
    expect(same.blocker.open).toBe(false);
  });

  it("a department head sees their team's open blocker even when the workspace has hundreds open", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, [worker.userId]);
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ visibility: "managers" }).expect(200);
    // 210 older open blockers from someone the head doesn't manage.
    await admin.query(
      `INSERT INTO journal_entries (workspace_id, user_id, entry_date, status, done, blockers, blocker_raised_at, posted_at)
       SELECT $1, $2, current_date - 30 - g, 'posted', 'old', 'old blocker', now() - (g || ' days')::interval, now() - (g || ' days')::interval
         FROM generate_series(1, 210) g`,
      [owner.workspaceId, owner.userId],
    );
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ done: "x", blockers: "Fresh blocker", post: true }).expect(200)).body.entry;
    const asHead = (await http.get("/journal/blockers").set(auth(head.accessToken)).expect(200)).body.entries;
    expect(asHead.map((x: { id: string }) => x.id)).toEqual([e.id]);
    // Oldest first for the admin, who sees them all (capped).
    const asOwner = (await http.get("/journal/blockers").set(auth(owner.accessToken)).expect(200)).body.entries;
    expect(asOwner.length).toBe(200);
    const raised = asOwner.map((x: { blocker: { raisedAt: string } }) => x.blocker.raisedAt);
    expect([...raised].sort()).toEqual(raised);
  });
});

describe("settings validation", () => {
  it("rejects bad values with 400, members with 403, and normalises workdays", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const bad: Record<string, unknown>[] = [
      { visibility: "public" },
      { visibility: null },
      { reminderTime: "24:00" },
      { reminderTime: "9:30" },
      { reminderTime: "09:60" },
      { reminderTime: 930 },
      { reminders: "yes" },
      { timezone: "Mars/Olympus_Mons" },
      { timezone: "" },
      { timezone: 3 },
      { workdays: [] },
      { workdays: [0] },
      { workdays: [8] },
      { workdays: [1.5] },
      { workdays: "1,2,3" },
      { workdays: ["1"] },
    ];
    for (const body of bad) {
      const res = await http.patch("/journal/settings").set(auth(owner.accessToken)).send(body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
    await http.patch("/journal/settings").set(auth(member.accessToken)).send({ reminders: false }).expect(403);
    // Nothing above was saved.
    const s = (await http.get("/journal/settings").set(auth(member.accessToken)).expect(200)).body;
    expect(s).toEqual({ visibility: "workspace", reminderTime: "16:30", reminders: true, timezone: NAIROBI, workdays: [1, 2, 3, 4, 5] });
    const ok = (await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ workdays: [7, 5, 1, 1, 3], reminderTime: "07:05", timezone: "America/New_York" }).expect(200)).body;
    expect(ok.workdays).toEqual([1, 3, 5, 7]);
    expect(ok.reminderTime).toBe("07:05");
    expect((await http.get("/journal/today").set(auth(member.accessToken))).body.today).toBe(TODAY("America/New_York"));
  });

  it("rejects malformed entry input", async () => {
    const owner = await ownerWorkspace();
    const t = auth(owner.accessToken);
    const day = TODAY();
    await http.put("/journal/entries/2026-02-30").set(t).send({ done: "x" }).expect(400);
    await http.put("/journal/entries/not-a-date").set(t).send({ done: "x" }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ done: "x".repeat(4001) }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ done: 5 }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ energy: "max" }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ moodShared: "yes" }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ blockerTaskId: "nope" }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ doneTaskIds: "abc" }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ doneTaskIds: ["abc"] }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ plannedTaskIds: ["00000000-0000-4000-8000-00000000000Z"] }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ mood: 2.5 }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ doneTaskIds: ["00000000-0000-4000-8000-000000000000"] }).expect(400);
    await http.put(`/journal/entries/${day}`).set(t).send({ blockerUserId: "00000000-0000-4000-8000-000000000000" }).expect(400);
    // None of those created an entry.
    expect((await http.get("/journal/today").set(t)).body.entry).toBeNull();
  });
});
