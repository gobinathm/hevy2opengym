// hevy2opengym: runs on its own. Two-way: Hevy ⇄ openGym.
//
//   node src/main.mjs            run forever: sync now, then every SYNC_INTERVAL_MINUTES (default 30)
//   node src/main.mjs sync       one sync, print the result, exit
//   node src/main.mjs pair CODE  pair with openGym (code from Settings → Account → Pair the mobile app)
//   node src/main.mjs status     paired?, last run, linked workouts
//   node src/main.mjs check      read-only (GET) check of the real Hevy API's answers
//   node src/main.mjs pending    open questions (writes to Hevy waiting for your answer)
//   node src/main.mjs answer K C answer question K with choice C (e.g. answer 3 s); the next sync acts on it
//
// Optional Telegram: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID → a message when workouts or routines
// change, an error once (not every run), "working again" when it clears, and every question
// about a Hevy write as a message with buttons. A tap is picked up within ~20 s and acted on
// straight away. Unanswered questions are asked again once a day; nothing is sent meanwhile.
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig, saveSettings, fromEnv, setupComplete, WRITE_KEYS, SECRET_KEYS } from './config.mjs'
import { startWeb } from './web/server.mjs'
import { demoStore, demoActions } from './web/demo.mjs'
import { runSync, openGym, checkHevy, answerQuestion, questionText, CHOICES } from './sync.mjs'

