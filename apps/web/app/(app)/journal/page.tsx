"use client";

/**
 * Daily Journal — an end-of-day check-in for every member (docs/journal.md).
 *
 * Today: three short questions (what got done · tomorrow's focus · anything
 * blocking you), pre-filled with suggestions from the day's finished and
 * tracked tasks and yesterday's unfinished focus; an optional win; a private
 * layer (mood + energy, private unless shared with managers, and a private
 * note). My journal: past entries. Team: who has posted, blockers first,
 * comments and reactions, an anonymous mood only when enough people answer.
 * Week: a rollup (wins, finished tasks, hours by list) and, for managers,
 * days posted per person. Settings (admins): visibility, reminder, workdays.
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ApiError,
  getUser,
  getWorkspace,
  journalApi,
  workspacesApi,
  type JournalEntry,
  type JournalSaveBody,
  type JournalSettings,
  type JournalSuggestion,
  type JournalTeam,
  type JournalToday,
  type JournalWeek,
  type Member,
} from "@/lib/api";
import { useRealtime } from "@/lib/realtime";
import { Icons } from "@/components/icons";
import { Avatar } from "@/components/Avatar";
import { formatDuration, timeAgo } from "@/lib/format";
import { showToast } from "@/lib/toast";

type Tab = "today" | "mine" | "team" | "week" | "settings";

const MOODS = [
  { v: 1, e: "😣", l: "Awful" },
  { v: 2, e: "😕", l: "Rough" },
  { v: 3, e: "😐", l: "Okay" },
  { v: 4, e: "🙂", l: "Good" },
  { v: 5, e: "😄", l: "Great" },
] as const;
const ENERGY = [
  { v: "low", l: "Low energy" },
  { v: "ok", l: "OK" },
  { v: "high", l: "High energy" },
] as const;
const REACTIONS = ["👍", "🎉", "❤️", "💡", "🙌"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function dayLabel(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
}
function shortDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}
const errText = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/* ------------------------------------------------------------------ */

// useSearchParams needs a Suspense boundary in the static export.
export default function JournalPageWrapper() {
  return (
    <Suspense fallback={<div className="page jr-page" />}>
      <JournalPage />
    </Suspense>
  );
}

function JournalPage() {
  const params = useSearchParams();
  const [tab, setTab] = useState<Tab>((params.get("tab") as Tab) || "today");
  const [isAdmin, setIsAdmin] = useState(false);
  const [teamAllowed, setTeamAllowed] = useState(false);

  useEffect(() => {
    const ws = getWorkspace();
    const setRole = (role: string) => setIsAdmin(role === "owner" || role === "admin");
    if (ws) setRole(ws.role);
    else workspacesApi.current().then((r) => setRole(r.role)).catch(() => undefined);
    // Team views exist for whoever may read other people's journals.
    journalApi.team().then(() => setTeamAllowed(true)).catch(() => setTeamAllowed(false));
  }, []);

  const tabs: [Tab, string][] = [
    ["today", "Today"],
    ["mine", "My journal"],
    ...(teamAllowed ? ([["team", "Team"]] as [Tab, string][]) : []),
    ["week", "Week"],
    ...(isAdmin ? ([["settings", "Settings"]] as [Tab, string][]) : []),
  ];

  return (
    <div className="page jr-page">
      <div className="page-head">
        <h1>Daily journal</h1>
        <p className="sub">Two minutes at the end of the day: what got done, tomorrow&apos;s focus, anything blocking you.</p>
      </div>
      <div className="cm-tabs inbox-tabs jr-tabs" role="tablist" aria-label="Journal">
        {tabs.map(([t, label]) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={`cm-tab${tab === t ? " on" : ""}`} onClick={() => setTab(t)}>
            {label}
          </button>
        ))}
      </div>
      {tab === "today" && <TodayTab teamAllowed={teamAllowed} onOpenTeam={() => setTab("team")} />}
      {tab === "mine" && <MineTab />}
      {tab === "team" && teamAllowed && <TeamTab />}
      {tab === "week" && <WeekTab />}
      {tab === "settings" && isAdmin && <SettingsTab />}
    </div>
  );
}

/* ---------------------------- Today ---------------------------------- */

