"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { getUser, journalApi, type JournalEntry, type JournalTeam, type JournalToday } from "@/lib/api";
import { Icons } from "@/components/icons";
import { Avatar } from "@/components/Avatar";
import { useRealtime } from "@/lib/realtime";
import { firstName, formatDuration, timeAgo } from "@/lib/format";

/**
 * Daily Journal on Home, right under the greeting.
 *
 * Left: YOUR day. Once posted or drafted, it shows what you wrote (done,
 * tomorrow's focus, any open blocker). Before you write, it shows what
 * StackUp already collected today (tasks finished, time tracked, carry-over),
 * so the card is never an empty prompt.
 *
 * Right: the TEAM's day, for people allowed to read other journals (admins,
 * department heads, or everyone when the workspace is open): who has posted,
 * open blockers first, then the latest highlights.
 *
 * Mood and private notes never appear here. The streak is only ever yours.
 */
export function JournalHomeCard() {
  const [me, setMe] = useState<JournalToday | null>(null);
  const [team, setTeam] = useState<JournalTeam | null>(null);
  const [loaded, setLoaded] = useState(false);
  const teamAllowed = useRef<boolean | null>(null);

  const load = useCallback(() => {
    const mine = journalApi.today().then(setMe).catch(() => setMe(null));
    // A 403 means this workspace keeps journals private to managers: stop asking.
    const theirs =
      teamAllowed.current === false
        ? Promise.resolve()
        : journalApi
            .team()
            .then((t) => {
              teamAllowed.current = true;
              setTeam(t);
            })
            .catch(() => {
              teamAllowed.current = false;
              setTeam(null);
            });
    Promise.all([mine, theirs]).finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Anyone's post can change the team side; debounce bursts of events.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  useRealtime((e) => {
    if (e.type !== "journal.changed") return;
    const mineChanged = !e.payload.userId || e.payload.userId === getUser()?.id;
    if (!mineChanged && !teamAllowed.current) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(load, 400);
  }, []);

  if (!loaded) {
    return (
      <div className="card jh-card jh-skel" aria-hidden>
        <span className="skel" />
        <span className="skel" />
      </div>
    );
  }
  if (!me && !team) return null;

  const showTeam = !!team && team.counts.expected > 0;
  return (
    <section className={`card jh-card${showTeam && me ? " jh-two" : ""}`} aria-label="Daily journal">
      <header className="jh-head">
        <span className="jh-head-ic">{Icons.book}</span>
        <div className="jh-head-t">
          <h3>Daily journal</h3>
          <span className="muted">{longDay(me?.date ?? team?.date)}</span>
        </div>
        {me && me.streak > 0 && (
          <span className="jh-streak" title="Your posting streak (only you see this)">🔥 {me.streak}</span>
        )}
        <Link href="/journal" className="btn btn-ghost btn-sm">Open</Link>
      </header>

      <div className="jh-body">
        {me && <MineBlock data={me} />}
        {showTeam && team && <TeamBlock team={team} />}
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- mine -- */

function MineBlock({ data }: { data: JournalToday }) {
  const e = data.entry;
  const offToday = !data.isWorkday || data.onLeave;

  if (e) {
    const posted = e.status === "posted";
    const done = bullets(e.done, 4);
    const plan = bullets(e.plan, 3);
    const doneTasks = e.tasks.filter((t) => t.kind === "done");
    const reacts = e.reactions.reduce((n, r) => n + r.count, 0);
    return (
      <div className="jh-mine">
        <div className="jh-sub">
          <span className={`jh-pill ${posted ? "ok" : "warn"}`}>{posted ? "Posted" : "Draft"}</span>
          <span className="muted">
            {posted && e.postedAt ? timeAgo(e.postedAt) : "Not posted yet"}
            {e.trackedSeconds > 0 && ` · ${formatDuration(e.trackedSeconds)} tracked`}
          </span>
        </div>

        {(done.length > 0 || doneTasks.length > 0) && (
          <div className="jh-sec">
            <span className="jh-label">Done</span>
            <ul className="jh-list">
              {done.length > 0
                ? done.map((l, i) => <li key={`d${i}`}>{l}</li>)
                : doneTasks.slice(0, 4).map((t) => <li key={t.id}>{t.name}</li>)}
            </ul>
          </div>
        )}
        {plan.length > 0 && (
          <div className="jh-sec">
            <span className="jh-label">Tomorrow</span>
            <ul className="jh-list">{plan.map((l, i) => <li key={`p${i}`}>{l}</li>)}</ul>
          </div>
        )}
        {e.win && (
          <p className="jh-win"><span aria-hidden>🏆</span> {e.win}</p>
        )}
        {e.blocker?.open && (
          <p className="jh-block">
            <span className="jh-pill bad">Blocked</span>{" "}
            {oneLine(e.blockers) || e.blocker.task?.name || "Waiting on something"}
            {e.blocker.person && <> · waiting on {firstName(e.blocker.person.fullName)}</>}
          </p>
        )}

        <div className="jh-foot">
          {posted ? (
            <span className="muted">
              {e.comments.length > 0 ? `💬 ${e.comments.length}` : "No comments yet"}
              {reacts > 0 && ` · ${e.reactions.map((r) => `${r.emoji} ${r.count}`).join(" ")}`}
            </span>
          ) : (
            <span className="muted">Your team sees it once you post.</span>
          )}
          <Link href="/journal" className={`btn ${posted ? "btn-soft" : "btn-primary"} btn-sm`}>
            {posted ? "Edit" : "Finish & post"}
          </Link>
        </div>
      </div>
    );
  }

  if (offToday) {
    return (
      <div className="jh-mine jh-quiet">
        <p className="jh-big">{data.onLeave ? "You're on leave today 🌴" : "Day off, no journal due 🌤️"}</p>
        <p className="muted">Enjoy it. Your streak is safe.</p>
        <LastEntry />
      </div>
    );
  }

  // Not written yet: show what StackUp already gathered, so writing is a review.
  const s = data.suggestions;
  const facts: { n: string; l: string }[] = [
    { n: String(s.completed.length), l: s.completed.length === 1 ? "task finished" : "tasks finished" },
    { n: s.trackedSeconds > 0 ? formatDuration(s.trackedSeconds) : "0h", l: "time tracked" },
    { n: String(s.carryOver.length + s.dueSoon.length), l: "lined up next" },
  ];
  const peek = [...s.completed, ...s.worked].slice(0, 3);
  return (
    <div className="jh-mine">
      <p className="jh-big">How did today go?</p>
      <div className="jh-facts">
        {facts.map((f) => (
          <span key={f.l} className="jh-fact"><b>{f.n}</b><span>{f.l}</span></span>
        ))}
      </div>
      {peek.length > 0 && (
        <div className="jh-sec">
          <span className="jh-label">Already filled in for you</span>
          <ul className="jh-list">
            {peek.map((t) => <li key={t.id}>{t.name} <span className="muted">· {t.listName}</span></li>)}
          </ul>
        </div>
      )}
      <div className="jh-foot">
        <span className="muted">Two minutes: done, tomorrow, anything blocking you.</span>
        <Link href="/journal" className="btn btn-primary btn-sm">Write today&apos;s entry</Link>
      </div>
    </div>
  );
}

/** On a day off, show the last thing you posted instead of an empty block. */
function LastEntry() {
  const [last, setLast] = useState<JournalEntry | null>(null);
  useEffect(() => {
    let live = true;
    journalApi
      .mine()
      .then((r) => {
        const posted = r.entries
          .filter((x) => x.status === "posted")
          .sort((a, b) => (a.date < b.date ? 1 : -1));
        if (live) setLast(posted[0] ?? null);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  if (!last) return null;
  const done = bullets(last.done, 3);
  const plan = bullets(last.plan, 2);
  return (
    <div className="jh-last">
      <span className="jh-label">Your last entry · {longDay(last.date)}</span>
      {done.length > 0 && <ul className="jh-list">{done.map((l, i) => <li key={i}>{l}</li>)}</ul>}
      {plan.length > 0 && (
        <p className="jh-next"><b>Next up:</b> {plan.join(" · ")}</p>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- team -- */

function TeamBlock({ team }: { team: JournalTeam }) {
  const me = getUser()?.id;
  const { expected, posted, blocked } = team.counts;
  const pct = expected ? Math.round((posted / expected) * 100) : 0;
  const rows = team.rows.filter((r) => r.user.id !== me);
  const blockedRows = rows.filter((r) => r.blocked && r.entry);
  const postedRows = rows
    .filter((r) => r.state === "posted" && r.entry && !r.blocked)
    .sort((a, b) => +new Date(b.entry!.postedAt ?? 0) - +new Date(a.entry!.postedAt ?? 0));
  const feed = [...blockedRows, ...postedRows].slice(0, 4);
  const missing = rows.filter((r) => r.state === "missing");

  return (
    <div className="jh-team">
      <div className="jh-sub">
        <span className="jh-label">Team today</span>
        <span className="muted">
          {posted}/{expected} posted
          {blocked > 0 && <> · <span className="jh-bad">{blocked} blocked</span></>}
        </span>
      </div>
      <div className="progress jh-prog" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${posted} of ${expected} posted`}>
        <span style={{ width: `${pct}%` }} />
      </div>

      {feed.length === 0 ? (
        <p className="muted jh-empty">No one else has posted yet today.</p>
      ) : (
        <ul className="jh-feed">
          {feed.map((r) => (
            <li key={r.user.id}>
              <Link href="/journal?tab=team" className="jh-feed-row">
                <Avatar name={r.user.fullName} id={r.user.id} avatarUrl={r.user.avatarUrl} className="avatar-sm" />
                <span className="jh-feed-body">
                  <span className="jh-feed-top">
                    <b>{firstName(r.user.fullName)}</b>
                    {r.blocked && <span className="jh-pill bad">Blocked</span>}
                    <span className="muted">{timeAgo(r.entry!.postedAt ?? r.entry!.updatedAt)}</span>
                  </span>
                  <span className="jh-feed-text">{highlight(r.entry!, r.blocked)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {missing.length > 0 && (
        <div className="jh-missing">
          <span className="jh-stack">
            {missing.slice(0, 5).map((r) => (
              <Avatar key={r.user.id} name={r.user.fullName} id={r.user.id} avatarUrl={r.user.avatarUrl} className="avatar-sm" title={r.user.fullName} />
            ))}
          </span>
          <span className="muted">{missing.length} yet to post</span>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------- helpers -- */

/** Journal text is free-form, usually a list. Turn it into clean bullet lines. */
function bullets(text: string | null | undefined, max: number): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•·]|\d+[.)]|\[[ xX]\])\s*/, "").trim())
    .filter(Boolean)
    .slice(0, max);
}

function oneLine(text: string | null | undefined): string {
  return bullets(text, 1)[0] ?? "";
}

function highlight(e: JournalEntry, blocked: boolean): string {
  if (blocked) return oneLine(e.blockers) || e.blocker?.task?.name || "Blocked";
  if (e.win) return `🏆 ${e.win}`;
  const d = bullets(e.done, 2);
  if (d.length) return d.join(" · ");
  const t = e.tasks.filter((x) => x.kind === "done").map((x) => x.name);
  return t.length ? t.slice(0, 2).join(" · ") : oneLine(e.plan) || "Posted";
}

function longDay(iso?: string): string {
  if (!iso) return "";
  const d = new Date(`${iso}T12:00:00`);
  return Number.isNaN(+d) ? iso : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
}
