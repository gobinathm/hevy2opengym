# hevy2opengym

Two-way sync between **Hevy** and **openGym**. Log a workout in either app and it shows up in the other. It runs on its own: once at start, then every 30 minutes. Give it a Telegram bot token and it reports there.

Unofficial: not made by or affiliated with Hevy or openGym. Hevy's API needs Hevy Pro.

## What syncs

| | Hevy → openGym | openGym → Hevy |
|---|---|---|
| New workout | ✅ | ✅ (logged after the first two-way sync, or from `PUSH_SINCE`) |
| Edited workout | ✅ | ✅ |
| Deleted workout | ✅ removed from openGym | ❌ Hevy's API can't delete; you get one note (log, and Telegram if set) to delete it by hand |
| New / edited routine | ✅ | ✅ |
| Deleted routine | ✅ removed from openGym | ❌ same as workouts, one note |
| Body weight | — | — |

- **Changed in both apps since the last sync:** the newest edit wins.
- **No echoes:** what the sync writes to one app is not copied back on the next run. A workout keeps the same id in openGym however many times it's edited, in either app.
- **Exercises:** Hevy → openGym uses openGym's own Hevy importer, bundled from `OPENGYM_REF`. openGym → Hevy uses the same id table in reverse. An exercise Hevy doesn't have (a catalogue exercise without a Hevy match, or your own) is created once as a Hevy custom exercise and reused after that. It is typed from how you logged it: weight & reps, duration, or distance & duration.
- **Sets:** warm-up, normal and failure set types carry over, and so do RPE (rounded to Hevy's 6–10 steps), rep ranges (double progression), rest times and supersets in routines. Sets you didn't tick as done in openGym aren't sent.
- **Safe with phones syncing at the same moment:** openGym writes use its `baseRev` check, and on a conflict the sync re-reads and retries. Anything already written to Hevy is recorded first, so a retry never creates it twice.

## ⚠️ If Hevy also syncs onward

A workout logged in openGym reaches Hevy. Anything that copies Hevy workouts onward, such as a Hevy → Garmin sync, then copies it there too. That's useful if you didn't record the session anywhere else. If you also recorded it on a watch, you'll get two activities on that service, so delete the duplicate there.

## Files

| File | What it is |
|---|---|
| `Dockerfile` | Stage 1 clones openGym at `OPENGYM_REF` and bundles its importer and exercise catalogue with esbuild; stage 2 is the sync |
| `entry.js`, `package.json` | What gets bundled |
| `src/main.mjs` | Schedule loop, CLI (`sync`, `pair`, `status`, `check`) and Telegram |
| `src/sync.mjs` | Both directions, conflict handling, exercise mapping, dated routines |
| `compose.example.yml` | Example service next to openGym's API |
| `.github/workflows/image.yml` | Tests on every push and pull request; publishes the image from `main` and `v*` tags |
| `test/run-e2e.sh` | Runs the whole end-to-end test locally or in CI |
| `test/mock-hevy.mjs`, `test/two-way.test.mjs` | Fake Hevy API and the end-to-end test |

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
   2. Set `PUSH_TO_HEVY=true` and keep `DRY_RUN=true`. Run `sync` again and read `docker logs hevy2opengym 2>&1 | grep DRY_RUN`. That's every write it would make to Hevy.
   3. Set `DRY_RUN=false` and run `sync` twice. The second run should report `"changed": false`.

   Older openGym workouts are **not** copied to Hevy unless you set `PUSH_SINCE`.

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

All settings are environment variables. Put secrets in the `.env` file next to your compose file, never in git.

| Variable | Default | What it does |
|---|---|---|
| `HEVY_API_KEY` | (required) | Your Hevy API key (Hevy Pro → Settings → Developer) |
| `OPENGYM_URL` | `http://opengym-api:3000` | openGym's API, as the container reaches it |
| `TZ` | UTC | Your time zone. Hevy times become openGym days in it |
| `SYNC_INTERVAL_MINUTES` | `30` | Time between syncs (minimum 5) |
| `SYNC_ROUTINES` | `true` | Sync routines both ways |
| `SYNC_DELETES` | `true` | Deleted in Hevy → removed from openGym |
| `PLAN_DATED_ROUTINES` | `true` | A Hevy routine with a date in its title goes on that day in openGym's plan |
| `PUSH_TO_HEVY` | `true` | `false` = one-way, Hevy → openGym only |
| `DRY_RUN` | `false` | Log every Hevy POST/PUT in full instead of sending it |
| `PUSH_SINCE` | first run with push on | Also copy openGym workouts from this date (ISO time) to Hevy |
| `BACKFILL_SINCE` | (all) | Ignore Hevy workouts older than this (ISO time) |
| `TELEGRAM_BOT_TOKEN` | (off) | Telegram bot token, for reports. See below |
| `TELEGRAM_CHAT_ID` | (off) | Chat the bot reports to |

`compose.example.yml` starts with `PUSH_TO_HEVY=false` and `DRY_RUN=true`, for the rollout in Setup.

## Telegram (optional)

The sync can report to Telegram. With either value left empty, Telegram is off and everything still goes to `docker logs hevy2opengym`.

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

If a message fails to send, the log shows `telegram: HTTP <code>` and the sync carries on. Telegram limits a message to 4,096 characters, so the first sync's report (your whole Hevy history) may be refused if the history is long; later reports are small.

## Day to day

- **Status:** `docker exec hevy2opengym node src/main.mjs status`
- **Log:** `docker logs hevy2opengym` shows one line per sync, for each direction.
- **Telegram:** ⬇️ is from Hevy, ⬆️ is to Hevy, plus routines and notes. An error is sent once, and you get "working again" when it clears.
- **One-way again:** set `PUSH_TO_HEVY=false` to go back to Hevy → openGym only.
- **Dry run:** `DRY_RUN=true` logs every Hevy POST/PUT in full (`DRY_RUN would POST /v1/workouts {…}`) and sends none of them. Nothing is marked as synced, so the first run with it off sends them for real. openGym still gets Hevy's changes. Dry-run lines go to the Docker log only, not Telegram.
- **API check:** `docker exec hevy2opengym node src/main.mjs check` makes GET requests only, and confirms your real Hevy account answers the way the sync expects.
- **Upgrading openGym:** use the image tag `og-<new tag>`. If that tag isn't published yet, bump `ARG OPENGYM_REF` in the Dockerfile (or start the workflow by hand with that tag) once the tests pass against it.
- **Start over:** stop the container, delete `state.json`, pair again, and sync. Existing workouts are taken over, not duplicated, but routines made in openGym would be created in Hevy again.

## Tested

Run against an openGym **v1.4.3** API server and a mock Hevy API that checks request bodies like Hevy does. All steps pass (`node test/two-way.test.mjs`; setup in its header). The mock follows Hevy's published OpenAPI spec, including the numeric id that creating a custom exercise returns:

- First sync: Hevy → openGym, and an openGym routine created in Hevy (with a custom exercise made for one Hevy lacks).
- Old openGym history is not pushed.
- A workout logged in openGym is pushed with its warm-up, failure and RPE sets, and the rowing session is sent as distance & duration. The undone set is left out.
- An edit in openGym updates the Hevy copy. An edit in Hevy updates the same openGym workout.
- When both apps changed the same workout, the newer edit wins.
- Routine edits go both ways.
- A delete in openGym is noted once and the workout isn't brought back. A delete in Hevy removes it from openGym.
- An openGym conflict during a run that is also pushing: the workout reaches Hevy once.
- After every change, the next run changes nothing (no echoes).
- DRY_RUN: no request reaches Hevy, nothing is recorded, and the next live run sends each write once.
- Dated routines: a routine titled with a date is planned on that day; a day you clear stays cleared; a new date moves it; a taken day gets one note; deleting the routine in Hevy frees its day. The title date formats have their own tests (`test/title-date.test.mjs`).

## Development

```bash
test/run-e2e.sh                  # openGym at the Dockerfile's tag + mock Hevy, all steps
OPENGYM_REF=v1.4.4 test/run-e2e.sh
```

## Credits

The idea comes from [hevy2garmin](https://github.com/drkostas/hevy2garmin) by drkostas, which syncs Hevy workouts to Garmin Connect. Seeing Hevy data flow into Garmin on its own is what started hevy2opengym. This project borrows its approach of a small container that syncs on a schedule, and points it at openGym, in both directions.

Exercise matching from Hevy to openGym uses openGym's own Hevy importer, from [openGym](https://github.com/DuarteSantos8/openGym) by DuarteSantos8.

## License

AGPL-3.0, because the image bundles code from [openGym](https://github.com/DuarteSantos8/openGym), which is AGPL-3.0. See `LICENSE`.