function TodayTab({ teamAllowed, onOpenTeam }: { teamAllowed: boolean; onOpenTeam: () => void }) {
  const [date, setDate] = useState<string>("");
  const [data, setData] = useState<JournalToday | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [openBlockers, setOpenBlockers] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Form state
  const [done, setDone] = useState("");
  const [plan, setPlan] = useState("");
  const [win, setWin] = useState("");
  const [blockers, setBlockers] = useState("");
  const [blockerUserId, setBlockerUserId] = useState("");
  const [blockerTaskId, setBlockerTaskId] = useState("");
  const [mood, setMood] = useState<number | null>(null);
  const [energy, setEnergy] = useState<"low" | "ok" | "high" | null>(null);
  const [moodShared, setMoodShared] = useState(false);
  const [privateNote, setPrivateNote] = useState("");
  const [doneIds, setDoneIds] = useState<string[]>([]);
  const [planIds, setPlanIds] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);

  const fill = (r: JournalToday) => {
    const e = r.entry;
    setDone(e?.done ?? "");
    setPlan(e?.plan ?? "");
    setWin(e?.win ?? "");
    setBlockers(e?.blockers ?? "");
    setBlockerUserId(e?.blocker?.person?.id ?? "");
    setBlockerTaskId(e?.blocker?.task?.id ?? "");
    setMood(e?.mood ?? null);
    setEnergy((e?.energy as "low" | "ok" | "high" | null) ?? null);
    setMoodShared(e?.moodShared ?? false);
    setPrivateNote(e?.privateNote ?? "");
    setDoneIds(e ? e.tasks.filter((t) => t.kind === "done").map((t) => t.id) : []);
    setPlanIds(e ? e.tasks.filter((t) => t.kind === "planned").map((t) => t.id) : []);
    setDirty(false);
  };

  const load = useCallback((d?: string) => {
    journalApi
      .today(d)
      .then((r) => {
        setData(r);
        setDate(r.date);
        fill(r);
        setError("");
      })
      .catch((err) => setError(errText(err, "Couldn't load your journal.")));
  }, []);

  useEffect(() => {
    load();
    workspacesApi.members().then((r) => setMembers(r.members.filter((m) => m.status === "active"))).catch(() => undefined);
  }, [load]);
  useEffect(() => {
    if (teamAllowed) journalApi.blockers().then((r) => setOpenBlockers(r.entries.filter((e) => e.canResolveBlocker).length)).catch(() => undefined);
  }, [teamAllowed]);

  useRealtime(
    (e) => {
      // Today shows only the caller's own entry: ignore everyone else's saves.
      if (e.type === "journal.changed" && !dirty && date && (!e.payload.userId || e.payload.userId === getUser()?.id)) load(date);
    },
    [dirty, date],
  );

  // Every task we can show by name: suggestions plus already-linked tasks.
  const taskNames = useMemo(() => {
    const m = new Map<string, JournalSuggestion>();
    if (!data) return m;
    const s = data.suggestions;
    for (const t of [...s.completed, ...s.worked, ...s.carryOver, ...s.dueSoon]) if (!m.has(t.id)) m.set(t.id, t);
    for (const t of data.entry?.tasks ?? []) if (!m.has(t.id)) m.set(t.id, { id: t.id, name: t.name, listName: t.listName });
    return m;
  }, [data]);

  if (error && !data) return <div className="form-error">{error}</div>;
  if (!data) return <div className="card jr-card"><div className="skel" style={{ height: 120 }} /></div>;

  const entry = data.entry;
  const posted = entry?.status === "posted";
  const s = data.suggestions;
  const toggle = (list: string[], set: (v: string[]) => void, id: string, max = 20) => {
    setDirty(true);
    if (list.includes(id)) set(list.filter((x) => x !== id));
    else if (list.length < max) set([...list, id]);
    else showToast(`Keep it to ${max} at most.`);
  };

  const save = (post: boolean) => {
    if (busy) return;
    setBusy(true);
    const body: JournalSaveBody = {
      done, plan, win, blockers,
      blockerUserId: blockers.trim() ? blockerUserId || null : null,
      blockerTaskId: blockers.trim() ? blockerTaskId || null : null,
      mood, energy, moodShared, privateNote,
      doneTaskIds: doneIds,
      plannedTaskIds: planIds,
      ...(post ? { post: true } : {}),
    };
    journalApi
      .save(date, body)
      .then((r) => {
        showToast(post && !posted ? "Posted. Nice work today." : "Saved.");
        setData({ ...data, entry: r.entry });
        setDirty(false);
        if (post) load(date);
      })
      .catch((err) => showToast(errText(err, "Couldn't save your journal.")))
      .finally(() => setBusy(false));
  };

  const canGoBack = date > addDays(data.today, -7);
  const canGoForward = date < data.today;
  const isFriday = new Date(`${date}T12:00:00Z`).getUTCDay() === 5;

  return (
    <div className="jr-today">
      <div className="jr-daybar">
        <button type="button" className="icon-btn" aria-label="Previous day" disabled={!canGoBack} onClick={() => load(addDays(date, -1))}>{Icons.chevronLeft}</button>
        <div className="jr-daybar-mid">
          <strong>{date === data.today ? "Today" : dayLabel(date)}</strong>
          <span className="muted">{date === data.today ? dayLabel(date) : "Writing a past day"}</span>
        </div>
        <button type="button" className="icon-btn" aria-label="Next day" disabled={!canGoForward} onClick={() => load(addDays(date, 1))}>{Icons.chevronRight}</button>
        <span className={`ts-chip ${posted ? "approved" : "draft"}`}>{posted ? <>{Icons.check} Posted</> : entry ? "Draft" : "Not started"}</span>
        {data.streak > 0 && <span className="jr-streak" title="Your personal streak of workdays with a posted entry. Only you see this.">🔥 {data.streak} day{data.streak === 1 ? "" : "s"}</span>}
      </div>

      {(data.onLeave || !data.isWorkday) && (
        <div className="jr-note">{data.onLeave ? "You're on leave this day: no entry is expected." : "Not a workday: writing is optional."}</div>
      )}
      {teamAllowed && openBlockers > 0 && (
        <button type="button" className="jr-alert" onClick={onOpenTeam}>
          {Icons.flag} {openBlockers} open blocker{openBlockers === 1 ? "" : "s"} you can help with. Open the team view
        </button>
      )}

      <section className="card jr-card">
        <div className="jr-q">
          <h3>What did you get done?</h3>
          {s.trackedSeconds > 0 && <span className="muted jr-tracked">{Icons.clock} {formatDuration(s.trackedSeconds)} tracked</span>}
        </div>
        {(s.completed.length > 0 || s.worked.length > 0) && (
          <div className="jr-suggest">
            <span className="muted">From your day, tap to include:</span>
            <div className="chips">
              {s.completed.map((t) => (
                <button key={`c${t.id}`} type="button" className={`chip${doneIds.includes(t.id) ? " active" : ""}`} onClick={() => toggle(doneIds, setDoneIds, t.id)} title={t.listName}>
                  {Icons.checkCircle} {t.name}
                </button>
              ))}
              {s.worked.filter((t) => !s.completed.some((c) => c.id === t.id)).map((t) => (
                <button key={`w${t.id}`} type="button" className={`chip${doneIds.includes(t.id) ? " active" : ""}`} onClick={() => toggle(doneIds, setDoneIds, t.id)} title={t.listName}>
                  {Icons.clock} {t.name} · {formatDuration(t.seconds ?? 0)}
                </button>
              ))}
            </div>
          </div>
        )}
        <LinkedChips ids={doneIds} names={taskNames} suggested={new Set([...s.completed, ...s.worked].map((t) => t.id))} onRemove={(id) => toggle(doneIds, setDoneIds, id)} />
        <textarea className="input jr-text" rows={3} value={done} maxLength={4000} placeholder="Shipped the invoice run, met two suppliers, fixed the login bug…" onChange={(e) => { setDone(e.target.value); setDirty(true); }} />
      </section>

      <section className="card jr-card">
        <div className="jr-q"><h3>What&apos;s your focus for tomorrow?</h3><span className="muted">1 to 3 things</span></div>
        {(s.carryOver.length > 0 || s.dueSoon.length > 0) && (
          <div className="jr-suggest">
            <div className="chips">
              {s.carryOver.map((t) => (
                <button key={`k${t.id}`} type="button" className={`chip${planIds.includes(t.id) ? " active" : ""}`} onClick={() => toggle(planIds, setPlanIds, t.id, 5)} title="From your last focus, not finished yet">
                  {Icons.repeat} {t.name}
                </button>
              ))}
              {s.dueSoon.filter((t) => !s.carryOver.some((c) => c.id === t.id)).map((t) => (
                <button key={`d${t.id}`} type="button" className={`chip${planIds.includes(t.id) ? " active" : ""}`} onClick={() => toggle(planIds, setPlanIds, t.id, 5)} title="One of your open tasks">
                  {Icons.calendar} {t.name}
                </button>
              ))}
            </div>
          </div>
        )}
        <LinkedChips ids={planIds} names={taskNames} suggested={new Set([...s.carryOver, ...s.dueSoon].map((t) => t.id))} onRemove={(id) => toggle(planIds, setPlanIds, id, 5)} />
        <textarea className="input jr-text" rows={2} value={plan} maxLength={4000} placeholder="Finish the Q1 budget; call the landlord" onChange={(e) => { setPlan(e.target.value); setDirty(true); }} />
      </section>

      <section className="card jr-card">
        <div className="jr-q"><h3>Anything blocking you?</h3><span className="muted">Optional. Your department head is told.</span></div>
        <textarea className="input jr-text" rows={2} value={blockers} maxLength={4000} placeholder="Waiting for bank statements from finance" onChange={(e) => { setBlockers(e.target.value); setDirty(true); }} />
        {blockers.trim() && (
          <div className="jr-row2">
            <label className="field">
              <span className="label">Who can help? (optional)</span>
              <select className="input" value={blockerUserId} onChange={(e) => { setBlockerUserId(e.target.value); setDirty(true); }}>
                <option value="">Nobody in particular</option>
                {members.map((m) => <option key={m.id} value={m.id}>{m.fullName}</option>)}
              </select>
            </label>
            <label className="field">
              <span className="label">Which task? (optional)</span>
              <select className="input" value={blockerTaskId} onChange={(e) => { setBlockerTaskId(e.target.value); setDirty(true); }}>
                <option value="">No task</option>
                {[...taskNames.values()].map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          </div>
        )}
        {entry?.blocker && (
          <p className="muted jr-small">
            {entry.blocker.open ? <>{Icons.flag} Raised {timeAgo(entry.blocker.raisedAt)}. It stays open until resolved.</> : entry.blocker.resolvedAt ? <>{Icons.check} Resolved{entry.blocker.resolvedBy ? ` by ${entry.blocker.resolvedBy.fullName}` : ""}.</> : null}
            {entry.blocker.open && entry.canResolveBlocker && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => journalApi.resolveBlocker(entry.id).then(() => load(date)).catch((err) => showToast(errText(err, "Couldn't resolve.")))}>Mark resolved</button>
            )}
          </p>
        )}
      </section>

      <section className="card jr-card">
        <div className="jr-q"><h3>{isFriday ? "One win or thing you learned this week" : "A win or something you learned"}</h3><span className="muted">Optional</span></div>
        <input className="input" value={win} maxLength={4000} placeholder="Closed the Acme deal" onChange={(e) => { setWin(e.target.value); setDirty(true); }} />
      </section>

      <section className="card jr-card jr-private">
        <div className="jr-q"><h3>{Icons.lock} Just for you</h3><span className="muted">Private by default</span></div>
        <div className="jr-moods" role="radiogroup" aria-label="How was today?">
          {MOODS.map((m) => (
            <button key={m.v} type="button" role="radio" aria-checked={mood === m.v} className={`jr-mood${mood === m.v ? " on" : ""}`} onClick={() => { setMood(mood === m.v ? null : m.v); setDirty(true); }}>
              <span className="jr-mood-e">{m.e}</span>
              <span className="jr-mood-l">{m.l}</span>
            </button>
          ))}
        </div>
        <div className="chips jr-energy">
          {ENERGY.map((x) => (
            <button key={x.v} type="button" className={`chip${energy === x.v ? " active" : ""}`} onClick={() => { setEnergy(energy === x.v ? null : x.v); setDirty(true); }}>{x.l}</button>
          ))}
        </div>
        <label className="jr-check">
          <input type="checkbox" checked={moodShared} onChange={(e) => { setMoodShared(e.target.checked); setDirty(true); }} />
          <span>Share my mood with my managers <span className="muted">(admins and my department head). Teams only ever see an anonymous average.</span></span>
        </label>
        <textarea className="input jr-text" rows={2} value={privateNote} maxLength={4000} placeholder="A private note only you will ever read" onChange={(e) => { setPrivateNote(e.target.value); setDirty(true); }} />
      </section>

      <div className="jr-actions">
        {!posted && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => save(false)}>Save draft</button>}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => save(true)}>{posted ? "Update" : "Post"}</button>
      </div>
      {posted && entry && (entry.comments.length > 0 || entry.reactions.length > 0) && (
        <div className="card jr-card"><Feedback entry={entry} onChanged={() => load(date)} /></div>
      )}
    </div>
  );
}

