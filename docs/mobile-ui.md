# StackUp on phones

About 90% of StackUp's users are on phones, mostly mid-range Android on mobile data. This file
explains how the phone interface is built and why. It applies to phone browsers and to the
installed Android app; desktop is unchanged.

## How it switches on

- `app/layout.tsx` sets `<html data-shell="app">` before first paint. This happens inside the
  installed app (`data-app="native"`), and on any screen up to 760px wide or a short landscape
  touch screen. It updates live when the size changes.
- **Components:** markup is tagged `.web-only` (desktop chrome) or `.app-only` (phone chrome).
- **CSS:** every phone rule is scoped to `[data-shell="app"]` in `app/globals.css`.

## Research behind it (December 2026)

**Platform direction:**
- **iOS 26 (Liquid Glass) and Android 16 (Material 3 Expressive)** both make a bottom tab bar the
  main navigation, retire the hamburger drawer on phones, and let bars shrink while scrolling.
  On deeper screens, a contextual toolbar replaces the tab bar.
- **What we copied:** the behaviour, not the frosted-glass look. Blur is expensive on mid-range
  Android and hurts readability.

**What leading work apps do on phones:**
- **Apps compared:** ClickUp, Asana, Linear, Notion, monday.com, Jira, Todoist, Slack, Teams and
  Basecamp.
- **The bar:** four destinations plus "More/Browse". Inbox always gets a tab, and personal work
  (My tasks/Today) almost always does.
- **Create:** a floating button or a header button, never a tab.
- **Gantt, timelines and whiteboards** are routinely limited or left out on phones.
- **Boards** become one column at a time.

**Web platform features used now:**
- safe-area insets;
- `dvh`;
- `interactive-widget=resizes-content` (Android Chrome);
- `overscroll-behavior`;
- `content-visibility`;
- `scroll-snap`;
- `:has()`;
- the Vibration API (Android).

**Later, as progressive enhancements:** view transitions, scroll-driven animations and anchor
positioning.

**Performance rules for low-end Android:**
- Animate only `transform` and `opacity`.
- No `backdrop-filter` on phone chrome.
- Lazy-render long feeds.
- Keep heavy editors out of first load.

## The shell

| Part | What it does |
|---|---|
| Top bar | Workspace badge (tap to switch), the page title, Search, Copilot, account. The bell is gone: Inbox is a tab. |
| Large titles | Pages show their own big heading. The bar's small title fades in once that heading scrolls away, so titles never appear twice. |
| Bottom tabs | **Home · My Work · Inbox · Chat · Browse**, with unread badges on Inbox and Chat. Chat earns a tab because it competes with WhatsApp. |
| Create (+) | One 56px button above the tabs. **Tap:** quick new task (as a bottom sheet). **Hold:** Task, Journal entry, Note, Doc, Message, Leave request or Build with Copilot. It is hidden where it would cover a composer (Chat, Inbox, Journal, editors). |
| Browse | Replaces the drawer: search, favourites, the Spaces tree, then every other module as a 3-column grid, then Settings, Theme, Guide & help, Switch workspace and Sign out. |
| Running timer | A dark bar docked above the tabs, showing task, time and a stop button. |
| Scrolling | Both bars slide away when you scroll down and return when you scroll up. |
| Typing | While typing, the tabs, Create and timer step aside for the keyboard. |
| Dialogs | Every modal opens as a bottom sheet with a grab handle, respecting the keyboard and safe areas. |
| Task detail | Full screen. |
| Notes | The floating notes button is gone on phones: Notes is under Create and Browse. |

## Module rules

- **Lists:**
  - a compact header;
  - view tabs, filters and header actions in single rows you swipe sideways (no wrapping).
- **Board:** one column at a time, snapping, with 16px clear of the screen edges for the back gesture.
- **Table:** the title column stays fixed; the rest scrolls sideways.
- **Gantt and Timeline:** a note that they are best on larger screens; swipe to move along dates.
- **Timesheet:** a day-by-day list, never a 7-column grid.
- **Home and My Work:**
  - a lighter welcome card;
  - the three counts side by side.
- **Journal, Inbox and Home feeds:** rendered lazily (`content-visibility`).
- **Tap targets and inputs:**
  - at least 44px tap targets; buttons at least 40px;
  - inputs at 16px, so iOS doesn't zoom while typing.
- **Motion:** honours `prefers-reduced-motion`.
- **Theme colour:** matches light and dark mode.

## Not done yet (next steps)

- **Swipe actions on task rows:** swipe right to complete, swipe left to reschedule, with a menu
  alternative.
- **Board:** "Move to…" sheet instead of dragging across columns.
- **Calendar:** an agenda view by default.
- **Docs:** a formatting toolbar above the keyboard.
- **Bottom tabs:** let people choose their own (as Todoist, Linear and Teams do).
- **View transitions** between a list and a task.
