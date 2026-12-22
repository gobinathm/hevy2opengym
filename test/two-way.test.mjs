// End-to-end: a real openGym API server (started by the caller on :3999, with an account whose
// session cookie is in /tmp/cj) and the mock Hevy API (:4999). Runs the sync like the container.
//
//   1. openGym's api/ at the tag in the Dockerfile:  PORT=3999 DATA_DIR=<empty dir> PASSWORD_LOGIN=1 node server.js
//   2. node test/mock-hevy.mjs 4999                  (restart it before every run: it keeps its data in memory)
//   3. a fresh profile: POST /api/register/password (cookie jar → /tmp/cj), PUT /api/data with
//      {"state":{"workouts":[],"routines":[],"customEx":[],"unit":"kg"},"baseRev":0}, POST /api/pair/create
//      {"current":"<password>"}, POST /api/pair/redeem {code} → {"token":…} into /tmp/h2odata/state.json
//   4. dist/hevy-lib.mjs bundled as in the Dockerfile's stage 1
//   5. HEVY_API_URL=http://localhost:4999 node test/two-way.test.mjs
import fs from 'node:fs'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runSync, answerQuestion } from '../src/sync.mjs'

const OG = 'http://localhost:3999', HV = 'http://localhost:4999'
const cookie = fs.readFileSync('/tmp/cj', 'utf8').split('\n').map(l => l.split('\t')).filter(p => p.length > 6).map(p => `${p[5]}=${p[6]}`).join('; ')
const app = { cookie, origin: OG, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }
const ogGet = async () => (await fetch(`${OG}/api/data`, { headers: app })).json()
const ogPut = async (state, baseRev) => (await fetch(`${OG}/api/data`, { method: 'PUT', headers: app, body: JSON.stringify({ state, baseRev, stamped: true }) })).json()
const ogEdit = async fn => { const d = await ogGet(); fn(d.state); return ogPut(d.state, d.rev) }   // "the phone app"
const hv = async b => (await fetch(`${HV}/control`, { method: 'POST', body: JSON.stringify(b) })).json()

const f = '/tmp/h2odata/state.json'
const store = { read: () => { try { return JSON.parse(fs.readFileSync(f)) } catch { return {} } }, write: s => fs.writeFileSync(f, JSON.stringify(s)) }
// Steps 1–13 answer every question themselves (HEVY_WRITES=auto); step 14 on asks.
const env = { OPENGYM_URL: OG, HEVY_API_KEY: 'test-key', HEVY_WRITES: 'auto' }
const sync = async label => { const r = await runSync(store, env, () => {}); console.log(`\n# ${label}\n`, JSON.stringify({ a: r.added, u: r.updated, d: r.deleted, p: r.pushed, pu: r.pushedUpdates, r: r.routines, n: r.notes })); return r }
const hevyWrites = async () => (await hv({ dump: true })).log

const t0 = Date.now()
// openGym before the first sync: an old workout (must NOT be pushed) and a routine made in openGym.
await ogEdit(S => {
  S.workouts.push({ id: 'old1', d: '2026-11-01', start: Date.parse('2026-11-01T22:00:00Z'), end: Date.parse('2026-11-01T23:00:00Z'), name: 'Old openGym session', routineId: null,
    entries: [{ id: '0043', sets: [{ w: 80, r: 5, done: true }], topW: 80 }], prs: [] })
  S.routines.push({ id: 'ogR1', name: 'Band Legs (openGym)', emoji: 'figureStrength',
    ex: [{ id: '0043', sets: 3, reps: 5, weight: 100, mode: 'reps', warmupSets: 1, restSec: 180 },
      { id: '1001', sets: 2, reps: 12, repsMin: 8, prog: 'double', weight: 0, mode: 'reps' }], _ts: Date.now() })
})

let r = await sync('1. first two-way sync')
assert.deepEqual(r.added.sort(), ['2026-12-12 Push Day', '2026-12-12 Warm-up'])
assert.equal(r.pushed.length, 0, 'old openGym history is not pushed')
assert.equal(r.routines.pushed, 1, 'openGym routine created in Hevy')
let H = await hv({ dump: true })
const pushedR = H.routines.find(x => x.title === 'Band Legs (openGym)')
assert.ok(pushedR, 'routine exists in Hevy')
assert.deepEqual(pushedR.exercises[1].sets[0].rep_range, { start: 8, end: 12 })
assert.ok(H.tpl.some(t => t.is_custom && /Band Single Leg Split Squat/i.test(t.title)), 'custom Hevy exercise made for an exercise Hevy lacks')
let D = await ogGet()
assert.equal(D.state.routines.find(x => x.id === 'ogR1').hevyId, pushedR.id, 'openGym routine linked to its Hevy copy')

