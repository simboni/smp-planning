"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import {
  authApi,
  chatApi,
  clearTokens,
  eventsApi,
  getRefreshToken,
  hasLegacyRefreshToken,
  notificationTaskHref,
  getUser,
  getWorkspace,
  notificationsApi,
  reconcileWorkspaceSession,
  renewSession,
  setSessionExpiryHandler,
  setUser,
  setWorkspace,
  tasksApi,
  timeApi,
  workspacesApi,
  type AppNotification,
  type OnlineUser,
  type PublicUser,
  type RunningTimer,
  type WorkspaceSummary,
} from "@/lib/api";
import { useRealtime } from "@/lib/realtime";
import { startSessionActivityTracking } from "@/lib/session";
import {
  applyBranding,
  applyTheme,
  getTheme,
  resolvedTheme,
  setTheme,
  type Theme,
} from "@/lib/theme";
import {
  haptic,
  initBackButton,
  initDeepLinks,
  registerPush,
  syncStatusBar,
} from "@/lib/native";
import { CommandPalette } from "@/components/CommandPalette";
import { BuildWithAi, type CopilotMode } from "@/components/BuildWithAi";
import { SessionExpiryModal } from "@/components/SessionExpiryModal";
import { QuickTaskModal } from "@/components/QuickTaskModal";
import { HierarchyTree } from "@/components/HierarchyTree";
import { FavoritesNav } from "@/components/FavoritesNav";
import { Notepad } from "@/components/Notepad";
import { PullToRefresh } from "@/components/PullToRefresh";
import { Icons, StackMark, type IconKey } from "@/components/icons";
import { colorFor, elapsedSeconds, formatTimer, initials, timeAgo } from "@/lib/format";
import { Avatar } from "@/components/Avatar";
import { pageTitleClaimed, setDocTitle } from "@/lib/title";

interface NavItem {
  href: string;
  label: string;
  icon: IconKey;
}

/** Route-aware active check, shared by the sidebar and the native app bar. */
function isNavActive(item: NavItem, pathname: string): boolean {
  return (
    pathname === item.href ||
    pathname.startsWith(`${item.href}/`) ||
    (item.href === "/docs" && pathname === "/doc") ||
    (item.href === "/whiteboards" &&
      (pathname === "/whiteboard" || pathname === "/mindmap")) ||
    (item.href === "/forms" && pathname === "/form-builder") ||
    (item.href === "/goals" && pathname === "/goal") ||
    (item.href === "/portfolios" && pathname === "/portfolio") ||
    (item.href === "/dashboards" && pathname === "/dashboard-view") ||
    (item.href === "/people" &&
      (pathname === "/members" || pathname === "/teams" || pathname === "/hr"))
  );
}

// Tabs pinned to the native bottom bar; the rest lives in the Menu sheet.
/** Phone bottom tabs (the fifth, Browse, opens the sheet). docs/mobile-ui.md */
const APP_TABS: { href: string; label: string; icon: IconKey }[] = [
  { href: "/dashboard", label: "Home", icon: "home" },
  { href: "/my-work", label: "My Work", icon: "checkCircle" },
  { href: "/inbox", label: "Inbox", icon: "inbox" },
  { href: "/chat", label: "Chat", icon: "chat" },
];

/** Long-press on the Create button. */
const CREATE_ITEMS: { label: string; icon: IconKey; href?: string; action?: "task" | "copilot" }[] = [
  { label: "Task", icon: "checkCircle", action: "task" },
  { label: "Journal entry", icon: "book", href: "/journal" },
  { label: "Note", icon: "note", href: "/notes" },
  { label: "Doc", icon: "docs", href: "/docs" },
  { label: "Message", icon: "chat", href: "/chat" },
  { label: "Leave request", icon: "calendar", href: "/leave" },
  { label: "Build with Copilot", icon: "sparkles", action: "copilot" },
];

/** True while the page's own main heading is on screen below the phone app bar. */
function pageHeadingVisible(): boolean {
  if (typeof document === "undefined") return false;
  const h = document.querySelector<HTMLElement>("main .page-head h1, main .list-head h1, main > .page > h1");
  if (!h) return false;
  const bar = document.querySelector<HTMLElement>(".app-appbar");
  const barBottom = bar ? bar.getBoundingClientRect().bottom : 0;
  return h.getBoundingClientRect().bottom > barBottom;
}

/** No Create button where it would cover a composer or has nothing to add. */
const NO_FAB_PATHS = ["/chat", "/inbox", "/settings", "/journal", "/doc", "/whiteboard", "/mindmap", "/form-builder"];

