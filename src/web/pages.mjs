// Page bodies: pure functions of ctx = { st, cfg, csrf, locked, demo } → HTML. They never call Hevy or openGym.
import { esc, when, form, button } from './html.mjs'
import { fromEnv, WRITE_KEYS, setupComplete } from '../config.mjs'
import { CHOICES, questionText } from '../sync.mjs'

const empty = text => `<p class="muted">${esc(text)}</p>`
const card = (body, cls = '') => `<section class="card ${cls}">${body}</section>`
const stat = (label, value) => `<div class="stat"><div class="stat-v">${esc(value)}</div><div class="stat-l">${esc(label)}</div></div>`
const table = (head, rows) => rows.length
  ? `<div class="tbl-wrap"><table class="tbl"><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  : ''
const side = from => from === 'og' ? '<span class="pill pill-og">from openGym</span>' : '<span class="pill pill-hevy">from Hevy</span>'
const open = st => Object.values(st.pending || {}).filter(p => !st.answers?.[p.k])

// ------------------------------------------------------------------------------------ sign-in --
export const login = (ctx, error = '') => card(`${error ? `<p class="err">${esc(error)}</p>` : ''}
  ${form('/login', ctx.csrf, `<label class="lbl">Password<input class="inp" type="password" name="password" autofocus autocomplete="current-password"></label>${button('Sign in')}`, 'stack')}`, 'narrow')

// ---------------------------------------------------------------------------------- dashboard --
export function dashboard({ st, cfg, csrf }) {
  const rep = st.lastReport || {}
  const every = Math.max(5, Number(cfg.SYNC_INTERVAL_MINUTES) || 30)
  const next = st.lastRun ? new Date(Date.parse(st.lastRun) + every * 60000).toISOString() : null
  const fromHevy = (rep.added?.length || 0) + (rep.updated?.length || 0)
  const toHevy = (rep.pushed?.length || 0) + (rep.pushedUpdates?.length || 0)
  const waiting = open(st).length
  const recent = (st.history || []).slice(0, 5)
  return `${st.lastError ? `<div class="err-box"><strong>Last sync failed.</strong> ${esc(st.lastError)}</div>` : ''}
  ${card(`<div class="row"><div><div class="muted">Last sync</div><div class="big">${esc(when(st.lastRun))}</div>
    <div class="muted">Next around ${esc(when(next))} · every ${every} min${/^(1|true|yes|on)$/i.test(cfg.DRY_RUN || '') ? ' · <strong>DRY_RUN on</strong>' : ''}</div></div>
    ${form('/sync', csrf, button('Sync now'))}</div>`)}
  <div class="stats">${stat('From Hevy, last sync', fromHevy)}${stat('To Hevy, last sync', toHevy)}${stat('Waiting on you', waiting)}
    ${stat('Linked workouts', Object.keys(st.mapping || {}).length)}${stat('Linked routines', Object.keys(st.rmap || {}).length)}</div>
  ${waiting ? card(`<p>${waiting} question${waiting > 1 ? 's' : ''} about writing to Hevy. <a class="link" href="/questions">Answer them</a></p>`, 'note') : ''}
  ${card(`<h2 class="h2">Recent syncs</h2>${recent.length ? historyRows(recent) : empty('No syncs yet.')}`)}`
}

// ------------------------------------------------------------------------- workouts / routines --
export function workouts({ st }) {
  const rows = Object.entries(st.mapping || {})
    .map(([hid, m]) => ({ hid, m, n: st.names?.w?.[hid] || {} }))
    .sort((a, b) => String(b.n.d || '').localeCompare(String(a.n.d || '')))
    .map(({ m, n }) => [esc(n.d || '–'), esc(n.t || '(name not seen yet)'), side(m.from), esc(when(m.u))])
  return card(`<p class="muted">Each workout that exists in both Hevy and openGym, and where it was first logged.</p>
    ${table(['Date', 'Workout', 'Came', 'Last change in Hevy'], rows) || empty('No linked workouts yet.')}`)
}

export function routines({ st }) {
  const rows = Object.entries(st.rmap || {})
    .map(([hid, r]) => [esc(st.names?.r?.[hid] || '(name not seen yet)'), side(r.from), esc(when(r.u))])
    .sort((a, b) => a[0].localeCompare(b[0]))
  return card(`<p class="muted">Routines kept the same in Hevy and openGym. Sets per set (pyramids) come over as they are in Hevy.</p>
    ${table(['Routine', 'Came', 'Last change in Hevy'], rows) || empty('No linked routines yet.')}`)
}

// ---------------------------------------------------------------------------------- questions --
export function questions({ st, csrf }) {
  const all = Object.values(st.pending || {}).sort((a, b) => Number(a.k) - Number(b.k))
  if (!all.length) return card(empty('No open questions. Every write to Hevy waits here (and in Telegram) for your answer.'))
  return all.map(p => {
    const a = st.answers?.[p.k]
    const [head, ...rest] = questionText(p).split('\n')
    const choices = CHOICES[p.kind] || []
    const body = a
      ? `<p class="muted">Answered: ${esc(choices.find(([c]) => c === a)?.[1] || a)} (done at the next sync)</p>`
      : form(`/questions/${p.k}`, csrf, `<div class="btns">${choices.map(([c, l], i) => button(l, i ? 'ghost' : 'primary', `name="choice" value="${esc(c)}"`)).join('')}</div>`)
    return card(`<div class="muted">Question ${esc(p.k)}</div><h2 class="h2">${esc(head)}</h2>
      <pre class="q">${esc(rest.join('\n'))}</pre>${body}`)
  }).join('')
}

// ---------------------------------------------------------------------------------- exercises --
export function exercises({ st }) {
  const titles = new Map((st.templates || []).map(t => [String(t.id), t.title]))
  const created = st.createdEx || {}
  const rows = Object.entries(st.exMap || {})
    .map(([og, hid]) => [esc(titles.get(String(hid)) || created[og] || hid), `<code>${esc(og)}</code>`,
      created[og] ? '<span class="pill pill-og">created by this sync</span>' : '<span class="pill">matched</span>'])
    .sort((a, b) => a[0].localeCompare(b[0]))
  return card(`<p class="muted">openGym exercises and the Hevy exercise each one is sent as. Hevy exercises created by this sync are marked; you can rename or delete them in the Hevy app.</p>
    ${table(['Hevy exercise', 'openGym id', ''], rows) || empty('No exercises sent to Hevy yet.')}`)
}

// ------------------------------------------------------------------------------------ history --
const historyRows = rows => table(['When', '', 'Result'],
  rows.map(h => [esc(when(h.at)), h.ok ? '<span class="pill pill-ok">ok</span>' : '<span class="pill pill-err">failed</span>', `<span class="mono">${esc(h.text)}</span>`]))
export const history = ({ st }) => card((st.history || []).length ? historyRows(st.history) : empty('No syncs yet.'))

// ---------------------------------------------------------------------------- setup / settings --
const BOOL = ['true', 'false']
const FIELDS = [
  ['SYNC_ROUTINES', 'Sync routines', BOOL, 'true'],
  ['PLAN_DATED_ROUTINES', 'Put dated Hevy routines on openGym\'s calendar', BOOL, 'true'],
  ['SYNC_DELETES', 'Remove from openGym what you delete in Hevy', BOOL, 'true'],
  ['SYNC_INTERVAL_MINUTES', 'Sync every (minutes, at least 5)', null, '30'],
  ['PUSH_TO_HEVY', 'Send openGym workouts and routines to Hevy', BOOL, 'true'],
  ['HEVY_WRITES', 'Writes to Hevy', ['ask', 'auto'], 'ask'],
  ['DRY_RUN', 'Dry run (log Hevy writes, send nothing)', BOOL, 'false'],
]

function field({ cfg, locked }, [key, label, options, def]) {
  const env = fromEnv(key), lockedWrite = locked && WRITE_KEYS.includes(key)
  const cur = String(cfg[key] ?? def)
  const dis = env || lockedWrite ? ' disabled' : ''
  const input = options
    ? `<select name="${key}" class="inp"${dis}>${options.map(o => `<option value="${o}"${o === cur ? ' selected' : ''}>${o === 'true' ? 'yes' : o === 'false' ? 'no' : o}</option>`).join('')}</select>`
    : `<input name="${key}" class="inp" inputmode="numeric" value="${esc(cur)}"${dis}>`
  const why = env ? 'set by environment' : lockedWrite ? 'set WEB_PASSWORD to change this here' : ''
  return `<label class="lbl"><span>${esc(label)} <code class="key">${key}</code></span>${input}${why ? `<span class="hint">${why}</span>` : ''}</label>`
}

const secret = (cfg, key, label) => {
  const env = fromEnv(key)
  return `<label class="lbl"><span>${esc(label)} <code class="key">${key}</code> · ${cfg[key] ? 'set' : 'not set'}</span>
    <input name="${key}" class="inp" type="password" autocomplete="off" placeholder="${cfg[key] ? 'leave empty to keep' : ''}"${env ? ' disabled' : ''}>
    ${env ? '<span class="hint">set by environment</span>' : ''}</label>`
}

const syncForm = (ctx, back) => form('/settings', ctx.csrf, `<input type="hidden" name="back" value="${back}">
  <div class="grid2">${FIELDS.map(f => field(ctx, f)).join('')}</div>
  ${ctx.locked ? '<p class="hint">The three settings that write to Hevy can only be changed here when the site has a password (WEB_PASSWORD). Otherwise set them in compose.</p>' : ''}
  ${button('Save')}`, 'stack')

const LOCKED_KEYS = '<p class="hint">Done. To change it here, set WEB_PASSWORD (or use environment variables and pair CODE).</p>'

export function setup(ctx) {
  const { st, cfg, csrf } = ctx
  const done = setupComplete(cfg, st)
  const step = (n, title, ok, body) => card(`<h2 class="h2"><span class="step${ok ? ' step-ok' : ''}">${ok ? '✓' : n}</span> ${esc(title)}</h2>${body}`)
  return `${done ? card('<p>Set up. <a class="link" href="/">Go to the dashboard</a>.</p>', 'note') : card('<p>You can also set everything with environment variables and <code>node src/main.mjs pair CODE</code>; whatever the environment sets wins over this page.</p>', 'note')}
  ${step(1, 'Hevy API key', !!cfg.HEVY_API_KEY, fromEnv('HEVY_API_KEY') ? '<p class="hint">Set by environment.</p>' : ctx.keysLocked ? LOCKED_KEYS
    : form('/setup/hevy', csrf, `<p class="muted">From hevy.com → Settings → Developer (Hevy Pro). Checked with read-only requests before it is saved.</p>
      <input class="inp" type="password" name="HEVY_API_KEY" autocomplete="off" placeholder="${cfg.HEVY_API_KEY ? 'set: paste a new one to replace it' : ''}">${button('Check and save')}`, 'stack'))}
  ${step(2, 'openGym', !!st.token, ctx.keysLocked ? LOCKED_KEYS : form('/setup/opengym', csrf, `<p class="muted">In openGym: Settings → Account → Pair the mobile app. Paste the code here.</p>
      <label class="lbl"><span>openGym address</span><input class="inp" name="OPENGYM_URL" value="${esc(cfg.OPENGYM_URL)}"${fromEnv('OPENGYM_URL') ? ' disabled' : ''}></label>
      <label class="lbl"><span>Pairing code</span><input class="inp" name="code" autocomplete="off"></label>${button(st.token ? 'Pair again' : 'Pair')}`, 'stack'))}
  ${step(3, 'Telegram (optional)', !!(cfg.TELEGRAM_BOT_TOKEN && cfg.TELEGRAM_CHAT_ID), form('/setup/telegram', csrf, `<p class="muted">Questions about writes to Hevy come as messages with buttons. Use a bot no other program reads.</p>
      ${secret(cfg, 'TELEGRAM_BOT_TOKEN', 'Bot token')}
      <label class="lbl"><span>Your chat id <code class="key">TELEGRAM_CHAT_ID</code></span><input class="inp" name="TELEGRAM_CHAT_ID" value="${esc(cfg.TELEGRAM_CHAT_ID || '')}"${fromEnv('TELEGRAM_CHAT_ID') ? ' disabled' : ''}></label>
      ${button('Send a test message and save')}`, 'stack'))}
  ${step(4, 'What to sync', false, syncForm(ctx, 'setup'))}`
}

export function settings(ctx) {
  const { cfg, csrf } = ctx
  return `${card(`<h2 class="h2">Sync</h2>${syncForm(ctx, 'settings')}`)}
  ${card(`<h2 class="h2">Keys</h2>${form('/settings', csrf, `${ctx.keysLocked ? '<p class="hint">Hevy API key: set. Set WEB_PASSWORD to change it here.</p>' : secret(cfg, 'HEVY_API_KEY', 'Hevy API key')}${secret(cfg, 'TELEGRAM_BOT_TOKEN', 'Telegram bot token')}
    <label class="lbl"><span>Telegram chat id <code class="key">TELEGRAM_CHAT_ID</code></span><input class="inp" name="TELEGRAM_CHAT_ID" value="${esc(cfg.TELEGRAM_CHAT_ID || '')}"${fromEnv('TELEGRAM_CHAT_ID') ? ' disabled' : ''}></label>
    ${button('Save')}`, 'stack')}
    <p class="hint">openGym: ${esc(cfg.OPENGYM_URL)} · <a class="link" href="/setup">pair again</a></p>`)}`
}