r = await sync('2. nothing changed (no echo)')
assert.equal(r.changed, false)

// 3. A workout logged in openGym today → goes to Hevy
const before = (await hevyWrites()).length
await ogEdit(S => S.workouts.push({ id: 'ogW1', d: '2026-12-14', start: t0 + 1000, end: t0 + 3600000, name: 'openGym Pull', routineId: null, note: 'logged on openGym',
  entries: [
    { id: '0025', sets: [{ w: 40, r: 10, done: true, phase: 'warmup' }, { w: 80, r: 5, done: true, rpe: 8.3 }, { w: 85, r: 3, done: true, failure: true }, { w: 90, r: 0, done: false }], topW: 85 },
    { id: '1161', sets: [{ min: 10, speed: 12, done: true }] },
  ], prs: [], _ts: Date.now() }))
r = await sync('3. workout logged in openGym')
assert.deepEqual(r.pushed, ['2026-12-14 openGym Pull'])
H = await hv({ dump: true })
const hw = H.workouts.find(w => w.title === 'openGym Pull')
assert.equal(hw.exercises[0].sets.length, 3, 'undone set left out')
assert.deepEqual(hw.exercises[0].sets.map(s => s.type), ['warmup', 'normal', 'failure'])
assert.equal(hw.exercises[0].sets[1].rpe, 8.5)
const row = H.tpl.find(t => t.id === hw.exercises[1].exercise_template_id)
assert.equal(row.type, 'distance_duration')
assert.deepEqual([hw.exercises[1].sets[0].distance_meters, hw.exercises[1].sets[0].duration_seconds], [2000, 600])

r = await sync('4. echo check after push')
assert.equal(r.changed, false, 'our own Hevy write does not come back')
assert.equal((await hevyWrites()).length - before, 2, 'one exercise POST + one workout POST, nothing more')

// 5. Edited in openGym → updated in Hevy
await ogEdit(S => { const w = S.workouts.find(x => x.id === 'ogW1'); w.entries[0].sets[1].r = 6; w._ts = Date.now() })
r = await sync('5. edit in openGym')
assert.deepEqual(r.pushedUpdates, ['2026-12-14 openGym Pull'])
assert.equal((await hv({ dump: true })).workouts.find(w => w.id === hw.id).exercises[0].sets[1].reps, 6)

// 6. Edited in Hevy → updated in openGym (Hevy logs the same workout id)
await hv({ edit: hw.id, set: { title: 'openGym Pull (edited in Hevy)' } })
r = await sync('6. edit in Hevy of a workout that started in openGym')
assert.equal(r.updated.length, 1)
D = await ogGet()
assert.equal(D.state.workouts.find(x => x.id === 'ogW1').name, 'openGym Pull (edited in Hevy)', 'same openGym workout, not a copy')
r = await sync('6b. quiet again')
assert.equal(r.changed, false)

// 7. Both changed: newest wins (Hevy first, openGym a moment later → openGym wins)
await hv({ edit: 'hw-2', set: { title: 'Push Day (Hevy edit)' } })
await new Promise(res => setTimeout(res, 20))
await ogEdit(S => { const w = S.workouts.find(x => x.name === 'Push Day'); w.name = 'Push Day (openGym edit)'; w._ts = Date.now() + 1000 })
r = await sync('7. conflict, openGym newer')
assert.equal((await hv({ dump: true })).workouts.find(w => w.id === 'hw-2').title, 'Push Day (openGym edit)')
assert.ok((await ogGet()).state.workouts.some(w => w.name === 'Push Day (openGym edit)'))
r = await sync('7b. quiet again')
assert.equal(r.changed, false)