/**
 * The sidebar, organized into functional bundles with headings. The native
 * bottom tab bar indexes the FLAT list positionally (PRIMARY_NAV[0..2] must
 * stay Home / My Work / Inbox), so the "Workspace" section must remain first
 * with those three leading.
 */
const NAV_SECTIONS: { title: string; items: NavItem[] }[] = [
  {
    title: "Workspace",
    items: [
      { href: "/dashboard", label: "Home", icon: "home" },
      { href: "/my-work", label: "My Work", icon: "checkCircle" },
      { href: "/journal", label: "Journal", icon: "book" },
      { href: "/inbox", label: "Inbox", icon: "inbox" },
      { href: "/chat", label: "Chat", icon: "chat" },
    ],
  },
  {
    title: "Organization",
    items: [
      { href: "/departments", label: "Departments", icon: "org" },
      { href: "/leave", label: "Leave", icon: "calendar" },
      { href: "/people", label: "People", icon: "team" },
    ],
  },
  {
    title: "Plan & Track",
    items: [
      { href: "/dashboards", label: "Dashboards", icon: "dashboards" },
      { href: "/goals", label: "Goals", icon: "goals" },
      { href: "/portfolios", label: "Portfolios", icon: "briefcase" },
      { href: "/workload", label: "Workload", icon: "workload" },
      { href: "/timesheet", label: "Timesheet", icon: "clock" },
    ],
  },
  {
    title: "Create & Share",
    items: [
      { href: "/docs", label: "Docs", icon: "docs" },
      { href: "/notes", label: "Notes", icon: "note" },
      { href: "/whiteboards", label: "Whiteboards", icon: "whiteboard" },
      { href: "/forms", label: "Forms", icon: "clipboard" },
      { href: "/templates", label: "Templates", icon: "copy" },
    ],
  },
  {
    title: "Admin",
    items: [{ href: "/settings", label: "Settings", icon: "settings" }],
  },
];

const PRIMARY_NAV: NavItem[] = NAV_SECTIONS.flatMap((s) => s.items);

