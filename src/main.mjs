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
import { loadConfig } from './config.mjs'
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
  const r = await withLock(async () => {
    const st = store.read()
    const p = answerQuestion(st, arg, choice)
    store.write(st)
    if (p.msg) await tg('editMessageText', { chat_id: env.TELEGRAM_CHAT_ID, message_id: p.msg, text: `${questionText(p)}\n\n→ ${p.label} (from the command line)` })
    return p
  }).catch(e => ({ error: e.message }))
  if (r.skipped) { console.error('a sync is running; try again in a minute'); process.exit(1) }
  if (r.error) { console.error(r.error); process.exit(1) }
  console.log(`Recorded: ${r.label}. It happens at the next sync (now: node src/main.mjs sync).`)
} else if (cmd === 'status') {
  const st = store.read()
  console.log(JSON.stringify({
    paired: !!st.token, lastRun: st.lastRun || null, lastError: st.lastError || null,
    linkedWorkouts: Object.keys(st.mapping || {}).length, openQuestions: Object.keys(st.pending || {}).length, lastReport: st.lastReport || null,
  }, null, 2))
} else if (cmd === 'run') {
  const every = () => Math.max(5, Number(env.SYNC_INTERVAL_MINUTES) || 30) * 60000
  log(`hevy2opengym: syncing every ${every() / 60000} min, openGym at ${env.OPENGYM_URL}`)
  fs.rmSync(lockFile, { force: true })            // a fresh container holds no lock
  let timer
  const tick = async () => {
    if (!store.read().token) log('not paired yet: docker exec hevy2opengym node src/main.mjs pair CODE')
    else await syncOnce()
    timer = setTimeout(tick, every())
  }
  // Telegram taps between syncs: picked up every 20 s, and a sync runs right away to act on them.
  const poll = tgOn() ? setInterval(async () => {
    const n = await withLock(collectAnswers)
    if (typeof n === 'number' && n > 0) { clearTimeout(timer); tick() }
  }, 20000) : null
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { clearTimeout(timer); clearInterval(poll); process.exit(0) })
  tick()
} else {
  console.error('commands: run | sync | pair CODE | status | check | pending | answer KEY CHOICE'); process.exit(2)
}