// 8. Routines: edit in openGym → Hevy; then edit in Hevy → openGym
await ogEdit(S => { const x = S.routines.find(r => r.hevyId === 'hr-A'); x.ex[0].weight = 72.5; x._ts = Date.now() })
r = await sync('8a. routine edited in openGym')
assert.equal(r.routines.pushed, 1)
assert.equal((await hv({ dump: true })).routines.find(x => x.id === 'hr-A').exercises[0].sets[1].weight_kg, 72.5)
await hv({ editRoutine: 'hr-A', set: { title: 'Push Day v2' } })
r = await sync('8b. routine edited in Hevy')
assert.equal(r.routines.updated, 1)
assert.ok((await ogGet()).state.routines.some(x => x.name === 'Push Day v2'))
r = await sync('8c. quiet again')
assert.equal(r.changed, false)

// 9. Deleted in openGym → note once (Hevy can't delete)
await ogEdit(S => { S.workouts = S.workouts.filter(w => w.id !== 'ogW1') })
r = await sync('9. deleted in openGym')
assert.equal(r.notes.length, 1)
r = await sync('9b. not repeated, not brought back')
assert.equal(r.notes.length, 0)
assert.ok(!(await ogGet()).state.workouts.some(w => w.id === 'ogW1'))

// 10. Deleted in Hevy → removed from openGym
await hv({ del: 'hw-1' })
r = await sync('10. deleted in Hevy')
assert.deepEqual(r.deleted, ['2026-12-12 Warm-up'])

// 11. openGym conflict mid-sync while pushing: Hevy gets the workout once
await ogEdit(S => S.workouts.push({ id: 'ogW2', d: '2026-12-14', start: t0 + 7200000, end: t0 + 9000000, name: 'Evening openGym', routineId: null,
  entries: [{ id: '0043', sets: [{ w: 100, r: 5, done: true }] }], prs: [], _ts: Date.now() }))
const realFetch = globalThis.fetch
let hit = false
globalThis.fetch = async (url, o = {}) => {
  if (!hit && o.method === 'PUT' && String(url).startsWith(OG)) { hit = true; await ogEdit(S => { S.unitSet = true }) }   // phone syncs first
  return realFetch(url, o)
}
await hv({ add: { id: 'hw-9', title: 'Hevy Legs', routine_id: null, description: '', start_time: '2026-12-13T23:00:00Z', end_time: '2026-12-13T23:50:00Z',
  exercises: [{ title: 'Squat (Barbell)', exercise_template_id: 'D04AC939', sets: [{ type: 'normal', weight_kg: 110, reps: 3 }] }] } })
r = await sync('11. 409 during a run that also pushes')
globalThis.fetch = realFetch
assert.deepEqual(r.pushed, ['2026-12-14 Evening openGym'])
assert.equal((await hv({ dump: true })).workouts.filter(w => w.title === 'Evening openGym').length, 1, 'pushed once despite the retry')
assert.ok((await ogGet()).state.workouts.some(w => w.name === 'Hevy Legs'))
r = await sync('11b. quiet again')
assert.equal(r.changed, false)
assert.equal((await ogGet()).state.workouts.filter(w => w.name === 'Evening openGym').length, 1, 'no copy came back from Hevy')


// 12. DRY_RUN: Hevy writes are logged, not sent, and not recorded; the next live run sends them.
await ogEdit(S => S.workouts.push({ id: 'ogW3', d: '2026-12-14', start: t0 + 10800000, end: t0 + 12600000, name: 'Dry openGym', routineId: null,
  entries: [{ id: '0043', sets: [{ w: 60, r: 8, done: true }] }], prs: [], _ts: Date.now() }))
await ogEdit(S => { const x = S.routines.find(r => r.hevyId === 'hr-A'); x.ex[0].weight = 75; x._ts = Date.now() })
const beforeDry = (await hevyWrites()).length
const dryLines = []
r = await runSync(store, { ...env, DRY_RUN: 'true' }, l => dryLines.push(l))
console.log('\n# 12. DRY_RUN\n', JSON.stringify(r.dryRun))
assert.equal((await hevyWrites()).length, beforeDry, 'DRY_RUN sends nothing to Hevy')
assert.deepEqual(r.dryRun.sort(), ['POST /v1/workouts', 'PUT /v1/routines/hr-A'])
assert.ok(dryLines.some(l => l.startsWith('DRY_RUN would POST /v1/workouts {"workout":{"title":"Dry openGym"')), 'full body logged')
assert.equal(r.pushed.length + r.pushedUpdates.length + r.routines.pushed, 0)
r = await runSync(store, { ...env, DRY_RUN: 'true' }, () => {})
assert.equal(r.dryRun.length, 2, 'still pending on the next dry run')
r = await sync('12b. live again: the held-back writes go out once')
assert.deepEqual(r.pushed, ['2026-12-14 Dry openGym'])
assert.equal(r.routines.pushed, 1)
assert.equal((await hv({ dump: true })).workouts.filter(w => w.title === 'Dry openGym').length, 1)
r = await sync('12c. quiet again')
assert.equal(r.changed, false)

