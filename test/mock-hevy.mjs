// Fake Hevy API for tests: reads, change feed, and POST/PUT for workouts, routines and custom
// exercises, with the checks Hevy makes that matter here. /control lets a test act "in Hevy".
import http from 'node:http'
import crypto from 'node:crypto'

let tick = 0
const now = () => new Date(Date.now() + (tick++)).toISOString()
const tpl = [
  { id: '79D0BB3A', title: 'Bench Press (Barbell)', type: 'weight_reps', primary_muscle_group: 'chest', is_custom: false },
  { id: 'D04AC939', title: 'Squat (Barbell)', type: 'weight_reps', primary_muscle_group: 'quadriceps', is_custom: false },
  { id: 'C0FFEE01', title: 'Custom Sled Push', type: 'weight_reps', primary_muscle_group: 'quadriceps', is_custom: true },
]
const set = (w, r, type = 'normal') => ({ type, weight_kg: w, reps: r, distance_meters: null, duration_seconds: null, rpe: null })
let workouts = [
  { id: 'hw-1', title: 'Warm-up', routine_id: null, description: '', start_time: '2026-12-12T13:00:00Z', end_time: '2026-12-12T13:10:00Z', updated_at: '2026-12-12T13:11:00Z',
    exercises: [{ title: 'Squat (Barbell)', notes: '', exercise_template_id: 'D04AC939', superset_id: null, sets: [set(20, 10, 'warmup'), set(40, 8, 'warmup')] }] },
  { id: 'hw-2', title: 'Push Day', routine_id: 'hr-A', description: 'Felt strong', start_time: '2026-12-12T13:15:00Z', end_time: '2026-12-12T14:00:00Z', updated_at: '2026-12-12T14:01:00Z',
    exercises: [
      { title: 'Bench Press (Barbell)', notes: 'pause reps', exercise_template_id: '79D0BB3A', superset_id: null, sets: [set(60, 8), set(70, 6), set(75, 5)] },
      { title: 'Custom Sled Push', notes: '', exercise_template_id: 'C0FFEE01', superset_id: null, sets: [set(100, 1)] },
    ] },
]
let routines = [
  { id: 'hr-A', title: 'Push Day', folder_id: null, updated_at: '2026-12-01T00:00:00Z',
    exercises: [{ title: 'Bench Press (Barbell)', rest_seconds: 120, notes: '', exercise_template_id: '79D0BB3A', superset_id: null,
      sets: [{ type: 'warmup', weight_kg: 40, reps: 10 }, { type: 'normal', weight_kg: 70, reps: 8 }, { type: 'normal', weight_kg: 70, reps: 8 }] }] },
]
const deletedEvents = []
export const log = []
let n = 0

const page = (items, q, key) => {
  const size = Number(q.get('pageSize') || 10), p = Number(q.get('page') || 1)
  const count = Math.max(1, Math.ceil(items.length / size))
  if (p > count && items.length) return null
  return { page: p, page_count: count, [key]: items.slice((p - 1) * size, p * size) }
}
const RPE = [6, 7, 7.5, 8, 8.5, 9, 9.5, 10]
function check(exercises) {
  for (const e of exercises || []) {
    const t = tpl.find(x => x.id === e.exercise_template_id)
    if (!t) return `unknown exercise_template_id ${e.exercise_template_id}`
    for (const s of e.sets || []) {
      if (!['warmup', 'normal', 'failure', 'dropset'].includes(s.type)) return `bad set type ${s.type}`
      if (s.rpe != null && !RPE.includes(s.rpe)) return `bad rpe ${s.rpe}`
    }
  }
  return null
}
const withTitles = ex => ex.map(e => ({ ...e, title: tpl.find(t => t.id === e.exercise_template_id).title }))