export function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  const [user, setUserState] = useState<PublicUser | null>(null);
  const [workspace, setWorkspaceState] = useState<WorkspaceSummary | null>(null);
  // Guests can't open the Organization pages (People, Departments, HR, Leave
  // all refuse them), so don't offer the section.
  const visibleSections =
    workspace?.role === "guest"
      ? NAV_SECTIONS.filter((s) => s.title !== "Organization")
      : NAV_SECTIONS;

  const renderNavSection = (section: { title: string; items: NavItem[] }) => (
    <div key={section.title} className="nav-section">
      <div className="nav-title">{section.title}</div>
      {section.items.map((item) => {
        const active = isNavActive(item, pathname);
        return (
          <Link
            key={item.href}
            href={item.href}
            className={`navlink${active ? " active" : ""}`}
          >
            {Icons[item.icon]}
            {item.label}
            {item.href === "/inbox" && unreadCount > 0 && (
              <span className="nav-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>
            )}
            {item.href === "/chat" && chatUnread > 0 && (
              <span className="nav-badge">{chatUnread > 99 ? "99+" : chatUnread}</span>
            )}
          </Link>
        );
      })}
    </div>
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderMode, setBuilderMode] = useState<CopilotMode>("ask");
  const [builderPrompt, setBuilderPrompt] = useState("");
  const [sessionPrompt, setSessionPrompt] = useState<
    null | { resolve: (renewed: boolean) => void }
  >(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // Module 6 — notifications (bell + Inbox badge) and presence.
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [online, setOnline] = useState<OnlineUser[]>([]);
  const [bellOpen, setBellOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [theme, setThemeState] = useState<Theme>("system");

  // Native app shell (Capacitor) — layout.tsx sets data-app="native" early.
  const [native, setNative] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  // Phone bars slide away while scrolling down or typing (docs/mobile-ui.md).
  const [barsHidden, setBarsHidden] = useState(false);
  // The page shows its own large heading at the top; the bar title appears after it scrolls away.
  const [titleInPage, setTitleInPage] = useState(false);
  const fabHold = useRef(0);

  // Module 13 — total unread chat messages across all channels & DMs.
  const [chatUnread, setChatUnread] = useState(0);

  // Module 8 — the caller's running timer (global topbar chip).
  const [timer, setTimer] = useState<RunningTimer | null>(null);
  const [, setTimerTick] = useState(0); // 1s re-render while running
  const [stoppingTimer, setStoppingTimer] = useState(false);

  const loadTimer = (): void => {
    timeApi
      .runningTimer()
      .then((r) => setTimer(r.running))
      .catch(() => undefined);
  };

  useEffect(loadTimer, []);

  useRealtime((e) => {
    if (e.type === "time.changed") loadTimer();
  }, []);

  // Local 1s tick keeps the elapsed readout live.
  useEffect(() => {
    if (!timer) return;
    const t = setInterval(() => setTimerTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [timer]);

  const stopTimer = (): void => {
    if (stoppingTimer) return;
    setStoppingTimer(true);
    timeApi
      .stopTimer()
      .then(() => setTimer(null))
      .catch(() => loadTimer())
      .finally(() => setStoppingTimer(false));
  };

  const loadNotifications = (): void => {
    notificationsApi
      .list()
      .then((r) => {
        setNotifications(r.notifications ?? []);
        setUnreadCount(r.unreadCount ?? 0);
      })
      .catch(() => undefined);
  };
  const loadOnline = (): void => {
    eventsApi
      .online()
      .then((r) => setOnline(r.online ?? []))
      .catch(() => undefined);
  };
  const loadChatUnread = (): void => {
    chatApi
      .list()
      .then((r) => setChatUnread((r.channels ?? []).reduce((sum, c) => sum + (c.unread || 0), 0)))
      .catch(() => undefined);
  };

  useEffect(() => {
    loadNotifications();
    loadOnline();
    loadChatUnread();
  }, []);

  useRealtime((e) => {
    // The bus is workspace-wide: only refetch for this user's own notifications,
    // not once per connected client for every notification anyone receives.
    if (e.type === "notification.new" && (e.payload?.userId ?? getUser()?.id) === getUser()?.id) loadNotifications();
    if (e.type === "presence") loadOnline();
    if (e.type === "chat.message") loadChatUnread();
  }, []);

  // Refresh the chat badge when returning to any non-chat page (a channel
  // marks itself read on open, which lowers the total).
  useEffect(() => {
    if (!pathname.startsWith("/chat")) loadChatUnread();
  }, [pathname]);

  const markAllRead = (): void => {
    setNotifications((prev) =>
      prev.map((n) => (n.readAt ? n : { ...n, readAt: new Date().toISOString() })),
    );
    setUnreadCount(0);
    notificationsApi.markAllRead().catch(() => loadNotifications());
  };

  /** Mark one read, then jump to the task's list when we can resolve it. */
  const openNotification = (n: AppNotification): void => {
    setBellOpen(false);
    if (!n.readAt) {
      setNotifications((prev) =>
        prev.map((x) => (x.id === n.id ? { ...x, readAt: new Date().toISOString() } : x)),
      );
      setUnreadCount((c) => Math.max(0, c - 1));
      notificationsApi.markRead(n.id).catch(() => loadNotifications());
    }
    if (n.taskId) {
      tasksApi
        .get(n.taskId)
        .then((r) => router.push(notificationTaskHref(r.task.listId, r.task.id, n.kind)))
        .catch(() => undefined);
    }
  };

  // Hydrate identity + workspace from cache; fetch if missing.
  useEffect(() => {
    const cachedUser = getUser();
    const cachedWs = getWorkspace();
    if (cachedUser) setUserState(cachedUser);
    if (cachedWs) setWorkspaceState(cachedWs);

    if (!cachedUser) {
      authApi
        .me()
        .then((r) => {
          setUser(r.user);
          setUserState(r.user);
        })
        .catch(() => undefined);
    }
    // ALWAYS confirm the workspace from the server, not just when the cache
    // is empty: /workspaces/current is derived from the ACCESS TOKEN, so it
    // is the only source that can expose a cache that drifted to a different
    // workspace (the "someone else's workspace shows my folders" symptom).
    workspacesApi
      .current()
      .then((r) => {
        setWorkspace(r.workspace);
        setWorkspaceState(r.workspace);
      })
      .catch(() => undefined);
  }, []);

  // Theme: sync React state to the persisted choice (the no-flash script in
  // layout already set data-theme before paint).
  useEffect(() => {
    const t = getTheme();
    setThemeState(t);
    applyTheme(t);
  }, []);

  // Native shell lifecycle: hardware back button + SSO deep links, once.
  useEffect(() => {
    if (document.documentElement.dataset.app !== "native") return;
    setNative(true);
    void initBackButton(router);
    void initDeepLinks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the Android status bar matched to the effective theme.
  useEffect(() => {
    if (!native) return;
    void syncStatusBar(resolvedTheme());
  }, [native, theme]);

  // Register for push once the user is known (token posts need identity).
  useEffect(() => {
    if (!native || !user) return;
    void registerPush();
  }, [native, user]);

  // Branding: theme the app from the active workspace's accent color.
  useEffect(() => {
    applyBranding(workspace?.color ?? null);
  }, [workspace?.color]);

  const cycleTheme = (): void => {
    const order: Theme[] = ["system", "light", "dark"];
    const next = order[(order.indexOf(theme) + 1) % order.length];
    setThemeState(next);
    setTheme(next);
  };

  // ⌘K / Ctrl-K toggles the palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Open the AI Builder from anywhere (the ⌘K palette, the "build with
  // Copilot" option inside create flows) via a window event. The event may
  // carry a mode so create flows land directly on Build / Form.
  useEffect(() => {
    const onBuild = (e: Event): void => {
      const detail = (e as CustomEvent<{ mode?: CopilotMode; prompt?: string }>).detail;
      setBuilderMode(detail?.mode ?? "ask");
      setBuilderPrompt(detail?.prompt ?? "");
      setBuilderOpen(true);
    };
    window.addEventListener("stackup:build-with-ai", onBuild);
    return () => window.removeEventListener("stackup:build-with-ai", onBuild);
  }, []);

  // Soft session expiry: show the "Still working?" prompt instead of a hard
  // bounce to login. The handler resolves true (renewed → retry) or false.
  // api() only CALLS this when the app has been open and idle (see
  // lib/session.ts) — a cold start or an active user renews silently.
  useEffect(() => {
    setSessionExpiryHandler(
      () =>
        new Promise<boolean>((resolve) => {
          setSessionPrompt({
            resolve: (renewed) => {
              setSessionPrompt(null);
              resolve(renewed);
            },
          });
        }),
    );
    return () => setSessionExpiryHandler(null);
  }, []);

  /**
   * Presence tracking + resume refresh. Opening the app after a long
   * background (the classic phone case) refreshes tokens BEFORE the first
   * tap, so a returning user never meets an expired-session interruption at
   * all — they just find their work.
   */
  useEffect(() => {
    const stop = startSessionActivityTracking(() => {
      // Resume: repair any token/workspace drift FIRST, then refresh.
      void reconcileWorkspaceSession().then(() => renewSession());
    });
    // A cold start with a stale-looking session: reconcile the workspace the
    // token belongs to with the one on screen, then refresh in the background
    // rather than waiting for the first request to 401.
    void reconcileWorkspaceSession().then(() => renewSession());
    return stop;
  }, []);

  // Close transient UI on navigation.
  useEffect(() => {
    setDrawerOpen(false);
    setMenuOpen(false);
    setBellOpen(false);
    setSheetOpen(false);
    setCreateOpen(false);
    setBarsHidden(false);
    // Pages render their heading after data loads: check a few times.
    const checks = [0, 300, 1200].map((ms) => window.setTimeout(() => setTitleInPage(pageHeadingVisible()), ms));
    return () => checks.forEach((t) => window.clearTimeout(t));
  }, [pathname]);

  // Hide the phone bars on scroll down, bring them back on scroll up, and
  // keep them out of the way of the on-screen keyboard.
  useEffect(() => {
    const root = document.documentElement;
    let lastY = window.scrollY;
    let ticking = false;
    const onScroll = (): void => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        if (root.dataset.shell !== "app" || root.classList.contains("su-typing")) return;
        const y = window.scrollY;
        if (Math.abs(y - lastY) < 6) return;
        setBarsHidden(y > lastY && y > 80);
        lastY = y;
        setTitleInPage(pageHeadingVisible());
      });
    };
    const isField = (el: EventTarget | null): boolean =>
      el instanceof HTMLElement &&
      (el.matches("input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select") || el.isContentEditable);
    const onFocusIn = (e: FocusEvent): void => {
      if (isField(e.target)) root.classList.add("su-typing");
    };
    const onFocusOut = (): void => {
      window.setTimeout(() => {
        if (!isField(document.activeElement)) root.classList.remove("su-typing");
      }, 60);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      window.removeEventListener("scroll", onScroll);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  // Click-away closes the account menu / notification panel.
  useEffect(() => {
    if (!menuOpen && !bellOpen) return;
    const close = (): void => {
      setMenuOpen(false);
      setBellOpen(false);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menuOpen, bellOpen]);

  // Sessions signed in before the refresh cookie existed still hold the token
  // in localStorage: swap it for the httpOnly cookie once (renewSession sends
  // it in cookie mode, the server sets the cookie, only a marker is kept).
  useEffect(() => {
    if (hasLegacyRefreshToken()) void renewSession();
  }, []);

  const signOut = (): void => {
    // Best-effort server-side revoke of the refresh token, then clear locally.
    const rt = getRefreshToken();
    if (rt) void authApi.logout(rt).catch(() => undefined);
    clearTokens();
    router.replace("/login");
  };

  const wsColor = workspace?.color || (workspace ? colorFor(workspace.id) : "#7B68EE");
  // Presence shows OTHER online teammates — not yourself (a lone self-avatar
  // is just noise), so the row only appears when someone else is online.
  const onlineOthers = online.filter((u) => u.id !== user?.id);

  // Native app bar title: the active primary destination, else the workspace.
  const currentNav = PRIMARY_NAV.find((i) => isNavActive(i, pathname));
  const pageLabel = currentNav?.label ?? workspace?.name ?? "StackUp";
  const showFab = !NO_FAB_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  // Tab title from the sidebar item, unless the page names itself (L12).
  useEffect(() => {
    if (pageTitleClaimed()) return;
    setDocTitle(currentNav?.label ?? null);
  }, [pathname, currentNav?.label]);

  const accountAvatar = user ? (
    <Avatar name={user.fullName || user.email} id={user.id} avatarUrl={user.avatarUrl} />
  ) : (
    <span className="avatar" style={{ background: colorFor("u") }}>
      •
    </span>
  );

  // The account avatar + dropdown — shared by the desktop topbar and the
  // native app bar (only one wrap is visible at a time).
  const accountButton = (
    <div className="acct">
      <button
        type="button"
        className="acct-btn"
        aria-label="Account"
        onClick={(e) => {
          e.stopPropagation();
          setBellOpen(false);
          setMenuOpen((v) => !v);
        }}
      >
        {accountAvatar}
      </button>
      {menuOpen && (
        <div className="menu" onClick={(e) => e.stopPropagation()}>
          <div className="menu-head">
            {accountAvatar}
            <span className="menu-head-body">
              <span className="menu-name">{user?.fullName ?? "Your account"}</span>
              <span className="menu-email">{user?.email ?? ""}</span>
            </span>
          </div>
          <Link href="/settings" onClick={() => setMenuOpen(false)}>
            {Icons.settings} Settings
          </Link>
          <Link href="/guide" onClick={() => setMenuOpen(false)}>
            {Icons.book} Guide &amp; help
          </Link>
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              router.push("/select");
            }}
          >
            {Icons.switch} Switch workspace
          </button>
          <button type="button" className="danger" onClick={signOut}>
            {Icons.signout} Sign out
          </button>
        </div>
      )}
    </div>
  );

  // The notifications panel — shared by the desktop bell and the native
  // app-bar bell (only one of the two wraps is visible at a time).
  const bellPanel = (
    <div className="menu bell-panel" onClick={(e) => e.stopPropagation()}>
      <div className="bell-panel-head">
        <span className="bell-panel-title">Notifications</span>
        {unreadCount > 0 && (
          <button type="button" className="cm-action" onClick={markAllRead}>
            Mark all read
          </button>
        )}
      </div>
      <div className="bell-panel-list">
        {notifications.filter((n) => !n.readAt).length === 0 ? (
          <div className="bell-empty">
            {Icons.checkCircle}
            <span>You're all caught up.</span>
          </div>
        ) : (
          notifications
            .filter((n) => !n.readAt)
            .slice(0, 8)
            .map((n) => (
              <button
                key={n.id}
                type="button"
                className="notif-row unread"
                onClick={() => openNotification(n)}
              >
                {n.actor ? (
                  <Avatar
                    name={n.actor.fullName}
                    id={n.actor.id}
                    avatarUrl={n.actor.avatarUrl}
                    className="avatar-sm"
                  />
                ) : (
                  <span className="avatar avatar-sm" style={{ background: colorFor("sys") }}>
                    •
                  </span>
                )}
                <span className="notif-body">
                  <span className="notif-msg">{n.message}</span>
                  <span className="notif-meta">
                    {n.taskName && (
                      <span className="notif-task">{n.taskName}</span>
                    )}
                    <span className="notif-time">{timeAgo(n.createdAt)}</span>
                  </span>
                </span>
                <span className="notif-dot" aria-hidden="true" />
              </button>
            ))
        )}
      </div>
      <Link href="/inbox" className="bell-panel-foot" onClick={() => setBellOpen(false)}>
        View all in Inbox {Icons.arrowRight}
      </Link>
    </div>
  );

  return (
    <div className="shell">
      <aside className={`sidebar web-only${drawerOpen ? " open" : ""}`}>
        <div className="sidebar-brand">
          <Link href="/dashboard" className="brand">
            <span className="brand-mark">
              <StackMark />
            </span>
            <span className="brand-name">
              Stack<span className="up">Up</span>
            </span>
          </Link>
        </div>

        <nav>
          {/* Workspace first, then Spaces, so the work itself sits at the top. */}
          {visibleSections.slice(0, 1).map(renderNavSection)}

          <Suspense
            fallback={
              <div className="nav-section tree-section">
                <div className="nav-title">Spaces</div>
              </div>
            }
          >
            <HierarchyTree />
          </Suspense>

          <Suspense fallback={null}>
            <FavoritesNav />
          </Suspense>

          {visibleSections.slice(1).map(renderNavSection)}
        </nav>

        <div className="sidebar-foot">
          <button className="ws-chip" onClick={() => router.push("/select")}>
            <span className="ws-chip-av" style={{ background: wsColor }}>
              {workspace ? initials(workspace.name) : "•"}
            </span>
            <span className="ws-chip-body">
              <span className="ws-chip-name">{workspace?.name ?? "Workspace"}</span>
              <span className="ws-chip-sub">Switch workspace</span>
            </span>
            <span className="ws-chip-caret">{Icons.switch}</span>
          </button>
        </div>
      </aside>

      <div
        className={`scrim web-only${drawerOpen ? " show" : ""}`}
        onClick={() => setDrawerOpen(false)}
        aria-hidden="true"
      />

      <div className="shell-main">
        <header className="topbar web-only">
          <button
            type="button"
            className="hamburger"
            aria-label="Menu"
            onClick={() => setDrawerOpen((v) => !v)}
          >
            ☰
          </button>

          <button
            type="button"
            className="newtask-btn"
            onClick={() => setNewTaskOpen(true)}
            aria-label="New task"
          >
            {Icons.plus}
            <span className="newtask-label">New Task</span>
          </button>

          <button
            type="button"
            className="topbar-search"
            onClick={() => setPaletteOpen(true)}
            aria-label="Search"
          >
            {Icons.search}
            <span className="label">Search or jump to…</span>
            <kbd>⌘K</kbd>
          </button>

          <span className="topbar-spacer" />

          <div className="topbar-tools">
            {timer && (
              <div className="timer-chip" title={`Timing “${timer.task.name}”`}>
                <span className="timer-chip-dot" aria-hidden="true" />
                <button
                  type="button"
                  className="timer-chip-name"
                  onClick={() =>
                    router.push(`/list?id=${timer.task.listId}&task=${timer.task.id}`)
                  }
                >
                  {timer.task.name}
                </button>
                <span className="timer-chip-time">
                  {formatTimer(elapsedSeconds(timer.entry.startedAt))}
                </span>
                <button
                  type="button"
                  className="timer-chip-stop"
                  aria-label="Stop timer"
                  title="Stop timer"
                  disabled={stoppingTimer}
                  onClick={stopTimer}
                >
                  {Icons.stop}
                </button>
              </div>
            )}

            {onlineOthers.length > 0 && (
              <div
                className="presence-row"
                aria-label={`${onlineOthers.length} teammate(s) online`}
              >
                {onlineOthers.slice(0, 5).map((u) => (
                  <span
                    key={u.id}
                    className="presence-av"
                    title={`${u.fullName} — online`}
                    style={{ background: colorFor(u.id) }}
                  >
                    {initials(u.fullName)}
                    <span className="presence-dot" />
                  </span>
                ))}
                {onlineOthers.length > 5 && (
                  <span
                    className="presence-av presence-more"
                    title={onlineOthers.slice(5).map((u) => u.fullName).join(", ")}
                  >
                    +{onlineOthers.length - 5}
                  </span>
                )}
              </div>
            )}

            <button
              type="button"
              className="btn btn-ai btn-sm"
              onClick={() => setBuilderOpen(true)}
              aria-label="StackUp Copilot"
              title="Ask questions or build spaces, lists and tasks with AI"
            >
              {Icons.sparkles}
              <span>Copilot</span>
            </button>

            <Link href="/people?tab=members" className="btn btn-primary btn-sm">
              {Icons.invite}
              <span>Invite</span>
            </Link>

            <button
              type="button"
              className="icon-btn"
              onClick={cycleTheme}
              aria-label={`Theme: ${theme}. Click to change.`}
              title={
                theme === "system"
                  ? "Theme: System"
                  : theme === "light"
                    ? "Theme: Light"
                    : "Theme: Dark"
              }
            >
              {theme === "system"
                ? Icons.monitor
                : theme === "light"
                  ? Icons.sun
                  : Icons.moon}
            </button>

            <Link href="/guide" className="icon-btn" aria-label="Guide & help" title="Guide & help">
              {Icons.help}
            </Link>

            <div className="bell-wrap">
              <button
                type="button"
                className="icon-btn bell-btn"
                aria-label={
                  unreadCount > 0
                    ? `Notifications — ${unreadCount} unread`
                    : "Notifications"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(false);
                  setBellOpen((v) => !v);
                }}
              >
                {Icons.bell}
                {unreadCount > 0 && (
                  <span className="bell-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>
                )}
              </button>
              {bellOpen && bellPanel}
            </div>

            {accountButton}
          </div>
        </header>

        {/* ---- Phone app shell (data-shell="app": phones + the installed app). docs/mobile-ui.md ----
            Top bar: workspace, title, Search, Copilot, account. Bottom tabs: Home · My Work ·
            Inbox · Chat · Browse. One floating Create button (tap: new task; long-press: more).
            Both bars slide away while scrolling down and while typing. */}
        <PullToRefresh />
        <header className={`app-appbar app-only${barsHidden ? " su-away" : ""}${titleInPage && !sheetOpen ? " su-title-hidden" : ""}`}>
          <button
            type="button"
            className="app-ws"
            aria-label={`Workspace: ${workspace?.name ?? "StackUp"}. Switch workspace`}
            style={{ background: wsColor }}
            onClick={() => router.push("/select")}
          >
            {workspace ? initials(workspace.name) : "•"}
          </button>
          <span className="app-appbar-title">{pageLabel}</span>
          <span className="app-appbar-tools">
            <button type="button" className="icon-btn" aria-label="Search" onClick={() => setPaletteOpen(true)}>
              {Icons.search}
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-ai"
              aria-label="StackUp Copilot"
              onClick={() => setBuilderOpen(true)}
            >
              {Icons.sparkles}
            </button>
            {accountButton}
          </span>
        </header>

        <main>{children}</main>

        {timer && (
          <div className={`app-timerbar app-only${barsHidden ? " su-away" : ""}`} role="status">
            <span className="timer-chip-dot" aria-hidden="true" />
            <button
              type="button"
              className="app-timerbar-name"
              onClick={() => router.push(`/list?id=${timer.task.listId}&task=${timer.task.id}`)}
            >
              {timer.task.name}
            </button>
            <span className="app-timerbar-time">{formatTimer(elapsedSeconds(timer.entry.startedAt))}</span>
            <button type="button" className="app-timerbar-stop" aria-label="Stop timer" disabled={stoppingTimer} onClick={stopTimer}>
              {Icons.stop}
            </button>
          </div>
        )}

        {showFab && !sheetOpen && (
          <button
            type="button"
            className={`app-fab app-only${barsHidden ? " su-away" : ""}${timer ? " lifted" : ""}`}
            aria-label="Create: tap for a new task, hold for more"
            onPointerDown={() => {
              fabHold.current = window.setTimeout(() => {
                fabHold.current = -1;
                void haptic("medium");
                setCreateOpen(true);
              }, 450);
            }}
            onPointerUp={() => {
              if (fabHold.current > 0) window.clearTimeout(fabHold.current);
            }}
            onPointerLeave={() => {
              if (fabHold.current > 0) window.clearTimeout(fabHold.current);
            }}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => {
              if (fabHold.current === -1) {
                fabHold.current = 0;
                return;
              }
              void haptic("light");
              setNewTaskOpen(true);
            }}
          >
            {Icons.plus}
          </button>
        )}

        <nav className={`app-tabbar app-only${barsHidden ? " su-away" : ""}`} aria-label="Primary">
          {APP_TABS.map((t) => {
            const active = !sheetOpen && isNavActive({ href: t.href, label: t.label, icon: t.icon }, pathname);
            const badge = t.href === "/inbox" ? unreadCount : t.href === "/chat" ? chatUnread : 0;
            return (
              <Link key={t.href} href={t.href} className={`app-tab${active ? " active" : ""}`} aria-current={active ? "page" : undefined}>
                <span className="app-tab-ic">{Icons[t.icon]}</span>
                <span>{t.label}</span>
                {badge > 0 && <span className="app-tab-badge">{badge > 99 ? "99+" : badge}</span>}
              </Link>
            );
          })}
          <button
            type="button"
            className={`app-tab${sheetOpen ? " active" : ""}`}
            aria-expanded={sheetOpen}
            onClick={() => setSheetOpen((v) => !v)}
          >
            <span className="app-tab-ic">{Icons.spaces}</span>
            <span>Browse</span>
          </button>
        </nav>

        {/* ---- Create sheet (long-press on +) ---- */}
        {createOpen && (
          <div className="app-create app-only" role="dialog" aria-label="Create" onClick={() => setCreateOpen(false)}>
            <div className="app-create-card" onClick={(e) => e.stopPropagation()}>
              <div className="app-create-grip" aria-hidden="true" />
              <div className="app-create-title">Create</div>
              <div className="app-create-grid">
                {CREATE_ITEMS.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    className="app-create-item"
                    onClick={() => {
                      setCreateOpen(false);
                      if (c.href) router.push(c.href);
                      else if (c.action === "task") setNewTaskOpen(true);
                      else if (c.action === "copilot") setBuilderOpen(true);
                    }}
                  >
                    <span className="app-create-ic">{Icons[c.icon]}</span>
                    {c.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ---- Browse: favourites, spaces and every other module (replaces the drawer) ---- */}
        {sheetOpen && (
          <div className="app-sheet app-only" role="dialog" aria-label="Browse">
            <div className="app-sheet-head">
              <span className="app-sheet-title">Browse</span>
              <button type="button" className="icon-btn" aria-label="Close" onClick={() => setSheetOpen(false)}>
                {Icons.close}
              </button>
            </div>
            <button
              type="button"
              className="app-sheet-search"
              onClick={() => {
                setSheetOpen(false);
                setPaletteOpen(true);
              }}
            >
              {Icons.search}
              <span>Search tasks, docs, people…</span>
            </button>
            <div className="app-sheet-list">
              <div className="app-sheet-tree" onClick={(e) => {
                // Following a link inside the tree closes Browse.
                if ((e.target as HTMLElement).closest("a")) setSheetOpen(false);
              }}>
                <Suspense fallback={null}>
                  <FavoritesNav />
                </Suspense>
                <Suspense fallback={null}>
                  <HierarchyTree />
                </Suspense>
              </div>
              {visibleSections.map((section) => {
                const items = section.items.filter(
                  (i) => !APP_TABS.some((t) => t.href === i.href) && i.href !== "/settings",
                );
                if (items.length === 0) return null;
                return (
                  <div key={section.title} className="app-sheet-section">
                    <div className="app-sheet-heading">{section.title}</div>
                    <div className="app-grid">
                      {items.map((item) => (
                        <Link
                          key={item.href}
                          href={item.href}
                          className={`app-grid-item${isNavActive(item, pathname) ? " active" : ""}`}
                          onClick={() => setSheetOpen(false)}
                        >
                          <span className="app-grid-ic">{Icons[item.icon]}</span>
                          <span className="app-grid-label">{item.label}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                );
              })}
              <div className="app-sheet-section">
                <div className="app-sheet-heading">You</div>
                <Link href="/settings" className="app-sheet-link" onClick={() => setSheetOpen(false)}>
                  {Icons.settings}
                  Settings
                </Link>
                <button type="button" className="app-sheet-link" onClick={cycleTheme}>
                  {theme === "system" ? Icons.monitor : theme === "light" ? Icons.sun : Icons.moon}
                  Theme: {theme === "system" ? "System" : theme === "light" ? "Light" : "Dark"}
                </button>
                <Link href="/guide" className="app-sheet-link" onClick={() => setSheetOpen(false)}>
                  {Icons.help}
                  Guide &amp; help
                </Link>
                <button
                  type="button"
                  className="app-sheet-link"
                  onClick={() => {
                    setSheetOpen(false);
                    router.push("/select");
                  }}
                >
                  {Icons.switch}
                  Switch workspace
                </button>
                <button
                  type="button"
                  className="app-sheet-link danger"
                  onClick={() => {
                    setSheetOpen(false);
                    signOut();
                  }}
                >
                  {Icons.signout}
                  Sign out
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      <BuildWithAi
        open={builderOpen}
        initialMode={builderMode}
        initialPrompt={builderPrompt}
        onClose={() => {
          setBuilderOpen(false);
          setBuilderPrompt("");
        }}
      />
      {sessionPrompt && <SessionExpiryModal resolve={sessionPrompt.resolve} />}
      {newTaskOpen && <QuickTaskModal onClose={() => setNewTaskOpen(false)} />}
      <Notepad />
    </div>
  );
}