// 13. A Hevy routine with a date in its title goes on that day in openGym's plan
const fmt = days => { const d = new Date(Date.now() + days * 86400000); return { iso: d.toLocaleDateString('en-CA'), label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) } }
const d3 = fmt(3), d5 = fmt(5)
const benchSets = [{ type: 'normal', weight_kg: 60, reps: 8 }]
await hv({ addRoutine: { id: 'hr-D', title: `Chest ${d3.label}`, exercises: [{ title: 'Bench Press (Barbell)', rest_seconds: 90, notes: '', exercise_template_id: '79D0BB3A', superset_id: null, sets: benchSets }] } })
r = await sync('13. dated routine from Hevy')
assert.deepEqual(r.routines.planned, [`${d3.iso} Chest ${d3.label}`])
let og = (await ogGet()).state
const chest = og.routines.find(x => x.hevyId === 'hr-D')
assert.equal(og.dayPlan[d3.iso], chest.id, 'planned on its day')
r = await sync('13b. quiet again')
assert.equal(r.changed, false)
await ogEdit(S => { delete S.dayPlan[d3.iso] })            // you clear the day in openGym
r = await sync('13c. a day you cleared is not planned again')
assert.equal((await ogGet()).state.dayPlan[d3.iso], undefined)
await hv({ editRoutine: 'hr-D', set: { title: `Chest ${d5.label}` } })
r = await sync('13d. new date in Hevy')
og = (await ogGet()).state
assert.equal(og.dayPlan[d5.iso], chest.id)
await hv({ addRoutine: { id: 'hr-E', title: `Back ${d5.label}`, exercises: [{ title: 'Bench Press (Barbell)', rest_seconds: 90, notes: '', exercise_template_id: '79D0BB3A', superset_id: null, sets: benchSets }] } })
r = await sync('13e. same day already taken')
assert.equal((await ogGet()).state.dayPlan[d5.iso], chest.id, 'the first one keeps the day')
assert.equal(r.notes.length, 1)
r = await sync('13f. the note is not repeated')
assert.equal(r.notes.length, 0)
await hv({ delRoutine: 'hr-D' })
r = await sync('13g. dated routine deleted in Hevy')
assert.equal((await ogGet()).state.dayPlan[d5.iso], undefined, 'its plan day goes with it')

// 14. HEVY_WRITES=ask (the default): every write to Hevy waits for an answer.
const askEnv = { ...env, HEVY_WRITES: 'ask' }
const runAsk = async label => {
  const r = await runSync(store, askEnv, () => {})
  console.log(`\n# ${label}\n`, JSON.stringify({ p: r.pushed, pu: r.pushedUpdates, r: r.routines, w: r.waiting, n: r.notes }))
  return r
}
const pend = () => store.read().pending || {}
const answer = (pid, c) => { const st = store.read(); answerQuestion(st, st.pending[pid].k, c); store.write(st) }
const hevyRoutine = async id => (await hv({ dump: true })).routines.find(x => x.id === id)
const ogRoutine = async hid => (await ogGet()).state.routines.find(x => x.hevyId === hid)