export function start(port) {
  return http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x')
    let raw = ''; for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : null
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (u.pathname === '/control') {
      if (body.edit) { const w = workouts.find(x => x.id === body.edit); Object.assign(w, body.set || {}); w.updated_at = now() }
      if (body.editRoutine) { const r = routines.find(x => x.id === body.editRoutine); Object.assign(r, body.set || {}); r.updated_at = now() }
      if (body.del) { workouts = workouts.filter(x => x.id !== body.del); deletedEvents.push({ type: 'deleted', id: body.del, deleted_at: now() }) }
      if (body.add) workouts.push({ ...body.add, updated_at: now() })
      if (body.addRoutine) routines.push({ folder_id: null, ...body.addRoutine, updated_at: now() })
      if (body.delRoutine) routines = routines.filter(x => x.id !== body.delRoutine)
      if (body.dump) return send(200, { workouts, routines, tpl, log })
      return send(200, {})
    }
    if (req.headers['api-key'] !== 'test-key') return send(401, {})
    if (req.method !== 'GET') log.push(`${req.method} ${u.pathname}`)
    const p = u.pathname
    let m
    if (req.method === 'GET' && p === '/v1/exercise_templates') return send(200, page(tpl, u.searchParams, 'exercise_templates'))
    if (req.method === 'POST' && p === '/v1/exercise_templates') {
      const e = body.exercise
      if (!e?.title || !e.exercise_type || !e.equipment_category || !e.muscle_group) return send(400, { error: 'Invalid request body' })
      // Like Hevy: the template is listed under a UUID, but the answer is a numeric id.
      tpl.push({ id: crypto.randomUUID(), title: e.title, type: e.exercise_type, primary_muscle_group: e.muscle_group, is_custom: true })
      return send(200, { id: ++n })
    }
    if (req.method === 'GET' && p === '/v1/routines') return send(200, page(routines, u.searchParams, 'routines'))
    if (req.method === 'POST' && p === '/v1/routines') {
      const err = check(body.routine?.exercises); if (err) return send(400, { error: err })
      const r = { id: 'hr-new' + (++n), title: body.routine.title, folder_id: null, updated_at: now(), exercises: withTitles(body.routine.exercises) }
      routines.push(r); return send(201, { routine: r })        // Hevy's spec: an object here
    }
    if ((m = p.match(/^\/v1\/routines\/(.+)$/))) {
      const r = routines.find(x => x.id === m[1]); if (!r) return send(404, { error: 'not found' })
      if (req.method === 'GET') return send(200, { routine: r })
      if ('folder_id' in body.routine) return send(400, { error: 'folder_id not allowed' })
      const err = check(body.routine.exercises); if (err) return send(400, { error: err })
      Object.assign(r, { title: body.routine.title, exercises: withTitles(body.routine.exercises), updated_at: now() })
      return send(200, { routine: r })                         // Hevy's spec: an object here
    }
    if (req.method === 'POST' && p === '/v1/workouts') {
      const w = body.workout; const err = check(w.exercises); if (err) return send(400, { error: err })
      const made = { id: 'hw-new' + (++n), routine_id: null, ...w, exercises: withTitles(w.exercises), updated_at: now(), created_at: now() }
      workouts.push(made); return send(201, { workout: [made] })
    }
    if ((m = p.match(/^\/v1\/workouts\/([^/]+)$/)) && m[1] !== 'events') {
      const w = workouts.find(x => x.id === m[1]); if (!w) return send(404, { error: 'not found' })
      if (req.method === 'GET') return send(200, w)
      const err = check(body.workout.exercises); if (err) return send(400, { error: err })
      Object.assign(w, body.workout, { exercises: withTitles(body.workout.exercises), updated_at: now() })
      return send(200, w)
    }
    if (req.method === 'GET' && p === '/v1/workouts/events') {
      const since = u.searchParams.get('since') || '1970'
      const ev = [...workouts.filter(w => w.updated_at > since).map(w => ({ type: 'updated', workout: w })), ...deletedEvents.filter(d => d.deleted_at > since)]
      return send(200, page(ev, u.searchParams, 'events') || { page: 1, page_count: 1, events: [] })
    }
    send(404, { error: 'not found' })
  }).listen(port)
}
if (process.argv[1].endsWith('mock-hevy.mjs')) start(Number(process.argv[2] || 4999))
