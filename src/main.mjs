// hevy2opengym: runs on its own. Two-way: Hevy ⇄ openGym.
//
//   node src/main.mjs            run forever: sync now, then every SYNC_INTERVAL_MINUTES (default 30)
//   node src/main.mjs sync       one sync, print the result, exit
//   node src/main.mjs pair CODE  pair with openGym (code from Settings → Account → Pair the mobile app)
//   node src/main.mjs status     paired?, last run, linked workouts
//   node src/main.mjs check      read-only (GET) check of the real Hevy API's answers
//
// Optional Telegram: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID → a message when workouts or routines
// change, an error once (not every run), and "working again" when it clears.
import fs from 'node:fs'
import path from 'node:path'
import { runSync, openGym, checkHevy } from './sync.mjs'

const env = { DATA_DIR: '/data', OPENGYM_URL: 'http://opengym-api:3000', SYNC_INTERVAL_MINUTES: '30', ...process.env }
const stateFile = path.join(env.DATA_DIR, 'state.json')
const lockFile = path.join(env.DATA_DIR, 'sync.lock')
const log = (...a) => console.log(new Date().toISOString(), ...a)

const store = {
  read() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { return {} } },
  write(st) {
    fs.mkdirSync(env.DATA_DIR, { recursive: true })
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(st), { mode: 0o600 })
    fs.renameSync(stateFile + '.tmp', stateFile)
  },
}

// One sync at a time, also between the loop and a `docker exec … sync` by hand.
function withLock(fn) {
  try {
    const fd = fs.openSync(lockFile, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd)
  } catch {
    const age = Date.now() - (fs.statSync(lockFile, { throwIfNoEntry: false })?.mtimeMs || 0)
    if (age < 10 * 60000) return Promise.resolve({ skipped: 'another sync is running' })
    fs.rmSync(lockFile, { force: true })          // left behind by a crash
    return withLock(fn)
  }
  return Promise.resolve().then(fn).finally(() => fs.rmSync(lockFile, { force: true }))
}

// ---------------------------------------------------------------- Telegram --
async function telegram(text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
    })
    if (!r.ok) log(`telegram: HTTP ${r.status}`)
  } catch (e) { log('telegram:', e.message) }
}

export function messageFor(report, err, st) {
  if (err) {
    if (st.lastError === err) return null          // told already
    st.lastError = err
    return `⚠️ Hevy ⇄ openGym sync failed\n${err}`
  }
  const hadError = !!st.lastError
  st.lastError = null
  const lines = []
  const list = (icon, label, items) => { if (items?.length) lines.push(`${icon} ${label}: ${items.join(', ')}`) }
  list('⬇️ ➕', 'From Hevy', report.added)
  list('⬇️ ✏️', 'Updated from Hevy', report.updated)
  list('⬇️ 🗑️', 'Removed (deleted in Hevy)', report.deleted)
  list('⬆️ ➕', 'To Hevy', report.pushed)
  list('⬆️ ✏️', 'Updated in Hevy', report.pushedUpdates)
  const rt = report.routines || {}
  const rparts = [rt.added && `${rt.added} from Hevy`, rt.updated && `${rt.updated} updated from Hevy`,
    rt.pushed && `${rt.pushed} sent to Hevy`, rt.deleted && `${rt.deleted} removed`].filter(Boolean)
  if (rparts.length) lines.push(`📋 Routines: ${rparts.join(', ')}`)
  list('📅', 'Planned in openGym', rt.planned)
  for (const n of report.notes || []) lines.push(`ℹ️ ${n}`)
  if (!lines.length) return hadError ? '✅ Hevy ⇄ openGym sync is working again' : null
  return `🏋️ Hevy ⇄ openGym\n${lines.join('\n')}`
}

async function syncOnce() {
  return withLock(async () => {
    let report = null, err = null
    try { report = await runSync(store, env, log) } catch (e) { err = e.message }
    const st = store.read()
    const text = messageFor(report || {}, err, st)
    store.write(st)
    if (text) await telegram(text)
    if (err) { log('sync failed:', err); return { ok: false, error: err } }
    log(`sync: from Hevy +${report.added.length} ~${report.updated.length} -${report.deleted.length} | to Hevy +${report.pushed.length} ~${report.pushedUpdates.length} | routines ${JSON.stringify(report.routines)}${report.dryRun?.length ? ` | DRY_RUN held back ${report.dryRun.length} Hevy write(s)` : ''}${report.notes.length ? ' | ' + report.notes.join('; ') : ''}`)
    return { ok: true, ...report }
  })
}

// --------------------------------------------------------------------- CLI --
const [cmd = 'run', arg] = process.argv.slice(2)

if (cmd === 'pair') {
  if (!arg) { console.error('usage: pair CODE'); process.exit(2) }
  try {
    const r = await openGym(env.OPENGYM_URL, () => '').redeem(arg.trim().toUpperCase())
    const st = store.read(); st.token = r.token; st.lastError = null; store.write(st)
    console.log(`Paired with openGym as ${r.user?.name || 'your profile'}. Next sync will run on schedule (or run: sync).`)
  } catch (e) { console.error(e.message); process.exit(1) }
} else if (cmd === 'sync') {
  const r = await syncOnce()
  console.log(JSON.stringify(r, null, 2))
  process.exit(r.ok === false ? 1 : 0)
} else if (cmd === 'check') {
  // GET requests only: does the real Hevy API answer the way the sync expects?
  try { await checkHevy(env.HEVY_API_KEY || '') } catch (e) { console.error(e.message); process.exit(1) }
} else if (cmd === 'status') {
  const st = store.read()
  console.log(JSON.stringify({
    paired: !!st.token, lastRun: st.lastRun || null, lastError: st.lastError || null,
    linkedWorkouts: Object.keys(st.mapping || {}).length, lastReport: st.lastReport || null,
  }, null, 2))
} else if (cmd === 'run') {
  const every = Math.max(5, Number(env.SYNC_INTERVAL_MINUTES) || 30) * 60000
  log(`hevy2opengym: syncing every ${every / 60000} min, openGym at ${env.OPENGYM_URL}`)
  fs.rmSync(lockFile, { force: true })            // a fresh container holds no lock
  let timer
  const tick = async () => {
    if (!store.read().token) log('not paired yet: docker exec hevy2opengym node src/main.mjs pair CODE')
    else await syncOnce()
    timer = setTimeout(tick, every)
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { clearTimeout(timer); process.exit(0) })
  tick()
} else {
  console.error('commands: run | sync | pair CODE | status | check'); process.exit(2)
}