function LinkedChips({ ids, names, suggested, onRemove }: { ids: string[]; names: Map<string, JournalSuggestion>; suggested: Set<string>; onRemove: (id: string) => void }) {
  const extra = ids.filter((id) => !suggested.has(id));
  if (!extra.length) return null;
  return (
    <div className="chips jr-linked">
      {extra.map((id) => (
        <button key={id} type="button" className="chip active" onClick={() => onRemove(id)} title="Remove">
          {names.get(id)?.name ?? "Task"} {Icons.close}
        </button>
      ))}
    </div>
  );
}

/* ---------------------------- Entry card ----------------------------- */

function EntryCard({ entry, onChanged, showUser = true }: { entry: JournalEntry; onChanged: () => void; showUser?: boolean }) {
  const router = useRouter();
  const done = entry.tasks.filter((t) => t.kind === "done");
  const planned = entry.tasks.filter((t) => t.kind === "planned");
  const mood = entry.mood ? MOODS[entry.mood - 1] : null;
  const openTask = (t: { id: string; listId?: string }) => router.push(t.listId ? `/list?id=${t.listId}&task=${t.id}` : `/list?task=${t.id}`);
  return (
    <article className={`card jr-entry${entry.blocker?.open ? " blocked" : ""}`}>
      <header className="jr-entry-head">
        {showUser && <Avatar name={entry.user.fullName} id={entry.user.id} avatarUrl={entry.user.avatarUrl} />}
        <div className="jr-entry-who">
          {showUser && <strong>{entry.user.fullName}</strong>}
          <span className="muted">{shortDay(entry.date)}{entry.status === "draft" ? " · draft" : ""}{entry.trackedSeconds ? ` · ${formatDuration(entry.trackedSeconds)} tracked` : ""}</span>
        </div>
        {mood && <span className="jr-entry-mood" title={`${mood.l}${entry.energy ? ` · ${entry.energy} energy` : ""}`}>{mood.e}</span>}
      </header>
      {(entry.done || done.length > 0) && (
        <div className="jr-block">
          <div className="jr-block-t">Done</div>
          {entry.done && <p className="jr-pre">{entry.done}</p>}
          {done.length > 0 && <div className="chips">{done.map((t) => <button key={t.id} type="button" className="chip" onClick={() => openTask(t)}>{t.completed ? Icons.checkCircle : Icons.circle} {t.name}</button>)}</div>}
        </div>
      )}
      {(entry.plan || planned.length > 0) && (
        <div className="jr-block">
          <div className="jr-block-t">Next</div>
          {entry.plan && <p className="jr-pre">{entry.plan}</p>}
          {planned.length > 0 && <div className="chips">{planned.map((t) => <button key={t.id} type="button" className="chip" onClick={() => openTask(t)}>{t.completed ? Icons.checkCircle : Icons.circle} {t.name}</button>)}</div>}
        </div>
      )}
      {entry.blockers && (
        <div className={`jr-block jr-blocker${entry.blocker?.open ? " open" : ""}`}>
          <div className="jr-block-t">{Icons.flag} Blocker{entry.blocker?.open ? "" : " (resolved)"}</div>
          <p className="jr-pre">{entry.blockers}</p>
          <p className="muted jr-small">
            {entry.blocker?.person && <>Needs {entry.blocker.person.fullName}. </>}
            {entry.blocker?.task && <>On <button type="button" className="jr-link" onClick={() => openTask(entry.blocker!.task!)}>{entry.blocker.task.name}</button>. </>}
            {!entry.blocker?.open && entry.blocker?.resolvedBy && <>Resolved by {entry.blocker.resolvedBy.fullName}.</>}
          </p>
          {entry.canResolveBlocker && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => journalApi.resolveBlocker(entry.id).then(onChanged).catch((err) => showToast(errText(err, "Couldn't resolve.")))}>{Icons.check} Mark resolved</button>
          )}
        </div>
      )}
      {entry.win && <div className="jr-block"><div className="jr-block-t">🏆 Win</div><p className="jr-pre">{entry.win}</p></div>}
      {entry.privateNote && <div className="jr-block jr-private-note"><div className="jr-block-t">{Icons.lock} Private note</div><p className="jr-pre">{entry.privateNote}</p></div>}
      {entry.status === "posted" && <Feedback entry={entry} onChanged={onChanged} />}
    </article>
  );
}

