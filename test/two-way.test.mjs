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
import { runSync } from '../src/sync.mjs'

const OG = 'http://localhost:3999', HV = 'http://localhost:4999'
const cookie = fs.readFileSync('/tmp/cj', 'utf8').split('\n').map(l => l.split('\t')).filter(p => p.length > 6).map(p => `${p[5]}=${p[6]}`).join('; ')
const app = { cookie, origin: OG, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }
const ogGet = async () => (await fetch(`${OG}/api/data`, { headers: app })).json()
const ogPut = async (state, baseRev) => (await fetch(`${OG}/api/data`, { method: 'PUT', headers: app, body: JSON.stringify({ state, baseRev, stamped: true }) })).json()
const ogEdit = async fn => { const d = await ogGet(); fn(d.state); return ogPut(d.state, d.rev) }   // "the phone app"
const hv = async b => (await fetch(`${HV}/control`, { method: 'POST', body: JSON.stringify(b) })).json()

const f = '/tmp/h2odata/state.json'
const store = { read: () => { try { return JSON.parse(fs.readFileSync(f)) } catch { return {} } }, write: s => fs.writeFileSync(f, JSON.stringify(s)) }
const env = { OPENGYM_URL: OG, HEVY_API_KEY: 'test-key' }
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

console.log('\nALL TWO-WAY + DRY_RUN + PLAN TESTS PASSED')
