// The web site (WEB_UI=true), end to end: `node src/main.mjs run` against the e2e openGym (:3999)
// and mock Hevy (:4999), on a copy of the state test/two-way.test.mjs left in /tmp/h2odata.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

const OG = 'http://localhost:3999', HV = 'http://localhost:4999'
const PORT = 4997, BASE = `http://localhost:${PORT}`
const kids = new Set()                       // started sites are stopped even when an assertion fails
process.on('exit', () => { for (const k of kids) k.kill() })
const sleep = ms => new Promise(r => setTimeout(r, ms))

function copyState() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'h2o-web-'))
  fs.copyFileSync('/tmp/h2odata/state.json', path.join(d, 'state.json'))
  return d
}

// Start the container's run loop with the site on; returns helpers and stop().
async function site(extra = {}, dataDir = copyState()) {
  const env = { PATH: process.env.PATH, DATA_DIR: dataDir, OPENGYM_URL: OG, HEVY_API_URL: HV, HEVY_API_KEY: 'test-key',
    WEB_UI: 'true', WEB_PORT: String(PORT), ...extra }
  for (const [k, v] of Object.entries(env)) if (v === null) delete env[k]
  const p = spawn(process.execPath, ['src/main.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  kids.add(p); p.on('exit', () => kids.delete(p))
  let out = ''; p.stdout.on('data', c => { out += c }); p.stderr.on('data', c => { out += c })
  const up = async () => { for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/site.css'); return true } catch { await sleep(100) } } return false }
  if (env.WEB_UI === 'true' && !(await up())) { p.kill(); throw new Error('site did not start:\n' + out) }
  let cookie = ''
  const req = async (method, url, form, headers = {}) => {
    const r = await fetch(BASE + url, { method, redirect: 'manual',
      headers: { ...(cookie ? { cookie } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
      body: form ? new URLSearchParams(form).toString() : undefined })
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0]
    return { status: r.status, location: r.headers.get('location'), setCookie: set, text: await r.text() }
  }
  const csrf = async (url = '/') => (await req('GET', url)).text.match(/name="csrf" value="([^"]+)"/)?.[1]
  return { dataDir, out: () => out, get: url => req('GET', url), post: (url, form, h) => req('POST', url, form, h), csrf,
    state: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')),
    stop: () => new Promise(r => { p.on('exit', r); p.kill('SIGTERM') }) }
}

const refused = () => new Promise(r => { const s = net.connect(PORT, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(false) }); s.on('error', () => r(true)) })

// --- Task 3: server, sign-in, CSRF ---------------------------------------------------------------
{ // off by default
  const s = await site({ WEB_UI: null })
  await sleep(800)
  assert.equal(await refused(), true, 'no listener without WEB_UI')
  await s.stop()
}
{ // open site
  const s = await site()
  assert.equal((await s.get('/')).status, 200, 'open site serves the dashboard')
  assert.equal((await s.post('/sync', {})).status, 403, 'POST without csrf token is refused')
  await s.stop()
}
{ // password
  const s = await site({ WEB_PASSWORD: 'pw-secret', TELEGRAM_BOT_TOKEN: 'tg-secret', TELEGRAM_CHAT_ID: '42', TELEGRAM_API_URL: 'http://127.0.0.1:9' })
  const r0 = await s.get('/')
  assert.equal(r0.status, 303); assert.equal(r0.location, '/login')
  const login = await s.get('/login')
  const token = login.text.match(/name="csrf" value="([^"]+)"/)[1]
  assert.equal((await s.post('/login', { csrf: token, password: 'nope' })).status, 401)
  const ok = await s.post('/login', { csrf: token, password: 'pw-secret' })
  assert.equal(ok.status, 303)
  assert.match(ok.setCookie, /HttpOnly/); assert.match(ok.setCookie, /SameSite=Lax/); assert.doesNotMatch(ok.setCookie, /Secure/)
  const pages = []
  for (const u of ['/', '/login', '/workouts', '/routines', '/questions', '/exercises', '/history', '/settings', '/setup']) pages.push((await s.get(u)).text)
  assert.equal((await s.get('/')).status, 200, 'signed in')
  for (const t of pages) for (const secret of ['test-key', 'tg-secret', 'pw-secret', s.state().token]) assert.ok(!t.includes(secret), 'no secret in a page')
  assert.ok(!s.out().includes('pw-secret') && !s.out().includes('tg-secret'), 'no secret in the log')
  // secure cookie behind an HTTPS proxy
  const s2 = await s.post('/login', { csrf: token, password: 'pw-secret' }, { 'x-forwarded-proto': 'https' })
  assert.match(s2.setCookie, /Secure/)
  await s.stop()
}

// openGym as "the phone app" (session cookie from run-e2e.sh in /tmp/cj).
const ogCookie = fs.readFileSync('/tmp/cj', 'utf8').split('\n').map(l => l.split('\t')).filter(p => p.length > 6).map(p => `${p[5]}=${p[6]}`).join('; ')
const ogApp = { cookie: ogCookie, origin: OG, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }
const ogGet = async () => (await fetch(`${OG}/api/data`, { headers: ogApp })).json()
const ogEdit = async fn => { const d = await ogGet(); fn(d.state); return (await fetch(`${OG}/api/data`, { method: 'PUT', headers: ogApp, body: JSON.stringify({ state: d.state, baseRev: d.rev, stamped: true }) })).json() }
const hevyDump = async () => (await fetch(`${HV}/control`, { method: 'POST', body: JSON.stringify({ dump: true }) })).json()
const waitFor = async (fn, ms = 8000) => { for (let t = 0; t < ms; t += 200) { if (await fn()) return true; await sleep(200) } return false }

// --- Task 4: pages, answering, Sync now ----------------------------------------------------------
{
  const evil = '<script>alert(1)</script> Web asked'
  await ogEdit(S => S.workouts.push({ id: 'ogWeb1', d: new Date().toISOString().slice(0, 10), start: Date.now() + 60000, end: Date.now() + 120000, name: evil, routineId: null,
    entries: [{ id: '0043', sets: [{ w: 60, r: 5, done: true }] }], prs: [], _ts: Date.now() }))
  const s = await site()
  if (!(await waitFor(() => Object.values(s.state().pending || {}).some(p => p.title?.includes('Web asked'))))) { console.log(s.out(), JSON.stringify(s.state().pending)); assert.fail('the start-up sync asks about the new workout') }
  const dash = await s.get('/')
  assert.match(dash.text, /Last sync/); assert.match(dash.text, /Sync now/)
  const w = await s.get('/workouts')
  assert.match(w.text, /Telegram openGym/); assert.match(w.text, /from openGym/)
  assert.match((await s.get('/routines')).text, /Band Legs/)
  assert.match((await s.get('/exercises')).text, /Band Single Leg Split Squat[\s\S]*created by this sync/i)
  assert.match((await s.get('/history')).text, /sync: from Hevy/)
  const qs = await s.get('/questions')
  assert.ok(!qs.text.includes('<script>alert(1)'), 'names are escaped'); assert.match(qs.text, /&lt;script&gt;alert\(1\)/)
  assert.match(dash.text, /Questions <span class="badge">1<\/span>/)
  // stale answer: an unknown key is a message, not a 500
  const token = await s.csrf('/questions')
  const bad = await s.post('/questions/9999', { csrf: token, choice: 's' })
  assert.equal(bad.status, 303); assert.equal((await s.get(bad.location)).status, 200)
  // answer from the site → sent once, then the question is gone
  const key = Object.values(s.state().pending).find(p => p.title.includes('Web asked')).k
  const okA = await s.post(`/questions/${key}`, { csrf: token, choice: 's' })
  assert.equal(okA.status, 303)
  assert.match(decodeURIComponent(okA.location), /Send to Hevy/)
  assert.equal((await hevyDump()).workouts.filter(x => x.title === evil).length, 1, 'answered from the site: sent once')
  const sn = await s.post('/sync', { csrf: token })
  assert.equal(sn.status, 303); assert.match(decodeURIComponent(sn.location), /Synced/)
  await s.stop()
}

// --- Task 5: setup and settings ------------------------------------------------------------------
{ // write settings locked on an open site; env wins
  const s = await site({ SYNC_ROUTINES: 'true' })
  const page = await s.get('/settings')
  assert.match(page.text, /<select name="DRY_RUN"[^>]*disabled/)
  assert.match(page.text, /SYNC_ROUTINES[\s\S]{0,400}set by environment/)
  const token = await s.csrf('/settings')
  assert.equal((await s.post('/settings', { csrf: token, DRY_RUN: 'false' })).status, 403)
  assert.equal((await s.post('/settings', { csrf: token, SYNC_ROUTINES: 'false', SYNC_DELETES: 'false' })).status, 303)
  const saved = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'settings.json'), 'utf8'))
  assert.equal(saved.DRY_RUN, undefined); assert.equal(saved.SYNC_ROUTINES, undefined); assert.equal(saved.SYNC_DELETES, 'false')
  await s.stop()
}
{ // after setup, an open site cannot re-pair or change the Hevy key
  const s = await site()
  const t = await s.csrf('/settings')
  assert.equal((await s.post('/setup/opengym', { csrf: t, OPENGYM_URL: 'http://evil.example', code: 'ABC' })).status, 403)
  assert.equal((await s.post('/setup/hevy', { csrf: t, HEVY_API_KEY: 'other' })).status, 403)
  assert.equal((await s.post('/settings', { csrf: t, HEVY_API_KEY: 'other' })).status, 403)
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'settings.json')) || !JSON.parse(fs.readFileSync(path.join(s.dataDir, 'settings.json'), 'utf8')).HEVY_API_KEY)
  await s.stop()
}
{ // write settings with a password
  const s = await site({ WEB_PASSWORD: 'pw2' })
  const t = (await s.get('/login')).text.match(/name="csrf" value="([^"]+)"/)[1]
  await s.post('/login', { csrf: t, password: 'pw2' })
  assert.doesNotMatch((await s.get('/settings')).text, /<select name="DRY_RUN"[^>]*disabled/)
  assert.equal((await s.post('/settings', { csrf: t, DRY_RUN: 'true' })).status, 303)
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'settings.json'), 'utf8')).DRY_RUN, 'true')
  await s.stop()
}