function Feedback({ entry, onChanged }: { entry: JournalEntry; onChanged: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const counts = new Map(entry.reactions.map((r) => [r.emoji, r]));
  const send = () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    journalApi.comment(entry.id, text.trim()).then(() => { setText(""); onChanged(); }).catch((err) => showToast(errText(err, "Couldn't comment."))).finally(() => setBusy(false));
  };
  return (
    <div className="jr-feedback">
      <div className="jr-reactions">
        {REACTIONS.map((e) => {
          const r = counts.get(e);
          return (
            <button key={e} type="button" className={`jr-react${r?.mine ? " on" : ""}`} onClick={() => journalApi.react(entry.id, e).then(onChanged).catch(() => undefined)} aria-label={`React ${e}`}>
              {e}{r ? <span>{r.count}</span> : null}
            </button>
          );
        })}
      </div>
      {entry.comments.map((c) => (
        <div key={c.id} className="jr-comment">
          <Avatar name={c.user.fullName} id={c.user.id} avatarUrl={c.user.avatarUrl} />
          <div><strong>{c.user.fullName}</strong> <span className="muted">{timeAgo(c.createdAt)}</span><p className="jr-pre">{c.body}</p></div>
        </div>
      ))}
      <div className="jr-comment-new">
        <input className="input" value={text} placeholder="Say something encouraging or offer help" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") send(); }} />
        <button type="button" className="btn btn-ghost" disabled={busy || !text.trim()} onClick={send}>{Icons.send}</button>
      </div>
    </div>
  );
}