await ogEdit(S => {
  S.workouts.push({ id: 'ogW4', d: '2026-12-14', start: t0 + 14400000, end: t0 + 16200000, name: 'Asked openGym', routineId: null,
    entries: [{ id: '0043', sets: [{ w: 70, r: 5, done: true }] }], prs: [], _ts: Date.now() })
  S.routines.push({ id: 'ogR2', name: 'Asked routine', emoji: 'figureStrength', ex: [{ id: '0043', sets: 3, reps: 5, weight: 90, mode: 'reps', tempo: '3-1-1-0' }], _ts: Date.now() })
})
let w0 = (await hevyWrites()).length
r = await runAsk('14a. new openGym workout and routine: asked, nothing sent')
assert.equal((await hevyWrites()).length, w0, 'nothing written before an answer')
assert.equal(r.waiting, 2)
const kW = pend()['nw:ogW4'].k
assert.ok(pend()['nw:ogW4'].lines.some(l => l.includes('70×5')), 'the question shows the sets')
assert.ok(pend()['nr:ogR2'].lines.some(l => l.includes('tempo')), 'says what Hevy has no place for')
r = await runAsk('14b. asked again: same question, still nothing sent')
assert.equal(pend()['nw:ogW4'].k, kW)
assert.equal((await hevyWrites()).length, w0)
assert.throws(() => answerQuestion(store.read(), kW, 'x'), /answer .* with one of/)
answer('nw:ogW4', 's'); answer('nr:ogR2', 'n')
r = await runAsk('14c. answered: send the workout, not the routine')
assert.deepEqual(r.pushed, ['2026-12-14 Asked openGym'])
assert.equal(r.routines.pushed, 0)
assert.equal(Object.keys(pend()).length, 0)
assert.equal(Object.values(store.read().mapping).find(m => m.og === 'ogW4').from, 'og', 'link remembers it came from openGym')
r = await runAsk('14d. quiet: a "Don\'t send" is not asked again')
assert.equal(r.waiting, 0)
assert.equal(r.changed, false)

// A Hevy routine edited in openGym → asked; "Keep in openGym only" writes nothing and settles it.
await ogEdit(S => { const x = S.routines.find(q => q.hevyId === 'hr-A'); x.ex[0].reps = 12; x._ts = Date.now() })
w0 = (await hevyWrites()).length
r = await runAsk('14e. Hevy routine edited in openGym')
assert.equal(pend()['ur:hr-A'].from, 'hevy')
assert.ok(pend()['ur:hr-A'].lines.some(l => l.includes('→')), 'the question shows what changed')
answer('ur:hr-A', 'k')
r = await runAsk('14f. kept in openGym only')
assert.equal((await hevyWrites()).length, w0)
assert.equal((await ogRoutine('hr-A')).ex[0].reps, 12)
r = await runAsk('14g. quiet')
assert.equal(r.waiting, 0)
assert.equal(r.changed, false)

// openGym-only settings (rest, tempo) are not edits for Hevy.
await ogEdit(S => { const x = S.routines.find(q => q.hevyId === 'hr-A'); x.ex[0].restSec = 200; x.ex[0].tempo = '2-0-2-0'; x._ts = Date.now() })
r = await runAsk('14h. openGym-only settings changed')
assert.equal(r.waiting, 0)

// Edited on both sides: nothing moves until answered. "Use Hevy's" keeps openGym's own settings.
await hv({ editRoutine: 'hr-A', set: { title: 'Push Day v3' } })
await ogEdit(S => { const x = S.routines.find(q => q.hevyId === 'hr-A'); x.ex[0].weight = 80; x._ts = Date.now() })
r = await runAsk('14i. routine edited on both sides')
assert.ok(pend()['cr:hr-A'])
assert.ok(pend()['cr:hr-A'].lines.some(l => l.startsWith('openGym:')) && pend()['cr:hr-A'].lines.some(l => l.startsWith('Hevy:')))
assert.equal((await ogRoutine('hr-A')).name, 'Push Day v2', 'openGym untouched while asked')
assert.notEqual((await hevyRoutine('hr-A')).exercises[0].sets[1].weight_kg, 80, 'Hevy untouched while asked')
answer('cr:hr-A', 'h')
r = await runAsk('14j. answered: use Hevy\'s')
let x = await ogRoutine('hr-A')
assert.equal(x.name, 'Push Day v3')
assert.equal(x.ex[0].weight, 75, "Hevy's weight")
// openGym ≥ 1.4.5 also imports a routine's rest from Hevy: Hevy's rest wins when it has one.
assert.equal(x.ex[0].restSec, (await hevyRoutine('hr-A')).exercises[0].rest_seconds || 200, 'rest: Hevy\'s if set, else openGym\'s kept')
assert.equal(x.ex[0].tempo, '2-0-2-0', 'openGym tempo kept')
r = await runAsk('14k. quiet')
assert.equal(r.waiting, 0)
assert.equal(r.changed, false)

