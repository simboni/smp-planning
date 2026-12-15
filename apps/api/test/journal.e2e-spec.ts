import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { localNow, streak } from "../src/journal/journal.support";

/**
 * Daily Journal end-to-end tests against the migrated stackup_test database:
 * drafts stay private, posting shares the check-in, mood and the private note
 * never leak, private tasks are filtered per reader, blockers reach managers,
 * the inbox reminder fires once, and team views respect the visibility setting.
 */

let app: INestApplication;
let http: ReturnType<typeof request>;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  await app.init();
  http = request(app.getHttpServer());
});

afterAll(async () => {
  await app.close();
});

const uniqueEmail = () => `u${Date.now()}${Math.floor(Math.random() * 1e6)}@t.test`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const TODAY = () => localNow(new Date(), "Africa/Nairobi").date;

async function signup() {
  const email = uniqueEmail();
  const res = await http.post("/auth/signup").send({ email, fullName: `User ${email.slice(1, 6)}`, password: "password123" }).expect(201);
  return { email, identityToken: res.body.identityToken as string, userId: res.body.user.id as string };
}

async function ownerWorkspace() {
  const owner = await signup();
  const created = await http.post("/workspaces").set(auth(owner.identityToken)).send({ name: "Journal WS" }).expect(201);
  const workspaceId = created.body.workspace.id as string;
  const tokenRes = await http.post(`/workspaces/${workspaceId}/token`).set(auth(owner.identityToken)).expect(200);
  return { ...owner, workspaceId, accessToken: tokenRes.body.accessToken as string };
}

async function memberOf(ownerToken: string, workspaceId: string, role: "member" | "admin" | "guest" = "member") {
  const user = await signup();
  await http.post("/workspaces/current/members").set(auth(ownerToken)).send({ email: user.email, role }).expect(201);
  const tokenRes = await http.post(`/workspaces/${workspaceId}/token`).set(auth(user.identityToken)).expect(200);
  return { ...user, accessToken: tokenRes.body.accessToken as string };
}

async function spaceAndList(token: string, isPrivate = false) {
  const space = (await http.post("/spaces").set(auth(token)).send({ name: "Space" }).expect(201)).body.space;
  if (isPrivate) await http.put(`/spaces/${space.id}/privacy`).set(auth(token)).send({ isPrivate: true }).expect(200);
  const list = (await http.post(`/spaces/${space.id}/lists`).set(auth(token)).send({ name: "List" }).expect(201)).body.list;
  return { space, list };
}

async function task(token: string, listId: string, name: string) {
  return (await http.post(`/lists/${listId}/tasks`).set(auth(token)).send({ name }).expect(201)).body.task;
}

async function department(ownerToken: string, headId: string, memberId: string) {
  const dept = (await http.post("/departments").set(auth(ownerToken)).send({ name: `Ops ${Math.random()}`, kind: "operations" }).expect(201)).body.department;
  await http.post(`/departments/${dept.id}/members`).set(auth(ownerToken)).send({ userId: headId, deptRole: "head" }).expect(201);
  await http.post(`/departments/${dept.id}/members`).set(auth(ownerToken)).send({ userId: memberId }).expect(201);
}