/* ---------------------------- My journal ------------------------------ */

function MineTab() {
  const [entries, setEntries] = useState<JournalEntry[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    journalApi.mine().then((r) => setEntries(r.entries)).catch((err) => setError(errText(err, "Couldn't load your journal.")));
  }, []);
  useEffect(load, [load]);
  if (error) return <div className="form-error">{error}</div>;
  if (!entries) return <div className="card jr-card"><div className="skel" style={{ height: 120 }} /></div>;
  if (!entries.length) {
    return <div className="card empty-state"><div className="empty-ic">{Icons.book}</div><h3>No entries yet</h3><p>Your first entry starts on the Today tab.</p></div>;
  }
  const moods = entries.filter((e) => e.mood).slice(0, 30).reverse();
  return (
    <div className="jr-list">
      {moods.length > 1 && (
        <div className="card jr-card">
          <div className="jr-q"><h3>Your mood</h3><span className="muted">Only you see this</span></div>
          <div className="jr-moodstrip">
            {moods.map((e) => <span key={e.id} title={`${shortDay(e.date)}: ${MOODS[(e.mood ?? 3) - 1].l}`} className={`jr-moodbar m${e.mood}`} style={{ height: `${(e.mood ?? 0) * 8}px` }} />)}
          </div>
        </div>
      )}
      {entries.map((e) => <EntryCard key={e.id} entry={e} onChanged={load} showUser={false} />)}
    </div>
  );
}

