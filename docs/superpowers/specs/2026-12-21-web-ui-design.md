# hevy2opengym web UI: design

## Why

hevy2opengym has no screen of its own. Today it is seen through Telegram, `docker exec … node src/main.mjs <cmd>`,
and openGym itself. Two audiences want a site:

1. **People deciding whether to use it**: a public demo site (like hevy2garmin's demo) showing what it does.
2. **People running it**, including people whose openGym is hosted somewhere else (any `OPENGYM_URL`): a clean
   UI to see what the sync is doing, answer its questions, and set it up without the command line if they prefer.

Success: a new user can open the site, finish setup, see their links and answer questions; a visitor to the demo
sees full, realistic pages.

## Goals

- One site, served by the existing container, turned on by an environment variable.
- Setup from the site when environment variables and `pair CODE` were not used.
- The same choices as Telegram for open questions.
- A demo mode with made-up data for public hosting.

## Non-goals

- More than one user per container (the sync is single-user).
- Replacing openGym's own UI (no logging or editing workouts/routines here).
- A separate frontend app, an API for other clients, or a mobile app.

## Anti-goals (failure even if it works)

- The demo mode ever contacting Hevy, openGym or Telegram, or reading a real state file.
- The site causing a write to Hevy that the sync rules would not otherwise make. Answering a question here is the
  same as tapping it in Telegram; nothing else in the site writes to Hevy.
- Secrets (Hevy key, openGym token, Telegram token, password) shown back in a page or written to logs.
- Runtime Node dependencies added to the image.

## Constraints

- Node 22 ESM, no runtime dependencies (package.json has none). Built-in `node:http` only.
- The site runs inside the `run` process (`src/main.mjs`, `cmd === 'run'`), sharing the state file and `withLock`.
  Every state change from the site goes through `withLock`, like the `answer` command does.
- Hevy's API cannot delete: keep the ask-first rules (`HEVY_WRITES`, `DRY_RUN`) exactly as they are.
- License AGPL-3.0-only; credit hevy2garmin's layout as inspiration in the README.

## Approaches

- **A. Built into the same container, server-rendered HTML + Tailwind (chosen).** The sync process serves plain
  HTML pages read from state; forms post back to the same functions the CLI uses. One image, no runtime deps, the
  demo is the same image with `DEMO=true`. Trade-off: simple pages, no app-like interactivity.
- B. Separate SPA (React/Svelte) + JSON API. Richest UI, but a build pipeline, many dependencies, possibly a second
  image, and far more code for what is mostly lists and buttons.
- C. Static pages written after each sync. Simplest, demo on GitHub Pages, but view-only: no setup, no answering.
  Fails audience 2.

The user picked A and asked for Tailwind.

## Decided

**Turning it on**
- `WEB_UI=true` serves the site on `WEB_PORT` (default 8080). Without it, no listener at all.
- `WEB_PASSWORD` optional. When set, a sign-in page; a signed cookie (HMAC with a secret kept in the data folder)
  keeps the browser signed in. When unset, the site is open (the user's own choice for a home network).
- `DEMO=true`: same site on made-up data; no sync loop, no network calls, nothing saved. Buttons work against an
  in-memory copy that resets on restart.

**Setup**
- Environment variables and `pair CODE` stay the primary way.
- If the site is opened before setup is complete, it shows a Setup page instead of the dashboard:
  1. Hevy API key: checked with the same read-only checks as `check`.
  2. openGym URL and pairing code: redeemed like `pair`.
  3. Telegram (optional): bot token and chat id, with a "send test message" button.
  4. What to sync: workouts, routines, push to Hevy, dry run, `HEVY_WRITES`.
- Values entered on the site are saved in the data folder (`settings.json`, mode 0600). An environment variable
  always wins over a saved value; the Settings page shows such fields as read-only "set by environment".
- Setup is complete when there is a Hevy key and an openGym token.

**Pages** (layout modelled on hevy2garmin)
- **Dashboard**: last sync time and result, next sync, Sync now button, counts (from Hevy / to Hevy / waiting on
  you), last error, recent activity.
- **Workouts / Routines**: each linked pair, which side it came from (`from`), when it last synced.
- **Questions**: open questions with the same choices as Telegram; answering edits the Telegram message the same
  way the `answer` command does, then a sync runs.
- **Exercises**: openGym ↔ Hevy matches (`exMap`), marking custom exercises created in Hevy.
- **History**: the sync log (recent runs and their summaries).
- **Settings**: setup values, editable later; secrets never shown, only "set" / "not set" with a replace field.

**Look**: Tailwind, compiled at image build with the Tailwind standalone CLI into one CSS file; no CDN script.

**Write settings on an open site** (user's decision): with no `WEB_PASSWORD`, the three settings that let the sync
write to Hevy (push to Hevy, `HEVY_WRITES`, `DRY_RUN`) are shown read-only on Setup and Settings, with a note to set
them in compose or set a password. The server rejects changes to them too, not only the form. Everything else,
including answering questions, works on an open site.

## Calls made after the builder check (the designer's, not the user's)

- **Settings take effect without a restart.** Config becomes a function: defaults < `settings.json` < environment,
  re-read after every save; the sync loop and Telegram read it each time. The Settings page knows which keys came
  from the environment (it checks `process.env`, not the merged value).
- **Names come from state.** `runSync` stores the title and date next to each link (`mapping`, `rmap`) and marks
  exercises it created in Hevy (`exMap` entry gains `created: true`). Pages never call openGym or Hevy.
  "Custom exercises created in Hevy" means only those this sync created.
- **Network.** Listens on `0.0.0.0:WEB_PORT` inside the container; plain HTTP. HTTPS is the reverse proxy's job.
  The cookie is `HttpOnly; SameSite=Lax`, plus `Secure` when the request came over HTTPS
  (`X-Forwarded-Proto: https`). Forms carry a per-session token against cross-site posts.
- **Demo** is the same image with `DEMO=true` (no separate build target). No rate limiting; it holds nothing real.
  A test runs it with Hevy/openGym/Telegram URLs pointed at a dead port and fails on any connection attempt.
- **Busy lock.** If a sync holds the lock, the site waits up to 10 s for it, then says "a sync is running, try again
  in a minute"; nothing is queued.

## Left to the builder

- Page markup, components, colours, dark mode, and the made-up demo data set.
- How the sync log for History is kept (a capped list in state is fine).
- How settings from `settings.json` are merged into `env` at startup and after a change (a restart-free reload is
  nice, not required).
- Tests: extend the e2e suite to cover setup, answering from the site, the password, and that `DEMO=true` makes no
  network calls.
- README and `compose.example.yml` updates (new variables, port, demo).