// --- Task 6: demo mode -------------------------------------------------------------------------
{ // demo makes no network calls and writes nothing
  let hits = 0
  const trap = net.createServer(c => { hits++; c.destroy() }).listen(4996)
  const dead = 'http://127.0.0.1:4996'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h2o-demo-'))
  const s = await site({ DEMO: 'true', HEVY_API_KEY: null, OPENGYM_URL: dead, HEVY_API_URL: dead, TELEGRAM_API_URL: dead,
    TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: '1' }, dir)
  for (const u of ['/', '/workouts', '/routines', '/questions', '/exercises', '/history', '/settings', '/setup']) {
    const r = await s.get(u)
    assert.equal(r.status, 200, `demo ${u}`)
    assert.match(r.text, /Demo: made-up data/)
  }
  assert.match((await s.get('/workouts')).text, /<td>/, 'demo has workouts')
  const q = (await s.get('/questions')).text
  const key = q.match(/action="\/questions\/(\w+)"/)[1]
  const t = await s.csrf('/questions')
  assert.equal((await s.post(`/questions/${key}`, { csrf: t, choice: 's' })).status, 303)
  assert.equal((await s.post('/sync', { csrf: t })).status, 303)
  assert.equal((await s.post('/setup/hevy', { csrf: t, HEVY_API_KEY: 'k' })).status, 303)
  assert.equal((await s.post('/settings', { csrf: t, SYNC_DELETES: 'false' })).status, 303)
  await sleep(500)
  assert.equal(hits, 0, 'demo never connects to Hevy, openGym or Telegram')
  assert.deepEqual(fs.readdirSync(dir), [], 'demo writes nothing')
  await s.stop(); trap.close()
}

// Last: a second pairing on the same openGym profile starts from empty state.
{ // setup then sync without restart
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'h2o-setup-'))
  const s = await site({ HEVY_API_KEY: null, OPENGYM_URL: null }, fresh)
  const r = await s.get('/')
  assert.equal(r.status, 303); assert.equal(r.location, '/setup')
  const token = await s.csrf('/setup')
  const k = await s.post('/setup/hevy', { csrf: token, HEVY_API_KEY: 'test-key' })
  assert.match(decodeURIComponent(k.location), /works and is saved/)
  const pw = process.env.E2E_PW
  const H = { ...ogApp }; delete H.cookie
  const code = (await (await fetch(`${OG}/api/pair/create`, { method: 'POST', headers: ogApp, body: JSON.stringify({ current: pw }) })).json()).code
  const p = await s.post('/setup/opengym', { csrf: token, OPENGYM_URL: OG, code })
  assert.match(decodeURIComponent(p.location), /Paired with openGym/)
  assert.ok(await waitFor(() => !!s.state().lastRun), 'syncs after setup without a restart')
  assert.equal((await s.get('/')).status, 200)
  await s.stop()
}
console.log('\nWEB TESTS PASSED')