// A workout edited on both sides is held across runs (the Hevy feed shows it once), then "Use openGym's".
await hv({ edit: 'hw-2', set: { title: 'Push Day (Hevy again)' } })
await ogEdit(S => { const w = S.workouts.find(q => q.name === 'Push Day (openGym edit)'); w.name = 'Push Day (mine)'; w._ts = Date.now() })
r = await runAsk('14l. workout edited on both sides')
const kC = pend()['cw:hw-2'].k
{ const s = store.read(); s.lastSince = new Date(Date.now() + 1000).toISOString(); store.write(s) }   // the feed moves past it
r = await runAsk('14m. still held')
assert.equal(pend()['cw:hw-2'].k, kC, 'same question')
assert.ok((await ogGet()).state.workouts.some(w => w.name === 'Push Day (mine)'))
assert.equal((await hv({ dump: true })).workouts.find(w => w.id === 'hw-2').title, 'Push Day (Hevy again)')
answer('cw:hw-2', 'o')
r = await runAsk('14n. answered: use openGym\'s')
assert.deepEqual(r.pushedUpdates, ['2026-12-12 Push Day (mine)'])
assert.equal((await hv({ dump: true })).workouts.find(w => w.id === 'hw-2').title, 'Push Day (mine)')
assert.deepEqual(store.read().heldHevy, {})
r = await runAsk('14o. quiet')
assert.equal(r.waiting, 0)
assert.equal(r.changed, false)

// 15. A Hevy routine with different weights and reps per set comes in set by set (an openGym pyramid).
await hv({ addRoutine: { id: 'hr-P', title: 'Pyramid Bench', exercises: [{ title: 'Bench Press (Barbell)', rest_seconds: 90, notes: '', exercise_template_id: '79D0BB3A', superset_id: null,
  sets: [{ type: 'warmup', weight_kg: 20, reps: 10 }, { type: 'normal', weight_kg: 31.75, reps: 10 }, { type: 'normal', weight_kg: 36.29, reps: 8 }, { type: 'normal', weight_kg: 36.29, reps: null, rep_range: { start: 6, end: 8 } }] }] } })
r = await runAsk('15. routine with a weight per set')
x = await ogRoutine('hr-P')
assert.deepEqual(x.ex[0].pyramid, [10, 8, 8])
assert.deepEqual(x.ex[0].pyramidWeight, [31.75, 36.29, 36.29])
assert.equal(x.ex[0].sets, 3)
assert.equal(x.ex[0].warmupSets, 1)
assert.equal(r.waiting, 0)

// 15b. The same exercise twice (a warm-up entry, then a ladder): openGym copies the ladder, without
// its weights, onto the warm-up entry. That is openGym's rewrite, not an edit: no question, and the
// warm-up is put back as Hevy has it, once.
await hv({ addRoutine: { id: 'hr-D', title: 'Ladder Arms', exercises: [
  { title: 'Bench Press (Barbell)', rest_seconds: 30, notes: 'warm-up', exercise_template_id: '79D0BB3A', superset_id: null, sets: [{ type: 'normal', weight_kg: 17.24, reps: 12 }] },
  { title: 'Bench Press (Barbell)', rest_seconds: 90, notes: 'ladder', exercise_template_id: '79D0BB3A', superset_id: null,
    sets: [{ type: 'normal', weight_kg: 20, reps: 20 }, { type: 'normal', weight_kg: 25, reps: 10 }, { type: 'normal', weight_kg: 20, reps: 20 }] }] } })