describe("writing and sharing", () => {
  it("suggests the day's finished and tracked tasks; a draft stays private until posted", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const { space, list } = await spaceAndList(owner.accessToken);
    const finished = await task(owner.accessToken, list.id, "Ship invoices");
    await http.post(`/tasks/${finished.id}/assignees`).set(auth(owner.accessToken)).send({ userId: owner.userId }).expect(201);
    const statuses = (await http.get(`/spaces/${space.id}/statuses`).set(auth(owner.accessToken))).body.statuses;
    const done = statuses.find((s: { type: string }) => s.type === "done");
    await http.patch(`/tasks/${finished.id}`).set(auth(owner.accessToken)).send({ statusId: done.id }).expect(200);
    const worked = await task(owner.accessToken, list.id, "Plan Q1");
    const start = new Date(Date.now() - 2 * 3600_000);
    await http.post(`/tasks/${worked.id}/time-entries`).set(auth(owner.accessToken)).send({ startedAt: start.toISOString(), endedAt: new Date(start.getTime() + 3600_000).toISOString() }).expect(201);

    const today = (await http.get("/journal/today").set(auth(owner.accessToken)).expect(200)).body;
    expect(today.date).toBe(TODAY());
    expect(today.entry).toBeNull();
    expect(today.suggestions.completed.map((t: { id: string }) => t.id)).toContain(finished.id);
    expect(today.suggestions.worked.map((t: { id: string }) => t.id)).toContain(worked.id);
    expect(today.suggestions.trackedSeconds).toBeGreaterThanOrEqual(3600);

    const draft = await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken))
      .send({ done: "Shipped invoices", plan: "Q1 plan", mood: 4, privateNote: "tired but ok", doneTaskIds: [finished.id], plannedTaskIds: [worked.id] })
      .expect(200);
    expect(draft.body.entry.status).toBe("draft");
    expect(draft.body.entry.privateNote).toBe("tired but ok");
    let team = (await http.get("/journal/team").set(auth(member.accessToken)).expect(200)).body;
    expect(team.rows.find((r: { user: { id: string } }) => r.user.id === owner.userId).state).toBe("missing");

    const posted = await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken)).send({ post: true }).expect(200);
    expect(posted.body.entry.status).toBe("posted");
    expect(posted.body.entry.trackedSeconds).toBeGreaterThanOrEqual(3600);
    team = (await http.get("/journal/team").set(auth(member.accessToken)).expect(200)).body;
    const row = team.rows.find((r: { user: { id: string } }) => r.user.id === owner.userId);
    expect(row.state).toBe("posted");
    expect(row.entry.done).toBe("Shipped invoices");
    expect(row.entry.privateNote).toBeUndefined(); // never to anyone else
    expect(row.entry.mood).toBeNull(); // private unless shared with managers
    expect(row.entry.tasks.map((t: { id: string; kind: string }) => `${t.kind}:${t.id}`)).toEqual(expect.arrayContaining([`done:${finished.id}`, `planned:${worked.id}`]));

    // Personal streak counts today once posted.
    expect((await http.get("/journal/today").set(auth(owner.accessToken))).body.streak).toBeGreaterThanOrEqual(1);
  });

  it("refuses future days, days too far back, empty posts and too many focus tasks", async () => {
    const owner = await ownerWorkspace();
    const future = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
    await http.put(`/journal/entries/${future}`).set(auth(owner.accessToken)).send({ done: "x" }).expect(400);
    await http.put("/journal/entries/2020-01-06").set(auth(owner.accessToken)).send({ done: "x" }).expect(400);
    await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken)).send({ post: true }).expect(400);
    const ids = Array.from({ length: 6 }, () => "00000000-0000-4000-8000-000000000000");
    await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken)).send({ plannedTaskIds: ids.map((x, i) => x.slice(0, -1) + i) }).expect(400);
    await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken)).send({ mood: 9 }).expect(400);
  });

  it("filters linked tasks by the reader's access: a private task never leaks", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const { list } = await spaceAndList(owner.accessToken, true);
    const secret = await task(owner.accessToken, list.id, "Secret merger");
    await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken)).send({ done: "Worked on a deal", doneTaskIds: [secret.id], post: true }).expect(200);
    const asOwner = (await http.get(`/journal/people/${owner.userId}`).set(auth(owner.accessToken)).expect(200)).body.entries[0];
    expect(asOwner.tasks).toHaveLength(1);
    const asMember = (await http.get(`/journal/people/${owner.userId}`).set(auth(member.accessToken)).expect(200)).body.entries[0];
    expect(asMember.done).toBe("Worked on a deal");
    expect(asMember.tasks).toHaveLength(0);
    // And a member cannot link a task they cannot see.
    await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ doneTaskIds: [secret.id] }).expect(400);
  });
});