// Read fresh on every access, so settings saved from the web site apply without a restart.
const env = new Proxy({}, { get: (_, k) => loadConfig()[k] })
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
const tgOn = () => !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)
const DAY = 86400000
const MAX_OPEN = 5
async function tg(method, body) {
  if (!tgOn()) return null
  try {
    const r = await fetch(`${env.TELEGRAM_API_URL || 'https://api.telegram.org'}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const j = await r.json().catch(() => null)
    if (!r.ok) log(`telegram ${method}: HTTP ${r.status}${j?.description ? ` (${j.description})` : ''}`)
    return j?.ok ? j.result : null
  } catch (e) { log(`telegram ${method}:`, e.message); return null }
}
const telegram = text => tg('sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })

// Button taps → answers. Only taps from TELEGRAM_CHAT_ID count. Call with the lock held.
async function collectAnswers() {
  if (!tgOn()) return 0
  const ups = await tg('getUpdates', { offset: store.read().tgOffset || 0, timeout: 0, allowed_updates: ['callback_query'] })
  if (!ups?.length) return 0
  const st = store.read()
  let n = 0
  for (const u of ups) {
    st.tgOffset = u.update_id + 1
    const q = u.callback_query
    if (!q?.data?.startsWith('h2o:')) continue
    if (String(q.message?.chat?.id) !== String(env.TELEGRAM_CHAT_ID)) { await tg('answerCallbackQuery', { callback_query_id: q.id }); continue }
    const [, k, c] = q.data.split(':')
    try {
      const p = answerQuestion(st, k, c)
      n++
      await tg('answerCallbackQuery', { callback_query_id: q.id, text: `${p.label}: on its way` })
      await tg('editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: q.message.message_id, text: `${questionText(p)}\n\n→ ${p.label}` })
    } catch (e) {
      await tg('answerCallbackQuery', { callback_query_id: q.id, text: e.message.slice(0, 190) })
      await tg('editMessageReplyMarkup', { chat_id: env.TELEGRAM_CHAT_ID, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } })
    }
  }
  store.write(st)
  return n
}

// New questions (and ones unanswered for a day) go out; outdated ones lose their buttons.
async function sendQuestions(st, report) {
  for (const msg of report?.stale || []) {
    await tg('editMessageReplyMarkup', { chat_id: env.TELEGRAM_CHAT_ID, message_id: msg, reply_markup: { inline_keyboard: [] } })
  }
  // At most MAX_OPEN questions on screen at a time; the rest follow as you answer.
  const unanswered = Object.values(st.pending || {}).filter(p => !st.answers?.[p.k])
  let room = MAX_OPEN - unanswered.filter(p => p.askedAt && Date.now() - Date.parse(p.askedAt) < DAY).length
  const queued = unanswered.filter(p => !p.askedAt || Date.now() - Date.parse(p.askedAt) >= DAY).length
  if (queued > room && tgOn() && st.queuedTold !== queued) {
    st.queuedTold = queued
    await telegram(`🕓 ${queued - Math.max(0, room)} more question(s) about Hevy writes are waiting; they come ${MAX_OPEN} at a time as you answer (all of them: node src/main.mjs pending)`)
  }
  for (const p of unanswered) {
    if (p.askedAt && Date.now() - Date.parse(p.askedAt) < DAY) continue
    if (tgOn() && room-- <= 0) continue
    const how = CHOICES[p.kind].map(([c, l]) => `${c} = ${l}`).join(', ')
    if (!tgOn()) {
      log(`question ${p.k}: ${questionText(p).replace(/\n/g, ' | ')} || answer: node src/main.mjs answer ${p.k} <${how}>`)
      p.askedAt = new Date().toISOString()
      continue
    }
    if (p.msg) await tg('editMessageReplyMarkup', { chat_id: env.TELEGRAM_CHAT_ID, message_id: p.msg, reply_markup: { inline_keyboard: [] } })
    const m = await tg('sendMessage', {
      chat_id: env.TELEGRAM_CHAT_ID, text: questionText(p).slice(0, 4000), disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [CHOICES[p.kind].map(([c, l]) => ({ text: l, callback_data: `h2o:${p.k}:${c}` }))] },
    })
    if (m) { p.msg = m.message_id; p.askedAt = new Date().toISOString() }
  }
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

// The last 100 sync results, newest first, for the web site History page.
function addHistory(ok, text) {
  if (ok) log(text)
  const st = store.read()
  st.history = [{ at: new Date().toISOString(), ok, text }, ...(st.history || [])].slice(0, 100)
  store.write(st)
}

async function syncOnce() {
  return withLock(async () => {
    let report = null, err = null
    await collectAnswers()
    try { report = await runSync(store, loadConfig(), log) } catch (e) { err = e.message }
    const st = store.read()
    const text = messageFor(report || {}, err, st)
    if (text) await telegram(text)
    if (!err) await sendQuestions(st, report)
    store.write(st)
    if (err) { log('sync failed:', err); addHistory(false, err); return { ok: false, error: err } }
    addHistory(true, `sync: from Hevy +${report.added.length} ~${report.updated.length} -${report.deleted.length} | to Hevy +${report.pushed.length} ~${report.pushedUpdates.length} | routines ${JSON.stringify(report.routines)}${report.waiting ? ` | waiting on ${report.waiting} answer(s)` : ''}${report.dryRun?.length ? ` | DRY_RUN held back ${report.dryRun.length} Hevy write(s)` : ''}${report.notes.length ? ' | ' + report.notes.join('; ') : ''}`)
    return { ok: true, ...report }
  })
}

// An answer from the command line or the web site; the Telegram message shows it too. Call with the lock held.
async function recordAnswer(key, choice, via) {
  const st = store.read()
  const p = answerQuestion(st, key, choice)
  store.write(st)
  if (p.msg) await tg('editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: p.msg, text: `${questionText(p)}\n\n→ ${p.label} (${via})` })
  return p
}

// ---------------------------------------------------------------- web site --
const sleep = ms => new Promise(r => setTimeout(r, ms))
const BUSY = 'a sync is running, try again in a minute'
let kick = () => {}                                // set by `run`: sync now instead of at the next tick
async function waitLock(fn) {                      // the site waits up to 10 s for a running sync
  for (let t = 0; t <= 10000; t += 500) {
    const r = await withLock(fn)
    if (!r?.skipped) return r
    await sleep(500)
  }
  throw new Error(BUSY)
}
const EDITABLE = ['SYNC_ROUTINES', 'PLAN_DATED_ROUTINES', 'SYNC_DELETES', 'SYNC_INTERVAL_MINUTES', ...WRITE_KEYS, 'TELEGRAM_CHAT_ID', 'HEVY_API_KEY', 'TELEGRAM_BOT_TOKEN']
const afterSetup = () => { if (setupComplete(loadConfig(), store.read())) kick() }
const notFromEnv = key => { if (fromEnv(key)) throw new Error(`${key} is set in the container environment; change it there`) }

const webActions = {
  async syncNow() {
    for (let t = 0; t <= 10000; t += 500) {
      const r = await syncOnce()
      if (!r?.skipped) return r
      await sleep(500)
    }
    throw new Error(BUSY)
  },
  async answer(key, choice) {
    const p = await waitLock(() => recordAnswer(key, choice, 'from the web site'))
    await webActions.syncNow()
    return p
  },
  async setHevyKey(key) {
    notFromEnv('HEVY_API_KEY')
    key = key.trim()
    if (!key) throw new Error('Paste your Hevy API key (hevy.com → Settings → Developer)')
    await checkHevy(key, () => {})
    saveSettings({ HEVY_API_KEY: key })
    afterSetup()
  },
  async pair(url, code) {
    url = url.trim().replace(/\/+$/, '')
    if (url && url !== env.OPENGYM_URL) { notFromEnv('OPENGYM_URL'); saveSettings({ OPENGYM_URL: url }) }
    if (!code.trim()) throw new Error('Enter the pairing code from openGym (Settings → Account → Pair the mobile app)')
    const r = await openGym(env.OPENGYM_URL, () => '').redeem(code.trim().toUpperCase())
    await waitLock(() => { const st = store.read(); st.token = r.token; st.lastError = null; store.write(st) })
    afterSetup()
    return { name: r.user?.name }
  },
  async setTelegram(token, chat) {
    token = token.trim() || env.TELEGRAM_BOT_TOKEN || ''
    chat = chat.trim() || env.TELEGRAM_CHAT_ID || ''
    if (!token || !chat) throw new Error('Enter the bot token and your chat id')
    const res = await fetch(`${env.TELEGRAM_API_URL || 'https://api.telegram.org'}/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: '✅ hevy2opengym is connected. Questions about Hevy writes will come here.' }),
    }).catch(() => null)
    const j = await res?.json().catch(() => null)
    if (!j?.ok) throw new Error(`Telegram said no${j?.description ? ': ' + j.description : ''}`)
    const patch = {}
    if (!fromEnv('TELEGRAM_BOT_TOKEN')) patch.TELEGRAM_BOT_TOKEN = token
    if (!fromEnv('TELEGRAM_CHAT_ID')) patch.TELEGRAM_CHAT_ID = chat
    saveSettings(patch)
  },
  saveSettings(body, { locked }) {
    const patch = {}
    for (const k of EDITABLE) {
      if (!(k in body) || fromEnv(k)) continue
      if (SECRET_KEYS.includes(k) && !String(body[k]).trim()) continue      // empty = keep
      patch[k] = String(body[k]).trim()
    }
    const bad = locked ? WRITE_KEYS.filter(k => k in patch) : []
    if (bad.length) return { refused: `Set WEB_PASSWORD to change ${bad.join(', ')} here, or set them in compose.` }
    saveSettings(patch)
    return {}
  },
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
} else if (cmd === 'pending') {
  const st = store.read()
  const open = Object.values(st.pending || {})
  if (!open.length) console.log('No open questions.')
  for (const p of open) {
    const a = st.answers?.[p.k]
    console.log(`[${p.k}] ${questionText(p).replace(/\n/g, '\n    ')}`)
    console.log(a ? `    answered: ${CHOICES[p.kind].find(([c]) => c === a)?.[1]} (acted on at the next sync)`
      : `    answer: node src/main.mjs answer ${p.k} <${CHOICES[p.kind].map(([c, l]) => `${c} = ${l}`).join(' | ')}>`)
  }
} else if (cmd === 'answer') {
  const choice = process.argv[4]
  if (!arg || !choice) { console.error('usage: answer KEY CHOICE   (see: pending)'); process.exit(2) }
  const r = await withLock(() => recordAnswer(arg, choice, 'from the command line')).catch(e => ({ error: e.message }))
  if (r.skipped) { console.error('a sync is running; try again in a minute'); process.exit(1) }
  if (r.error) { console.error(r.error); process.exit(1) }
  console.log(`Recorded: ${r.label}. It happens at the next sync (now: node src/main.mjs sync).`)
} else if (cmd === 'status') {
  const st = store.read()
  console.log(JSON.stringify({
    paired: !!st.token, lastRun: st.lastRun || null, lastError: st.lastError || null,
    linkedWorkouts: Object.keys(st.mapping || {}).length, openQuestions: Object.keys(st.pending || {}).length, lastReport: st.lastReport || null,
  }, null, 2))
} else if (cmd === 'run' && /^(1|true|yes|on)$/i.test(env.DEMO || '')) {
  // Public demo: the site on made-up data. No sync loop, no Telegram, nothing on disk.
  const overrides = {}
  const store = demoStore()
  const cfg = () => ({ ...loadConfig(), HEVY_API_KEY: 'demo', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', WEB_PASSWORD: '', ...overrides })
  const web = startWeb({ cfg, store, actions: demoActions(store, overrides), demo: true, log })
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { web.close(); process.exit(0) })
} else if (cmd === 'run') {
  const every = () => Math.max(5, Number(env.SYNC_INTERVAL_MINUTES) || 30) * 60000
  log(`hevy2opengym: syncing every ${every() / 60000} min, openGym at ${env.OPENGYM_URL}`)
  fs.rmSync(lockFile, { force: true })            // a fresh container holds no lock
  let timer
  // One timer chain. A kick or a Telegram tap during a sync runs one more sync right after it.
  let ticking = false, again = false
  const tick = async () => {
    if (ticking) { again = true; return }
    ticking = true
    clearTimeout(timer)
    try {
      do {
        again = false
        if (!setupComplete(loadConfig(), store.read())) log(env.WEB_UI === 'true' ? `not set up yet: open the web site (port ${env.WEB_PORT}) or run pair CODE` : 'not set up yet: set HEVY_API_KEY, then docker exec hevy2opengym node src/main.mjs pair CODE')
        else await syncOnce()
      } while (again)
    } finally {
      ticking = false
      timer = setTimeout(tick, every())
    }
  }
  // Telegram taps between syncs: picked up every 20 s, and a sync runs right away to act on them.
  const poll = setInterval(async () => {
    if (!tgOn()) return                          // Telegram may be set up later on the web site
    const n = await withLock(collectAnswers)
    if (typeof n === 'number' && n > 0) { clearTimeout(timer); tick() }
  }, 20000)
  kick = () => { clearTimeout(timer); tick() }
  const web = env.WEB_UI === 'true' ? startWeb({ cfg: loadConfig, store, actions: webActions, log }) : null
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { clearTimeout(timer); clearInterval(poll); web?.close(); process.exit(0) })
  tick()
} else {
  console.error('commands: run | sync | pair CODE | status | check | pending | answer KEY CHOICE'); process.exit(2)
}