r = await runAsk('15b. routine with a repeated exercise')
await ogEdit(S => { const ro = S.routines.find(x => x.hevyId === 'hr-D'); ro.ex[0].pyramid = [...ro.ex[1].pyramid]; ro._ts = Date.now() })
r = await runAsk('15c. openGym copied the ladder onto the warm-up')
assert.equal(Object.keys(pend()).filter(k => k.endsWith('hr-D')).length, 0, 'openGym\'s copied ladder is not asked about')
assert.ok(!(await ogRoutine('hr-D')).ex[0].pyramid?.length, 'the warm-up is put back as Hevy has it')
assert.deepEqual((await ogRoutine('hr-D')).ex[1].pyramid, [20, 10, 20])
assert.equal((await hevyRoutine('hr-D')).exercises.length, 2)
await ogEdit(S => { const ro = S.routines.find(x => x.hevyId === 'hr-D'); ro.ex[0].pyramid = [...ro.ex[1].pyramid]; ro._ts = Date.now() })
r = await runAsk('15d. openGym copies it again')
assert.equal(Object.keys(pend()).filter(k => k.endsWith('hr-D')).length, 0, 'still not asked')
assert.equal(r.routines.updated, 0, 'and not rewritten again (once per Hevy version)')
await ogEdit(S => { const ro = S.routines.find(x => x.hevyId === 'hr-D'); ro.ex[1].pyramid = [20, 12, 20]; ro._ts = Date.now() })
r = await runAsk('15e. a real edit of the ladder in openGym')
assert.ok(pend()['ur:hr-D'], 'a real openGym edit is still asked about')
answer('ur:hr-D', 'k'); r = await runAsk('15f. keep in openGym only')

// 15g. Hevy turns a ladder into plain sets (and drops the weights of another). openGym's server puts
// back a pyramid field a write leaves out, so the sync has to clear it: otherwise the old ladder
// returns and looks like an openGym edit.
{
  const bench = sets => ({ title: 'Bench Press (Barbell)', rest_seconds: 90, notes: '', exercise_template_id: '79D0BB3A', superset_id: null, sets })
  const set = (weight_kg, reps) => ({ type: 'normal', weight_kg, reps })
  await hv({ addRoutine: { id: 'hr-F', title: 'Ladder to flat', exercises: [bench([set(40, 10), set(45, 10), set(45, 10)])] } })
  await hv({ addRoutine: { id: 'hr-G', title: 'Ladder loses weights', exercises: [bench([set(40, 12), set(45, 10), set(45, 8)])] } })
  r = await runAsk('15g. two ladders')
  assert.deepEqual((await ogRoutine('hr-F')).ex[0].pyramidWeight, [40, 45, 45])
  await ogEdit(S => { const ro = S.routines.find(q => q.hevyId === 'hr-F'); ro.ex[0].pyramidRest = [60, 60, 90]; ro._ts = Date.now() })
  await hv({ editRoutine: 'hr-F', set: { exercises: [bench([set(45, 10), set(45, 10), set(45, 10)])] } })
  await hv({ editRoutine: 'hr-G', set: { exercises: [bench([set(null, 12), set(null, 10), set(null, 8)])] } })
  const n = (await hevyWrites()).length
  r = await runAsk('15h. Hevy made one flat and dropped the weights of the other')
  let q = (await ogRoutine('hr-F')).ex[0]
  assert.deepEqual([q.sets, q.reps, q.weight], [3, 10, 45])
  assert.ok(!q.pyramid?.length && !q.pyramidWeight?.length && !q.pyramidRest?.length, 'the old ladder is gone in openGym')
  q = (await ogRoutine('hr-G')).ex[0]
  assert.deepEqual(q.pyramid, [12, 10, 8])
  assert.ok(!q.pyramidWeight?.length, 'the old weights are gone in openGym')
  r = await runAsk('15i. quiet')
  assert.ok(!pend()['ur:hr-F'] && !pend()['ur:hr-G'], "Hevy's own change is not asked about as an openGym edit")
  assert.equal(r.changed, false)
  assert.equal((await hevyWrites()).length, n, 'nothing written to Hevy')
}

// 16. Upgrading a version-1 state: links start fresh (no questions, nothing sent), and an untouched
// old flattened import is replaced by Hevy's set-by-set version.
{
  const s = store.read()
  delete s.v
  for (const m of Object.values(s.mapping)) m.oh = 'old-style'
  for (const m of Object.values(s.rmap)) m.oh = 'old-style'
  store.write(s)
}
await ogEdit(S => { const q = S.routines.find(z => z.hevyId === 'hr-P'); q.ex[0] = { id: q.ex[0].id, sets: 3, reps: 10, weight: 31.75, mode: 'reps', warmupSets: 1 } })
w0 = (await hevyWrites()).length
r = await runAsk('16. upgrade from version 1')
assert.equal(r.waiting, 0, 'no questions from the upgrade')
assert.ok(r.notes.some(n => n.startsWith('upgraded:')))
assert.equal((await hevyWrites()).length, w0)
assert.deepEqual((await ogRoutine('hr-P')).ex[0].pyramidWeight, [31.75, 36.29, 36.29], 'old flattened import upgraded')
assert.equal(store.read().v, 2)
r = await runAsk('16b. quiet')
assert.equal(r.changed, false)