/* ---------------------------- Team ------------------------------------ */

function TeamTab() {
  const [date, setDate] = useState("");
  const [team, setTeam] = useState<JournalTeam | null>(null);
  const [blockers, setBlockers] = useState<JournalEntry[]>([]);
  const [error, setError] = useState("");
  const load = useCallback((d?: string) => {
    journalApi.team(d).then((r) => { setTeam(r); setDate(r.date); setError(""); }).catch((err) => setError(errText(err, "Couldn't load the team.")));
    journalApi.blockers().then((r) => setBlockers(r.entries)).catch(() => undefined);
  }, []);
  useEffect(() => load(), [load]);
  useRealtime((e) => { if (e.type === "journal.changed" && date) load(date); }, [date]);
  if (error) return <div className="form-error">{error}</div>;
  if (!team) return <div className="card jr-card"><div className="skel" style={{ height: 160 }} /></div>;
  const c = team.counts;
  const STATE: Record<string, string> = { posted: "Posted", missing: "Not yet", on_leave: "On leave", off: "Day off" };
  return (
    <div className="jr-team">
      <div className="jr-daybar">
        <button type="button" className="icon-btn" aria-label="Previous day" onClick={() => load(addDays(date, -1))}>{Icons.chevronLeft}</button>
        <div className="jr-daybar-mid"><strong>{date === team.today ? "Today" : dayLabel(date)}</strong><span className="muted">{c.posted} of {c.expected} posted{c.onLeave ? ` · ${c.onLeave} on leave` : ""}</span></div>
        <button type="button" className="icon-btn" aria-label="Next day" disabled={date >= team.today} onClick={() => load(addDays(date, 1))}>{Icons.chevronRight}</button>
        <span className="jr-moodavg" title={team.mood.average === null ? `Shown when at least ${team.mood.minimum ?? 5} people answer` : "Anonymous average of everyone who answered"}>
          {team.mood.average === null ? `Mood: ${team.mood.responses} answers` : `Mood ${MOODS[Math.round(team.mood.average) - 1].e} ${team.mood.average}`}
        </span>
      </div>

      {blockers.length > 0 && (
        <section>
          <h3 className="jr-h">{Icons.flag} Open blockers ({blockers.length})</h3>
          <div className="jr-list">{blockers.map((e) => <EntryCard key={e.id} entry={e} onChanged={() => load(date)} />)}</div>
        </section>
      )}

      <h3 className="jr-h">Check-ins</h3>
      <div className="jr-list">
        {team.rows.filter((r) => r.entry && !blockers.some((b) => b.id === r.entry!.id)).map((r) => <EntryCard key={r.entry!.id} entry={r.entry!} onChanged={() => load(date)} />)}
      </div>
      {team.rows.some((r) => !r.entry) && (
        <div className="card jr-roster">
          {team.rows.filter((r) => !r.entry).map((r) => (
            <div key={r.user.id} className="jr-roster-row">
              <Avatar name={r.user.fullName} id={r.user.id} avatarUrl={r.user.avatarUrl} />
              <span className="jr-roster-name">{r.user.fullName}</span>
              <span className={`jr-state ${r.state}`}>{STATE[r.state]}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------------------- Week ------------------------------------ */

function WeekTab() {
  const [week, setWeek] = useState<JournalWeek | null>(null);
  const [error, setError] = useState("");
  const load = useCallback((ws?: string) => {
    journalApi.week(ws).then(setWeek).catch((err) => setError(errText(err, "Couldn't load the week.")));
  }, []);
  useEffect(() => load(), [load]);
  if (error) return <div className="form-error">{error}</div>;
  if (!week) return <div className="card jr-card"><div className="skel" style={{ height: 160 }} /></div>;
  const m = week.mine;
  const copy = () => {
    const lines = [
      `Week of ${shortDay(week.weekStart)}`,
      ...(m.wins.length ? ["", "Wins:", ...m.wins.map((w) => `- ${w.win}`)] : []),
      ...(m.finishedTasks.length ? ["", "Finished:", ...m.finishedTasks.map((t) => `- ${t.name} (${t.listName})`)] : []),
      ...(m.hoursByList.length ? ["", "Time:", ...m.hoursByList.map((h) => `- ${h.listName}: ${formatDuration(h.seconds)}`)] : []),
    ];
    navigator.clipboard?.writeText(lines.join("\n")).then(() => showToast("Copied: paste it into a doc or your review.")).catch(() => undefined);
  };
  return (
    <div className="jr-week">
      <div className="jr-daybar">
        <button type="button" className="icon-btn" aria-label="Previous week" onClick={() => load(addDays(week.weekStart, -7))}>{Icons.chevronLeft}</button>
        <div className="jr-daybar-mid"><strong>Week of {shortDay(week.weekStart)}</strong><span className="muted">to {shortDay(week.weekEnd)}</span></div>
        <button type="button" className="icon-btn" aria-label="Next week" onClick={() => load(addDays(week.weekStart, 7))}>{Icons.chevronRight}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={copy}>{Icons.copy} Copy my week</button>
      </div>
      <div className="grid-2 jr-grid">
        <div className="card jr-card">
          <h3>🏆 Wins</h3>
          {m.wins.length ? <ul className="jr-ul">{m.wins.map((w) => <li key={w.date}><span className="muted">{shortDay(w.date)}</span> {w.win}</li>)}</ul> : <p className="muted">No wins written this week yet.</p>}
          <h3>{Icons.checkCircle} Finished ({m.finishedTasks.length})</h3>
          {m.finishedTasks.length ? <ul className="jr-ul">{m.finishedTasks.map((t) => <li key={t.id}>{t.name} <span className="muted">· {t.listName}</span></li>)}</ul> : <p className="muted">Nothing marked done yet.</p>}
        </div>
        <div className="card jr-card">
          <h3>{Icons.clock} Time by list</h3>
          {m.hoursByList.length ? <ul className="jr-ul">{m.hoursByList.map((h) => <li key={h.listName}>{h.listName} <span className="muted">· {formatDuration(h.seconds)}</span></li>)}</ul> : <p className="muted">No time tracked.</p>}
          <p className="muted">{m.entries.filter((e) => e.status === "posted").length} entries posted{m.openBlockers ? ` · ${m.openBlockers} blocker${m.openBlockers === 1 ? "" : "s"} still open` : ""}</p>
        </div>
      </div>
      {week.team && week.team.length > 0 && (
        <div className="card jr-roster">
          <h3>Team this week</h3>
          {week.team.map((t) => (
            <div key={t.user.id} className="jr-roster-row">
              <Avatar name={t.user.fullName} id={t.user.id} avatarUrl={t.user.avatarUrl} />
              <span className="jr-roster-name">{t.user.fullName}</span>
              <span className="muted">{t.posted} of {t.expected} days</span>
              {t.openBlockers > 0 && <span className="jr-state missing">{t.openBlockers} blocked</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------------------- Settings -------------------------------- */

function SettingsTab() {
  const [s, setS] = useState<JournalSettings | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { journalApi.settings().then(setS).catch(() => undefined); }, []);
  if (!s) return <div className="card jr-card"><div className="skel" style={{ height: 120 }} /></div>;
  const save = () => {
    setBusy(true);
    journalApi.updateSettings(s).then((r) => { setS(r); showToast("Journal settings saved."); }).catch((err) => showToast(errText(err, "Couldn't save."))).finally(() => setBusy(false));
  };
  return (
    <div className="card jr-card jr-settings">
      <label className="field">
        <span className="label">Who reads check-ins</span>
        <select className="input" value={s.visibility} onChange={(e) => setS({ ...s, visibility: e.target.value as JournalSettings["visibility"] })}>
          <option value="workspace">Everyone in the workspace (not guests)</option>
          <option value="managers">Only admins and each person&apos;s department head</option>
        </select>
        <span className="muted jr-small">Private notes are never shared. Mood is shared only when a person chooses to, and only with their managers.</span>
      </label>
      <div className="jr-row2">
        <label className="field">
          <span className="label">End-of-day reminder</span>
          <input className="input" type="time" value={s.reminderTime} onChange={(e) => setS({ ...s, reminderTime: e.target.value })} />
        </label>
        <label className="field">
          <span className="label">Time zone</span>
          <input className="input" value={s.timezone} onChange={(e) => setS({ ...s, timezone: e.target.value })} />
        </label>
      </div>
      <label className="jr-check"><input type="checkbox" checked={s.reminders} onChange={(e) => setS({ ...s, reminders: e.target.checked })} /> <span>Remind people in their inbox once a day if they haven&apos;t posted</span></label>
      <div className="field">
        <span className="label">Workdays (days a check-in is expected)</span>
        <div className="chips">
          {WEEKDAYS.map((d, i) => {
            const v = i + 1;
            const on = s.workdays.includes(v);
            return <button key={d} type="button" className={`chip${on ? " active" : ""}`} onClick={() => setS({ ...s, workdays: on ? s.workdays.filter((x) => x !== v) : [...s.workdays, v].sort() })}>{d}</button>;
          })}
        </div>
      </div>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>Save settings</button>
    </div>
  );
}