describe("visibility and managers", () => {
  it("with 'managers' visibility only admins and department heads read others; a shared mood reaches managers only", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    const peer = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, worker.userId);
    await http.patch("/journal/settings").set(auth(peer.accessToken)).send({ visibility: "managers" }).expect(403);
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ visibility: "managers" }).expect(200);

    await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken)).send({ done: "Fixed the van", mood: 2, energy: "low", moodShared: true, post: true }).expect(200);
    await http.get("/journal/team").set(auth(peer.accessToken)).expect(403);
    await http.get(`/journal/people/${worker.userId}`).set(auth(peer.accessToken)).expect(403);
    const asHead = (await http.get(`/journal/people/${worker.userId}`).set(auth(head.accessToken)).expect(200)).body.entries[0];
    expect(asHead.mood).toBe(2);
    expect(asHead.energy).toBe("low");
    const asOwner = (await http.get("/journal/team").set(auth(owner.accessToken)).expect(200)).body;
    expect(asOwner.rows.find((r: { user: { id: string } }) => r.user.id === worker.userId).entry.mood).toBe(2);
    // Fewer than 5 moods: no team average.
    expect(asOwner.mood.average).toBeNull();
  });

  it("a blocker reaches the department head and the person named; they can resolve it", async () => {
    const owner = await ownerWorkspace();
    const head = await memberOf(owner.accessToken, owner.workspaceId);
    const worker = await memberOf(owner.accessToken, owner.workspaceId);
    const helper = await memberOf(owner.accessToken, owner.workspaceId);
    await department(owner.accessToken, head.userId, worker.userId);
    const saved = await http.put(`/journal/entries/${TODAY()}`).set(auth(worker.accessToken))
      .send({ done: "Started payroll", blockers: "Waiting for bank statements", blockerUserId: helper.userId, post: true }).expect(200);
    expect(saved.body.entry.blocker.open).toBe(true);
    for (const who of [head, helper]) {
      const inbox = (await http.get("/notifications").set(auth(who.accessToken)).expect(200)).body.notifications;
      expect(inbox.some((n: { kind: string; message: string }) => n.kind === "journal" && n.message.includes("is blocked"))).toBe(true);
    }
    // The owner is not told: the worker has a department head.
    const ownerInbox = (await http.get("/notifications").set(auth(owner.accessToken)).expect(200)).body.notifications;
    expect(ownerInbox.some((n: { message: string }) => n.message.includes("is blocked"))).toBe(false);

    const blockers = (await http.get("/journal/blockers").set(auth(head.accessToken)).expect(200)).body.entries;
    expect(blockers.map((e: { id: string }) => e.id)).toContain(saved.body.entry.id);
    const outsider = await memberOf(owner.accessToken, owner.workspaceId);
    await http.post(`/journal/entries/${saved.body.entry.id}/resolve-blocker`).set(auth(outsider.accessToken)).expect(403);
    await http.post(`/journal/entries/${saved.body.entry.id}/resolve-blocker`).set(auth(helper.accessToken)).expect(200);
    const after = (await http.get(`/journal/people/${worker.userId}`).set(auth(head.accessToken))).body.entries[0];
    expect(after.blocker.open).toBe(false);
    const workerInbox = (await http.get("/notifications").set(auth(worker.accessToken))).body.notifications;
    expect(workerInbox.some((n: { message: string }) => n.message.includes("as resolved"))).toBe(true);
  });

  it("comments notify the author; reactions toggle", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const e = (await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ done: "Closed 3 sales", post: true }).expect(200)).body.entry;
    await http.post(`/journal/entries/${e.id}/comments`).set(auth(owner.accessToken)).send({ body: "Great work" }).expect(201);
    await http.post(`/journal/entries/${e.id}/reactions`).set(auth(owner.accessToken)).send({ emoji: "🎉" }).expect(200);
    let read = (await http.get(`/journal/people/${member.userId}`).set(auth(owner.accessToken))).body.entries[0];
    expect(read.comments[0].body).toBe("Great work");
    expect(read.reactions).toEqual([{ emoji: "🎉", count: 1, mine: true }]);
    await http.post(`/journal/entries/${e.id}/reactions`).set(auth(owner.accessToken)).send({ emoji: "🎉" }).expect(200);
    read = (await http.get(`/journal/people/${member.userId}`).set(auth(owner.accessToken))).body.entries[0];
    expect(read.reactions).toEqual([]);
    const inbox = (await http.get("/notifications").set(auth(member.accessToken))).body.notifications;
    expect(inbox.some((n: { kind: string; message: string }) => n.kind === "journal" && n.message.includes("Great work"))).toBe(true);
  });
});

describe("reminders", () => {
  it("the inbox adds one end-of-day reminder a day to people who haven't posted; never to guests", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    const guest = await memberOf(owner.accessToken, owner.workspaceId, "guest");
    await http.patch("/journal/settings").set(auth(owner.accessToken)).send({ reminderTime: "00:00", workdays: [1, 2, 3, 4, 5, 6, 7] }).expect(200);
    const count = async (token: string) => (await http.get("/notifications").set(auth(token))).body.notifications.filter((n: { kind: string; message: string }) => n.kind === "journal" && n.message.startsWith("Time for today")).length;
    expect(await count(member.accessToken)).toBe(1);
    expect(await count(member.accessToken)).toBe(1); // not twice
    expect(await count(guest.accessToken)).toBe(0);
    await http.put(`/journal/entries/${TODAY()}`).set(auth(owner.accessToken)).send({ done: "Done early", post: true }).expect(200);
    expect(await count(owner.accessToken)).toBe(0); // already posted
  });
});

describe("week", () => {
  it("rolls up the caller's week and gives managers days posted, not hours", async () => {
    const owner = await ownerWorkspace();
    const member = await memberOf(owner.accessToken, owner.workspaceId);
    await http.put(`/journal/entries/${TODAY()}`).set(auth(member.accessToken)).send({ done: "Visited 4 clients", win: "Signed Acme", post: true }).expect(200);
    const mine = (await http.get("/journal/week").set(auth(member.accessToken)).expect(200)).body;
    expect(mine.mine.wins.map((w: { win: string }) => w.win)).toContain("Signed Acme");
    const team = (await http.get("/journal/week").set(auth(owner.accessToken)).expect(200)).body.team;
    const row = team.find((r: { user: { id: string } }) => r.user.id === member.userId);
    expect(row.posted).toBe(1);
    expect(row).not.toHaveProperty("trackedSeconds");
  });
});

describe("streak (pure)", () => {
  it("skips weekends and leave, and today stays open", () => {
    const wd = [1, 2, 3, 4, 5];
    // Mon 2026-12-14 .. Fri 2026-12-18; today Mon 2026-12-21 not yet written.
    const posted = new Set(["2026-12-14", "2026-12-15", "2026-12-17", "2026-12-18"]);
    expect(streak("2026-12-21", wd, posted, new Set(["2026-12-16"]))).toBe(4);
    expect(streak("2026-12-21", wd, posted, new Set())).toBe(2);
  });
});
