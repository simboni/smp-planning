"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { getUser, journalApi, type JournalToday } from "@/lib/api";
import { Icons } from "@/components/icons";
import { useRealtime } from "@/lib/realtime";

/**
 * Home card for the Daily Journal: today's state (not started · draft ·
 * posted), the personal streak (only the owner sees it), and a one-tap way in.
 * Stays quiet on days off and while on leave.
 */
export function JournalHomeCard() {
  const [data, setData] = useState<JournalToday | null>(null);
  const load = () => journalApi.today().then(setData).catch(() => setData(null));
  useEffect(() => {
    load();
  }, []);
  useRealtime((e) => {
    // Only this person's own entry changes the card (state, streak).
    if (e.type === "journal.changed" && (!e.payload.userId || e.payload.userId === getUser()?.id)) load();
  }, []);
  if (!data || ((!data.isWorkday || data.onLeave) && !data.entry)) return null;
  const posted = data.entry?.status === "posted";
  return (
    <div className={`card jr-home${posted ? " done" : ""}`}>
      <span className="jr-home-ic">{posted ? Icons.checkCircle : Icons.book}</span>
      <span className="jr-home-body">
        <span className="jr-home-title">
          {posted ? "Today's journal is posted" : data.entry ? "Your journal draft is waiting" : "Today's journal"}
        </span>
        <span className="muted">
          {posted
            ? "Nice work. Comments from your team will show up in your inbox."
            : "Two minutes: what got done, tomorrow's focus, anything blocking you."}
          {data.streak > 0 ? ` 🔥 ${data.streak}-day streak.` : ""}
        </span>
      </span>
      <Link href="/journal" className={`btn ${posted ? "btn-ghost" : "btn-primary"} btn-sm`}>
        {posted ? "Open" : data.entry ? "Finish" : "Write"}
      </Link>
    </div>
  );
}