// 17. Telegram: the container (src/main.mjs) asks with buttons and acts on a tap.
const tgCalls = [], tgQueue = []
let tgMsg = 100
const tgServer = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c
  const method = req.url.split('/').pop(), body = raw ? JSON.parse(raw) : {}
  tgCalls.push({ method, body })
  const result = method === 'sendMessage' ? { message_id: ++tgMsg }
    : method === 'getUpdates' ? tgQueue.splice(0).filter(u => u.update_id >= (body.offset || 0)) : true
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result }))
}).listen(4998)
const container = () => promisify(execFile)(process.execPath, ['src/main.mjs', 'sync'], { env: { ...process.env,
  DATA_DIR: '/tmp/h2odata', OPENGYM_URL: OG, HEVY_API_URL: HV, HEVY_API_KEY: 'test-key',
  TELEGRAM_BOT_TOKEN: 'bot-token', TELEGRAM_CHAT_ID: '42', TELEGRAM_API_URL: 'http://localhost:4998' } })
await ogEdit(S => S.workouts.push({ id: 'ogW5', d: '2026-12-14', start: t0 + 18000000, end: t0 + 19800000, name: 'Telegram openGym', routineId: null,
  entries: [{ id: '0043', sets: [{ w: 50, r: 5, done: true }] }], prs: [], _ts: Date.now() }))
await container()
const q = tgCalls.find(c => c.method === 'sendMessage' && c.body.reply_markup)
assert.ok(q, 'question sent with buttons')
assert.match(q.body.text, /Telegram openGym/)
const send = q.body.reply_markup.inline_keyboard[0].find(b => b.text === 'Send to Hevy')
assert.match(send.callback_data, /^h2o:\d+:s$/)
const before17 = (await hv({ dump: true })).workouts.filter(w => w.title === 'Telegram openGym').length
tgQueue.push({ update_id: 7, callback_query: { id: 'cb-other', data: send.callback_data, message: { message_id: tgMsg, chat: { id: 666 } } } })   // someone else's chat: ignored
await container()
assert.equal((await hv({ dump: true })).workouts.filter(w => w.title === 'Telegram openGym').length, before17, 'a tap from another chat does nothing')
tgQueue.push({ update_id: 8, callback_query: { id: 'cb-me', data: send.callback_data, message: { message_id: tgMsg, chat: { id: 42 } } } })
await container()
assert.equal((await hv({ dump: true })).workouts.filter(w => w.title === 'Telegram openGym').length, 1, 'sent once after the tap')
assert.ok(tgCalls.some(c => c.method === 'editMessageText' && c.body.text.endsWith('→ Send to Hevy')), 'the question shows the answer')
assert.equal(store.read().tgOffset, 9)
tgServer.close()

// 18. Names, created exercises and history are kept in state for the web site.
{
  const st = store.read()
  const ogNow = (await ogGet()).state
  const [hid, link] = Object.entries(st.mapping).find(([, m]) => m.og === 'ogW5')
  assert.equal(st.names?.w?.[hid]?.t, 'Telegram openGym', 'workout name kept by Hevy id')
  assert.equal(st.names.w[hid].d, '2026-12-14')
  for (const rid of Object.keys(st.rmap)) assert.ok(st.names.r?.[rid], `routine ${rid} has a name`)
  assert.equal(st.names.r[Object.keys(st.rmap)[0]], ogNow.routines.find(r => r.hevyId === Object.keys(st.rmap)[0])?.name)
  assert.ok(Object.values(st.createdEx || {}).some(t => /Band Single Leg Split Squat/i.test(t)), 'created exercise recorded')
  assert.ok(st.history?.length >= 2, 'sync history kept')
  assert.equal(st.history[0].ok, true)
  assert.match(st.history[0].text, /^sync: /)
  assert.ok(link)
}

console.log('\nALL TWO-WAY + DRY_RUN + PLAN + QUESTION TESTS PASSED')
