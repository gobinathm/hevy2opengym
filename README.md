# hevy2opengym

Two-way sync between **Hevy** and **openGym**. Log a workout in either app and it shows up in the other. It runs on its own: once at start, then every 30 minutes. Hevy's changes come into openGym automatically; **nothing is written to Hevy until you say yes**, on Telegram with a button or on the command line.

**[See the demo](https://gobinathm.github.io/hevy2opengym/)**: the optional web site, on made-up data.

Unofficial: not made by or affiliated with Hevy or openGym. Hevy's API needs Hevy Pro.

## What syncs

| | Hevy → openGym | openGym → Hevy |
|---|---|---|
| New workout | ✅ | ✅ after you say yes (logged after the first two-way sync, or from `PUSH_SINCE`) |
| Edited workout | ✅ | ✅ after you say yes |
| Deleted workout | ✅ removed from openGym | ❌ Hevy's API can't delete; you get one note (log, and Telegram if set) to delete it by hand |
| New / edited routine | ✅ (set by set) | ✅ after you say yes |
| Deleted routine | ✅ removed from openGym | ❌ same as workouts, one note |
| Body weight | — | — |

- **Changed in both apps since the last sync:** you choose, see [Writes to Hevy ask first](#writes-to-hevy-ask-first). Nothing changes on either side until you do.
- **openGym's own settings stay:** when Hevy updates a routine, only what Hevy has is replaced (exercises, sets, reps, weights, notes, and the rest time and rep range when Hevy sets them). openGym's tempo, backups, progression rule, warm-up ramp and the like are kept, and so is its rest time when Hevy has none.
- **No echoes:** what the sync writes to one app is not copied back on the next run. A workout keeps the same id in openGym however many times it's edited, in either app.
- **Exercises:** Hevy → openGym uses openGym's own Hevy importer, bundled from `OPENGYM_REF`. openGym → Hevy uses the same id table in reverse. An exercise Hevy doesn't have (a catalogue exercise without a Hevy match, or your own) is created once as a Hevy custom exercise and reused after that. It is typed from how you logged it: weight & reps, duration, or distance & duration.
- **Sets:** warm-up, normal and failure set types carry over, and so do RPE (rounded to Hevy's 6–10 steps), rep ranges (double progression), rest times and supersets in routines. Sets you didn't tick as done in openGym aren't sent.
- **Routines set by set:** a Hevy routine whose work sets differ (31.75 kg × 10, then 36.29 kg × 8, …) becomes an openGym **pyramid**, one rep target and one weight per set (up to 10 sets), instead of every set copying the first. A rep range (6–8) is planned at its top. Routines imported before this, and not edited in openGym since, are upgraded in place on the next sync.
- **Safe with phones syncing at the same moment:** openGym writes use its `baseRev` check, and on a conflict the sync re-reads and retries. Anything already written to Hevy is recorded first, so a retry never creates it twice.

## Writes to Hevy ask first

Hevy's API can't delete or undo anything, so every write to Hevy is a question. It goes to Telegram with buttons (if set up), and is always listed by `docker exec hevy2opengym node src/main.mjs pending`.

| What happened | Question | Choices |
|---|---|---|
| New workout or routine made in openGym | Send it to Hevy? | **Send to Hevy** / **Don't send** |
| Edited in openGym, unchanged in Hevy | Send the edit to Hevy? | **Send to Hevy** / **Keep in openGym only** |
| Edited in both apps | Which one stays? | **Use Hevy's** / **Use openGym's** |

- **Each question shows what changed** (e.g. `Bench Press: 80×5 → 80×6`), where the item came from (Hevy or openGym), any Hevy custom exercise sending would create, and the openGym settings Hevy has no place for (those stay in openGym).
- **Nothing moves while a question is open.** For an item edited in both apps, neither side changes until you answer.
- **A tap is acted on within about 20 seconds.** On the command line: `docker exec hevy2opengym node src/main.mjs answer 3 s` (the key and choices are in `pending`), then it happens at the next sync, or run `sync`.
- **Don't send** and **Keep in openGym only** are remembered: you're not asked again unless the item changes again.
- **If the item changes after you're asked,** the old question is withdrawn (its buttons disappear) and a new one comes.
- **No answer:** asked again once a day. Nothing is ever sent on its own.
- **At most 5 open questions at a time.** More wait in line and come as you answer; one message says how many.
- **Changes in Hevy never ask.** If Hevy changed and openGym didn't, Hevy's version comes in.
- **Every link remembers where the item came from** (Hevy or openGym), and the question says so.

`HEVY_WRITES=auto` answers every question itself: send, and on both sides the newest edit wins. Only use it once you trust the sync with your account.

**Upgrading from a version without questions:** on the first run, every existing link starts fresh from what openGym holds now. openGym's own changes made before the upgrade (and settings Hevy doesn't have) stopped looking like edits, so they're not asked about and not sent. The log notes `upgraded: N existing links start fresh`.

## ⚠️ If Hevy also syncs onward

A workout logged in openGym reaches Hevy. Anything that copies Hevy workouts onward, such as a Hevy → Garmin sync, then copies it there too. That's useful if you didn't record the session anywhere else. If you also recorded it on a watch, you'll get two activities on that service, so delete the duplicate there.

## Files

| File | What it is |
|---|---|
| `Dockerfile` | Stage 1 clones openGym at `OPENGYM_REF` and bundles its importer and exercise catalogue with esbuild; stage 2 is the sync |
| `entry.js`, `package.json` | What gets bundled |
| `src/main.mjs` | Schedule loop, CLI (`sync`, `pair`, `status`, `check`, `pending`, `answer`), Telegram messages and buttons |
| `src/config.mjs` | Settings: defaults, then `/data/settings.json` from the site, then the environment |
| `src/web/` | The optional web site: server, sign-in, pages, demo data, Tailwind input (`site.css`) |
| `src/sync.mjs` | Both directions, questions before Hevy writes, exercise mapping, set-by-set routines, dated routines |
| `compose.example.yml` | Example service next to openGym's API |
| `.github/workflows/image.yml` | Tests on every push and pull request; publishes the image from `main` and `v*` tags |
| `scripts/export-demo.mjs`, `scripts/demo.js` | Saves the demo site as static files; CI publishes them to GitHub Pages on every push to `main` |
| `test/run-e2e.sh` | Runs the whole end-to-end test locally or in CI |
| `test/mock-hevy.mjs`, `test/two-way.test.mjs` | Fake Hevy API and the end-to-end test |
| `test/web.test.mjs`, `test/config.test.mjs`, `test/pages.test.mjs` | The web site against the same servers, settings precedence, and the static demo |

## Setup

Images are published to `ghcr.io/gobinathm/hevy2opengym` for amd64 and arm64. Pick the tag `og-<openGym tag>` that matches the openGym API you run.

1. **Add the service.** Copy `compose.example.yml` into the compose file that runs `opengym-api`, put `HEVY_API_KEY` (and optionally the [Telegram](#telegram-optional) values) in its `.env`, then create the data folder:
   ```bash
   mkdir -p hevy2opengym-data && sudo chown 1000:1000 hevy2opengym-data && chmod 700 hevy2opengym-data
   ```
   Start it. The log will say "not paired yet", which is expected.
2. **Check the Hevy API (read-only).** This only makes GET requests:
   ```bash
   docker exec hevy2opengym node src/main.mjs check
   ```
3. **Pair it with openGym (once).** Open openGym **in a web browser** (the option isn't in the phone app) and go to **Settings → Account → Pair the mobile app**. Confirm with your password or passkey, then within 5 minutes run:
   ```bash
   docker exec hevy2opengym node src/main.mjs pair ABCD1234
   ```
4. **Roll out in steps.** The example starts with `PUSH_TO_HEVY=false`, so only Hevy → openGym runs:
   1. Run `docker exec hevy2opengym node src/main.mjs sync` and check openGym. Your Hevy history arrives, and workouts from an earlier one-time import are taken over, not duplicated.
   2. Set `PUSH_TO_HEVY=true` and keep `DRY_RUN=true`. Run `sync` again. Each write it would make to Hevy becomes a question (Telegram, or `pending`). Answer them; with DRY_RUN on, an answered write is still only logged: `docker logs hevy2opengym 2>&1 | grep DRY_RUN` shows it in full.
   3. Set `DRY_RUN=false` and run `sync`. What you answered **Send** to goes to Hevy, once. Run `sync` again: it should report `"changed": false`.

   Older openGym workouts are **not** copied to Hevy unless you set `PUSH_SINCE`.

## Web site (optional)

Set `WEB_UI=true` and publish the port (`8080`, or `WEB_PORT`). The site shows the last syncs, every linked workout and routine and where it came from, the exercises sent to Hevy (and the ones this sync created there), the sync history, and the open questions with the same buttons as Telegram. A **Sync now** button runs a sync straight away.

If the container has no Hevy key or isn't paired yet, the site opens on **Setup**: paste the Hevy API key (checked with read-only requests before it is saved), the openGym address and a pairing code, optionally a Telegram bot, and what to sync. Values from the site are saved in `/data/settings.json`; anything set in the container's environment wins and shows as read-only. Environment variables and `pair CODE` work as before.

- `WEB_PASSWORD` adds a sign-in. Without it, anyone who can reach the site can use it, **except** the three settings that let the sync write to Hevy (`PUSH_TO_HEVY`, `HEVY_WRITES`, `DRY_RUN`): those stay read-only until you set a password, or are set in compose.
- The site speaks plain HTTP. Put it behind your reverse proxy for HTTPS; the sign-in cookie is marked `Secure` when the proxy sends `X-Forwarded-Proto: https`.
- `DEMO=true` (with `WEB_UI=true`) runs the site on made-up data, for a public demo: no sync, nothing sent to Hevy, openGym or Telegram, nothing saved.

```bash
docker run --rm -e WEB_UI=true -e DEMO=true -p 8080:8080 ghcr.io/gobinathm/hevy2opengym:latest
```

## Dated routines → openGym's plan

Put a date in a Hevy routine's title and the sync puts that routine on that day in openGym's plan (the calendar on the **Plan** tab). The date can be anywhere in the title, in any of these forms:

| Format | Examples |
|---|---|
| Month day | `Push Dec 16`, `December 16 Legs`, `Tue Dec 16`, `Dec 16th` |
| Day month | `16 Dec Pull`, `Legs 16 December` |
| ISO date | `2026-12-16 Deload` |

- **Year:** add one (`Dec 16, 2027`, `16 Dec 2027`) or leave it out. Without one, the sync takes the date nearest today, so `Jan 3` written in December means next January.
- **Planned once.** If you move or clear the day in openGym afterwards, the sync leaves it alone. Only a new date in the Hevy title plans the routine again, and takes it off the old day.
- **Day already taken:** if that day already has another routine or is a rest day, nothing changes and you get one note.
- **Past dates** are ignored.
- **Deleted in Hevy:** the routine and the plan day the sync gave it are both removed.
- **One routine per day.** That's how openGym's plan works.

Reports list these as 📅 *Planned in openGym*. Set `PLAN_DATED_ROUTINES=false` to turn this off.

## Settings

All settings are environment variables (or, for most of them, the web site's Settings page; the environment wins). Put secrets in the `.env` file next to your compose file, never in git.

| Variable | Default | What it does |
|---|---|---|
| `HEVY_API_KEY` | (required) | Your Hevy API key (Hevy Pro → Settings → Developer) |
| `OPENGYM_URL` | `http://opengym-api:3000` | openGym's API, as the container reaches it |
| `TZ` | UTC | Your time zone. Hevy times become openGym days in it |
| `SYNC_INTERVAL_MINUTES` | `30` | Time between syncs (minimum 5) |
| `SYNC_ROUTINES` | `true` | Sync routines both ways |
| `SYNC_DELETES` | `true` | Deleted in Hevy → removed from openGym |
| `PLAN_DATED_ROUTINES` | `true` | A Hevy routine with a date in its title goes on that day in openGym's plan |
| `PUSH_TO_HEVY` | `true` | `false` = one-way, Hevy → openGym only (no questions) |
| `HEVY_WRITES` | `ask` | `ask` = every write to Hevy waits for your answer; `auto` = the sync answers itself (send; newest edit wins) |
| `DRY_RUN` | `false` | Log every Hevy POST/PUT in full instead of sending it, even when you answered Send |
| `PUSH_SINCE` | first run with push on | Also copy openGym workouts from this date (ISO time) to Hevy |
| `BACKFILL_SINCE` | (all) | Ignore Hevy workouts older than this (ISO time) |
| `TELEGRAM_BOT_TOKEN` | (off) | Telegram bot token, for reports and questions. See below |
| `TELEGRAM_CHAT_ID` | (off) | Chat the bot reports to |
| `WEB_UI` | `false` | `true` = serve the web site |
| `WEB_PORT` | `8080` | The site's port inside the container |
| `WEB_PASSWORD` | (none) | Sign-in for the site. Needed to change the write settings there |
| `DEMO` | `false` | With `WEB_UI`: the site on made-up data only |

`compose.example.yml` starts with `PUSH_TO_HEVY=false` and `DRY_RUN=true`, for the rollout in Setup.

## Telegram (optional)

The sync can report to Telegram and ask its questions there, with buttons. With either value left empty, Telegram is off: reports go to `docker logs hevy2opengym`, and questions are answered with `pending` and `answer`.

1. **Get a bot token.** Message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token. A bot you already have works too.
2. **Get your chat id.** Send your bot any message, then open `https://api.telegram.org/bot<token>/getUpdates` and copy `message.chat.id`. For a group, add the bot to the group first; group ids start with `-`.
3. **Add both to `.env`** and recreate the container:
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC...
   TELEGRAM_CHAT_ID=123456789
   ```

What it sends:

- **One message per sync, only when something changed.** ⬇️ is from Hevy and ⬆️ is to Hevy, with ➕ new, ✏️ updated and 🗑️ removed. Then come routines, and notes such as "deleted in openGym; delete it in Hevy by hand".
- **Errors once**, not on every run, and "working again" when the sync recovers.
- **Nothing from DRY_RUN.** Those lines go to the Docker log only.
- **Questions** about writes to Hevy, one message each with buttons ([Writes to Hevy ask first](#writes-to-hevy-ask-first)). After a tap, the message shows your answer.

**Use a bot only this sync reads.** The sync picks up button taps with Telegram's `getUpdates`. If another program reads the same bot's updates (its own `getUpdates`, or a webhook set on the bot), they take each other's taps; give hevy2opengym its own bot. Sending only, as most report bots do, is fine. Only taps from `TELEGRAM_CHAT_ID` count.

If a message fails to send, the log shows `telegram: HTTP <code>` and the sync carries on. Telegram limits a message to 4,096 characters, so the first sync's report (your whole Hevy history) may be refused if the history is long; later reports are small.

## Day to day

- **Status:** `docker exec hevy2opengym node src/main.mjs status`
- **Open questions:** `docker exec hevy2opengym node src/main.mjs pending`, answer with `… answer KEY CHOICE`
- **Log:** `docker logs hevy2opengym` shows one line per sync, for each direction.
- **Telegram:** ⬇️ is from Hevy, ⬆️ is to Hevy, plus routines and notes. An error is sent once, and you get "working again" when it clears. Questions come as separate messages with buttons.
- **One-way again:** set `PUSH_TO_HEVY=false` to go back to Hevy → openGym only.
- **Dry run:** `DRY_RUN=true` logs every Hevy POST/PUT you answered **Send** to, in full (`DRY_RUN would POST /v1/workouts {…}`), and sends none of them. Your answers are kept, so the first run with it off sends them for real. openGym still gets Hevy's changes. Dry-run lines go to the Docker log only, not Telegram.
- **API check:** `docker exec hevy2opengym node src/main.mjs check` makes GET requests only, and confirms your real Hevy account answers the way the sync expects.
- **Upgrading openGym:** use the image tag `og-<new tag>`. If that tag isn't published yet, bump `ARG OPENGYM_REF` in the Dockerfile (or start the workflow by hand with that tag) once the tests pass against it.
- **Start over:** stop the container, delete `state.json`, pair again, and sync. Existing workouts are taken over, not duplicated. Routines made in openGym would be asked about again; answer **Don't send** for ones already in Hevy.

## Tested

Run against an openGym **v1.4.7** API server and a mock Hevy API that checks request bodies like Hevy does. All steps pass (`node test/two-way.test.mjs`; setup in its header). The mock follows Hevy's published OpenAPI spec, including the numeric id that creating a custom exercise returns:

- First sync: Hevy → openGym, and an openGym routine created in Hevy (with a custom exercise made for one Hevy lacks).
- Old openGym history is not pushed.
- A workout logged in openGym is pushed with its warm-up, failure and RPE sets, and the rowing session is sent as distance & duration. The undone set is left out.
- An edit in openGym updates the Hevy copy. An edit in Hevy updates the same openGym workout.
- With `HEVY_WRITES=auto`: when both apps changed the same workout, the newer edit wins.
- Routine edits go both ways.
- A delete in openGym is noted once and the workout isn't brought back. A delete in Hevy removes it from openGym.
- An openGym conflict during a run that is also pushing: the workout reaches Hevy once.
- After every change, the next run changes nothing (no echoes).
- DRY_RUN: no request reaches Hevy, nothing is recorded, and the next live run sends each write once.
- Dated routines: a routine titled with a date is planned on that day; a day you clear stays cleared; a new date moves it; a taken day gets one note; deleting the routine in Hevy frees its day. The title date formats have their own tests (`test/title-date.test.mjs`).
- Questions (`HEVY_WRITES=ask`): a new openGym workout and routine are asked about and nothing is written; the question stays the same on the next run; **Send** sends once and **Don't send** isn't asked again; a Hevy routine edited in openGym is asked about and **Keep in openGym only** writes nothing; changing only openGym's own settings (rest, tempo) asks nothing; edited on both sides, neither app changes until answered, and **Use Hevy's** keeps openGym's rest and tempo; a workout edited on both sides is held across runs and **Use openGym's** sends it once.
- A Hevy routine with a different weight and reps per set (and a rep range) arrives as an openGym pyramid.
- Upgrading old sync state: no questions, nothing sent, and an untouched flattened routine is upgraded to set by set.
- The web site (`test/web.test.mjs`): off unless `WEB_UI`; sign-in, `Secure` behind HTTPS, form tokens, no secret in any page or log; every page; names are escaped; answering a question sends once; setup from an empty container ends in a sync without a restart; the write settings are refused on a site without a password and an environment value always wins; `DEMO` connects to nothing and writes nothing.
- Telegram, through the container's own `sync` command against a fake Telegram API: the question arrives with buttons, a tap from another chat does nothing, a tap from your chat sends the workout once and the message shows the answer.

## Development

```bash
test/run-e2e.sh                  # openGym at the Dockerfile's tag + mock Hevy, all steps
OPENGYM_REF=v1.4.8 test/run-e2e.sh
```

## Credits

The idea comes from [hevy2garmin](https://github.com/drkostas/hevy2garmin) by drkostas, which syncs Hevy workouts to Garmin Connect. Seeing Hevy data flow into Garmin on its own is what started hevy2opengym. This project borrows its approach of a small container that syncs on a schedule, and the layout of its web pages (dashboard, workouts, routines, mappings, history, settings, setup), and points it at openGym, in both directions.

Exercise matching from Hevy to openGym uses openGym's own Hevy importer, from [openGym](https://github.com/DuarteSantos8/openGym) by DuarteSantos8.

## License

AGPL-3.0, because the image bundles code from [openGym](https://github.com/DuarteSantos8/openGym), which is AGPL-3.0. See `LICENSE`.
