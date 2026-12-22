// hevy2opengym: two-way sync between Hevy and openGym.
//
// Hevy → openGym uses openGym's own importer (frontend/src/lib/import-hevy.js, bundled at build
// time into dist/hevy-lib.mjs), so exercise matching is what the app's "Import from Hevy" does.
// openGym → Hevy uses the same id table in reverse, and creates a Hevy custom exercise for
// anything Hevy doesn't have.
//
// Rules
//   - Hevy → openGym is automatic: new and changed Hevy workouts and routines are copied in.
//     A routine update replaces only what Hevy owns (exercises, sets, reps, weights, notes) and
//     keeps openGym's own settings (rest, progression, tempo, backups, …).
//   - openGym → Hevy never happens on its own (HEVY_WRITES=ask, the default). Every write is a
//     question: on Telegram with buttons, or `pending` / `answer` on the command line:
//       new openGym workout or routine          → Send to Hevy / Don't send
//       edited in openGym (Hevy unchanged)      → Send to Hevy / Keep in openGym only
//       edited on both sides                    → Use Hevy's / Use openGym's (nothing moves until then)
//     HEVY_WRITES=auto answers them itself (send; on both sides, the newest edit wins).
//   - Every link remembers where the item came from (from: 'hevy' | 'og'), shown in the questions.
//   - Deleted in Hevy → deleted in openGym. Deleted in openGym → stays in Hevy (Hevy's API
//     cannot delete anything); you get told once so you can delete it there by hand.
//   - openGym workouts are pushed from PUSH_SINCE on (default: the first two-way run), so old
//     history isn't copied into Hevy unless you ask.
import {
  parseHevyWorkouts, parseHevyRoutines, mergeHevyRoutines, HEVY_ID_MAP, HEVY_TITLE_MAP, EXIDX,
} from '../dist/hevy-lib.mjs'

const HEVY = process.env.HEVY_API_URL || 'https://api.hevyapp.com'
const DAY = 86400000
const LB = 0.45359237
const sleep = ms => new Promise(r => setTimeout(r, ms))
const nameKey = n => String(n || '').toLowerCase().replace(/\s+/g, ' ').trim()

// ------------------------------------------------------------------ Hevy --
export class HevyError extends Error {}

async function hevy(method, path, key, { params, body } = {}) {
  const url = new URL(path, HEVY)
  for (const [k, v] of Object.entries(params || {})) if (v != null) url.searchParams.set(k, String(v))
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { 'api-key': key, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (res.status === 401) throw new HevyError('Hevy refused the API key (Hevy Pro required)')
    if (res.status === 429 && attempt < 3) { await sleep(3000 * (attempt + 1)); continue }
    if (method === 'GET' && res.status === 404) return null      // page past the end
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
    if (!res.ok) throw new HevyError(`Hevy ${method} ${path} → HTTP ${res.status}${json?.error ? `: ${json.error}` : ''}${json?.message ? ` (${json.message})` : ''}`)
    return json
  }
}

async function hevyPages(path, key, resultKey, pageSize, params = {}) {
  const out = []
  for (let page = 1, count = 1; page <= count; page++) {
    const data = await hevy('GET', path, key, { params: { page, pageSize, ...params } })
    if (!data) break
    count = Math.max(1, data.page_count || 1)
    const batch = data[resultKey] || []
    out.push(...batch)
    if (!batch.length) break
  }
  return out
}

const first = v => (Array.isArray(v) ? v[0] : v)

// ---------------------------------------------------------------- openGym --
export class OpenGymError extends Error {}

export function openGym(baseUrl, getToken) {
  const call = async (method, path, body) => {
    const res = await fetch(new URL(path, baseUrl), {
      method,
      headers: { authorization: `Bearer ${getToken()}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
    return { status: res.status, json, text }
  }
  const unpaired = () => new OpenGymError('openGym token is no longer valid. Pair again: docker exec hevy2opengym node src/main.mjs pair CODE')
  return {
    async redeem(code) {
      const r = await call('POST', '/api/pair/redeem', { code })
      if (r.status !== 200 || !r.json?.token) throw new OpenGymError(`Pairing code refused (${r.json?.error || r.status}). Codes last 5 minutes and work once.`)
      return r.json
    },
    async me() {
      const r = await call('GET', '/api/me')
      if (r.status === 401) throw unpaired()
      if (r.status !== 200) throw new OpenGymError(`openGym /api/me → HTTP ${r.status}`)
      return r.json
    },
    async getData() {
      const r = await call('GET', '/api/data')
      if (r.status === 401) throw unpaired()
      if (r.status !== 200) throw new OpenGymError(`openGym GET /api/data → HTTP ${r.status}`)
      return r.json
    },
    putData: (state, baseRev) => call('PUT', '/api/data', { state, baseRev }),
  }
}

// --------------------------------------------------------- fingerprints --
// What counts as "the workout changed": name, time, note and the sets. Fields the app adds on
// its own (prs, _ts, media) are left out, so opening a workout doesn't look like an edit.
export const hashW = w => JSON.stringify([w.name || '', w.d, w.start, w.end, w.note || '',
  (w.entries || []).map(e => [e.id, e.note || '', (e.sets || []).map(s => [s.w ?? null, s.r ?? null, s.sec ?? null, s.min ?? null, s.speed ?? null, s.phase || null, !!s.failure, s.rpe ?? null, s.done !== false])])])
// Routines: only what Hevy owns counts. openGym's own settings (rest, progression, tempo,
// backups, warm-up ramps, …) can change without it looking like an edit Hevy should get.
export const OWNED_R = ['id', 'sets', 'reps', 'weight', 'mode', 'sec', 'min', 'speed', 'note', 'sg', 'pyramid', 'pyramidWeight']
// openGym copies a ladder (pyramid), without its weights, onto another entry of a routine that lists
// an exercise twice (a warm-up entry, then the ladder). The sync never writes that, and a pyramid it
// writes always has one target per set, so such a copy is openGym's rewrite, not your edit.
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
export const copiedPyramid = (ex, i) => {
  const e = ex[i]
  return Array.isArray(e?.pyramid) && e.pyramid.length > 0 && !e.pyramidWeight?.length && (e.sets ?? null) !== e.pyramid.length
    && ex.some((o, j) => j !== i && Array.isArray(o?.pyramid) && sameList(o.pyramid, e.pyramid))
}
export const hashR = r => JSON.stringify([r.name || '', (r.ex || []).map((e, i, ex) => [e.id, e.sets ?? null, e.reps ?? null, e.weight ?? null,
  e.mode || null, e.sec ?? null, e.min ?? null, e.speed ?? null, e.note || '', !!e.sg, (!copiedPyramid(ex, i) && e.pyramid?.length && e.pyramid) || null, (e.pyramidWeight?.length && e.pyramidWeight) || null])])
const ogTime = x => Number(x?._ts) || 0
const hevyTime = x => Date.parse(x?.updated_at) || 0
const STATE_VERSION = 2

// ------------------------------------------------------------- questions --
// Each held-back Hevy write is a question with a short key (for Telegram buttons and the CLI).
export const CHOICES = {
  nw: [['s', 'Send to Hevy'], ['n', "Don't send"]],
  nr: [['s', 'Send to Hevy'], ['n', "Don't send"]],
  uw: [['s', 'Send to Hevy'], ['k', 'Keep in openGym only']],
  ur: [['s', 'Send to Hevy'], ['k', 'Keep in openGym only']],
  cw: [['h', "Use Hevy's"], ['o', "Use openGym's"]],
  cr: [['h', "Use Hevy's"], ['o', "Use openGym's"]],
}
const HEADS = {
  nw: 'New openGym workout. Send it to Hevy?',
  nr: 'New openGym routine. Send it to Hevy?',
  uw: 'Workout edited in openGym. Send the edit to Hevy?',
  ur: 'Routine edited in openGym. Send the edit to Hevy?',
  cw: 'Workout edited in both Hevy and openGym. Which one stays?',
  cr: 'Routine edited in both Hevy and openGym. Which one stays?',
}
export function questionText(p) {
  const from = p.from ? `\n(came from ${p.from === 'og' ? 'openGym' : 'Hevy'})` : ''
  return `${HEADS[p.kind]}\n${p.title}${from}${p.lines?.length ? '\n' + p.lines.map(l => `• ${l}`).join('\n') : ''}`
}
// Records an answer (from Telegram or the CLI). Returns the question, or throws.
export function answerQuestion(st, key, choice) {
  const p = Object.values(st.pending || {}).find(x => x.k === String(key))
  if (!p) throw new Error(`no open question ${key} (already answered or no longer needed)`)
  const ok = CHOICES[p.kind].find(([c]) => c === choice)
  if (!ok) throw new Error(`answer ${key} with one of: ${CHOICES[p.kind].map(([c, l]) => `${c} (${l})`).join(', ')}`)
  st.answers = st.answers || {}
  st.answers[p.k] = choice
  return { ...p, label: ok[1] }
}

// ---------------------------------------------------------- what changed --
const exName = (S, id) => (S.customEx || []).find(c => c?.id === id)?.n || EXIDX[id]?.n || id
const num = v => (v == null ? '' : String(Math.round(v * 100) / 100))
const fmtSet = s => (s[3] != null || s[4] != null ? `${num(s[3])}min${s[4] ? '@' + num(s[4]) : ''}` : s[2] != null ? `${num(s[2])}s${s[0] ? '×' + num(s[0]) : ''}` : `${+s[0] ? num(s[0]) : 'BW'}×${num(s[1])}`)
const more = (lines, max = 6) => (lines.length > max ? [...lines.slice(0, max), `…and ${lines.length - max} more`] : lines)
function diffList(S, A, B, fmt) {
  const out = []
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const a = A[i], b = B[i]
    if (!a) out.push(`added ${exName(S, b[0])}: ${fmt(b)}`)
    else if (!b) out.push(`removed ${exName(S, a[0])}`)
    else if (a[0] !== b[0]) out.push(`${exName(S, a[0])} → ${exName(S, b[0])}`)
    else if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${exName(S, a[0])}: ${fmt(a)} → ${fmt(b)}`)
  }
  return out
}
// a, b: hashW strings
export function diffW(S, a, b) {
  const A = JSON.parse(a), B = JSON.parse(b), out = []
  if (A[0] !== B[0]) out.push(`name: ${A[0]} → ${B[0]}`)
  if (A[1] !== B[1]) out.push(`date: ${A[1]} → ${B[1]}`)
  if (A[2] !== B[2] || A[3] !== B[3]) out.push('start or end time')
  if (A[4] !== B[4]) out.push('workout note')
  const sets = e => `${(e[2] || []).filter(s => s[8]).map(fmtSet).join(', ')}${e[1] ? ' (note)' : ''}`
  out.push(...diffList(S, A[5], B[5], sets))
  return more(out.length ? out : ['set details (RPE, warm-up or failure marks)'])
}
export function diffR(S, a, b) {
  const A = JSON.parse(a), B = JSON.parse(b), out = []
  if (A[0] !== B[0]) out.push(`name: ${A[0]} → ${B[0]}`)
  const fmt = e => (e[10] ? e[10].map((r, i) => `${+e[11]?.[i] ? num(e[11][i]) : 'BW'}×${r}`).join(', ')
    : e[4] === 'time' ? `${e[1]}×${num(e[5])}s` : e[6] != null ? `${e[1]}×${num(e[6])}min` : `${e[1]}×${e[2]} @ ${+e[3] ? num(e[3]) : 'BW'}`) + (e[8] ? ' (note)' : '')
  out.push(...diffList(S, A[1], B[1], fmt))
  return more(out.length ? out : ['superset grouping'])
}
const SENDABLE = new Set(['id', 'sets', 'reps', 'repsMin', 'weight', 'mode', 'sec', 'min', 'speed', 'note', 'sg', 'warmupSets', 'restSec', 'pyramid', 'pyramidWeight'])
const NICE = { subs: 'backups', tempo: 'tempo', intensifier: 'intensifier', pyramidRest: 'per-set rest', prog: 'progression rule', hold: 'hold each rep' }
// openGym settings in a routine that Hevy has no place for.
function lostInHevy(r) {
  const keys = new Set()
  for (const e of r.ex || []) for (const [k, v] of Object.entries(e)) {
    if (SENDABLE.has(k) || v == null || v === false || v === 0 || v === '' || (Array.isArray(v) && !v.length)) continue
    if (k === 'prog' && v === 'double') continue           // a rep range in Hevy
    keys.add(NICE[k] || k)
  }
  return keys.size ? [`Hevy has no place for: ${[...keys].join(', ')} (kept in openGym)`] : []
}

// ------------------------------------------------------ Hevy → openGym --
function mergeCustoms(S, customs, usedIds) {
  S.customEx = Array.isArray(S.customEx) ? S.customEx : []
  const map = {}
  for (const c of customs || []) {
    if (!usedIds.has(c.id)) continue
    const same = S.customEx.find(x => x && x.id !== c.id && nameKey(x.n) === nameKey(c.n))
    if (same) { map[c.id] = same.id; continue }
    if (!S.customEx.some(x => x?.id === c.id)) S.customEx.push(c)
  }
  return map
}

function hevyToOg(S, w, templates, routineByHevyId) {
  const parsed = parseHevyWorkouts([w], templates, { unit: S.unit === 'lb' ? 'lb' : 'kg', customEx: S.customEx || [] })
  const ow = parsed.workouts[0]
  if (!ow) return null
  const idMap = mergeCustoms(S, parsed.customEx, new Set(ow.entries.map(e => e.id)))
  ow.entries = ow.entries.map(e => (idMap[e.id] ? { ...e, id: idMap[e.id] } : e))
  const r = w.routine_id ? routineByHevyId.get(w.routine_id) : null
  if (r) ow.routineId = r.id
  if (typeof w.description === 'string' && w.description.trim() && !ow.note) ow.note = w.description.trim().slice(0, 2000)
  return ow
}

function seedWeights(S, ow) {
  S.exWeights = S.exWeights && typeof S.exWeights === 'object' ? S.exWeights : {}
  for (const e of ow.entries) {
    const mx = Math.max(0, ...e.sets.map(s => s.w || 0), e.topW || 0)
    if (mx > 0 && (!S.exWeights[e.id] || ow.d >= S.exWeights[e.id].d)) S.exWeights[e.id] = { w: mx, d: ow.d }
  }
}

// ------------------------------------------------------ openGym → Hevy --
const BP_TO_HEVY = {
  chest: 'chest', back: 'upper_back', shoulders: 'shoulders', 'upper arms': 'biceps', 'lower arms': 'forearms',
  'upper legs': 'quadriceps', 'lower legs': 'calves', waist: 'abdominals', cardio: 'cardio', neck: 'neck',
}
const RPE = [6, 7, 7.5, 8, 8.5, 9, 9.5, 10]

// Finds (or creates in Hevy) the exercise template for an openGym exercise id.
function exerciseResolver(S, st, key, write, notes, dry) {
  const byOg = new Map()
  for (const [hid, ogId] of Object.entries(HEVY_ID_MAP)) {
    if (!byOg.has(ogId)) byOg.set(ogId, [])
    byOg.get(ogId).push(hid)
  }
  const tplById = () => new Map((st.templates || []).map(t => [t.id, t]))
  st.exMap = st.exMap || {}
  const previewNew = new Map()   // ogId → title of a Hevy exercise that sending would create
  return {
    previewNew,
    async resolve(ogId, sampleSets, { preview } = {}) {
      const tpl = tplById()
      if (st.exMap[ogId] && tpl.has(st.exMap[ogId])) return tpl.get(st.exMap[ogId])
      const custom = (S.customEx || []).find(c => c?.id === ogId)
      const name = custom?.n || EXIDX[ogId]?.n || ogId
      // 1. the id table, preferring Hevy's own exercises over custom ones
      const cands = (byOg.get(ogId) || []).map(id => tpl.get(id)).filter(Boolean).sort((a, b) => Number(!!a.is_custom) - Number(!!b.is_custom))
      // 2. a Hevy exercise with the same name (covers customs that came from Hevy)
      const byName = (st.templates || []).find(t => nameKey(t.title) === nameKey(name)
        || (HEVY_TITLE_MAP[nameKey(t.title)] === ogId && !t.is_custom))
      let t = cands[0] || byName
      if (!t) {
        // 3. make it in Hevy, typed from how the sets were logged
        const s = (sampleSets || [])[0] || {}
        const type = s.min != null || s.speed != null ? 'distance_duration'
          : s.sec != null ? (s.w ? 'weight_duration' : 'duration') : 'weight_reps'
        const bp = custom?.bp || EXIDX[ogId]?.bp
        const title = name.replace(/\b\w/g, c => c.toUpperCase()).slice(0, 100)
        if (preview) { previewNew.set(ogId, title); return { id: `NEW:${ogId}`, title, type, is_custom: true } }
        const r = await write('POST', '/v1/exercise_templates', { exercise: {
          title, exercise_type: type, equipment_category: 'other', muscle_group: BP_TO_HEVY[bp] || 'other', other_muscles: [],
        } })
        if (dry) {
          // Stand-in so the workout/routine body can still be logged; kept out of st so the
          // first live run creates it for real.
          return { id: `DRY_RUN:${ogId}`, title, type, is_custom: true }
        }
        // Hevy answers {"id": 123} (a number), but templates are used by their UUID string, so
        // read the list again and take the new custom exercise from it by title.
        st.templates = await hevyPages('/v1/exercise_templates', key, 'exercise_templates', 100)
        st.templatesAt = Date.now()
        t = st.templates.filter(x => x.is_custom && nameKey(x.title) === nameKey(title)).pop()
          || st.templates.find(x => r?.id != null && String(x.id) === String(r.id))
        if (!t) {
          st.templatesAt = 0     // next run re-reads the list and finds it by name (no second copy)
          throw new HevyError(`Hevy created exercise "${title}" but it is not in the template list yet; the next run will use it`)
        }
        ;(st.createdEx ||= {})[ogId] = title
        notes.push(`created Hevy exercise "${title}"`)
      }
      st.exMap[ogId] = t.id
      return t
    },
  }
}

const toKg = (w, unit) => (w == null || w === '' ? null : Math.round((unit === 'lb' ? Number(w) * LB : Number(w)) * 100) / 100)

function hevySet(s, tplType, unit) {
  const type = s.phase === 'warmup' ? 'warmup' : s.failure ? 'failure' : 'normal'
  const kg = toKg(s.w, unit)
  const dur = s.sec != null ? Math.round(s.sec) : s.min != null ? Math.round(s.min * 60) : null
  const dist = s.min != null && s.speed ? Math.round(s.speed * (s.min / 60) * 1000) : null
  const reps = s.r != null ? Math.round(s.r) : null
  const out = { type }
  switch (tplType) {
    case 'reps_only': case 'bodyweight_reps': Object.assign(out, { reps: reps ?? 0 }); break
    case 'duration': case 'floors_duration': case 'steps_duration': Object.assign(out, { duration_seconds: dur ?? 0 }); break
    case 'weight_duration': Object.assign(out, { weight_kg: kg ?? 0, duration_seconds: dur ?? 0 }); break
    case 'distance_duration': Object.assign(out, { distance_meters: dist ?? 0, duration_seconds: dur ?? 0 }); break
    case 'short_distance_weight': Object.assign(out, { distance_meters: dist ?? 0, weight_kg: kg ?? 0 }); break
    default: Object.assign(out, { weight_kg: kg ?? 0, reps: reps ?? 0 })     // weight_reps, bodyweight_assisted_reps
  }
  if (s.rpe != null && Number(s.rpe) >= 6) out.rpe = RPE.reduce((a, b) => (Math.abs(b - s.rpe) < Math.abs(a - s.rpe) ? b : a))
  return out
}

async function ogWorkoutToHevy(w, S, resolver, { preview } = {}) {
  const exercises = []
  for (const e of w.entries || []) {
    const sets = (e.sets || []).filter(s => s.done !== false)
    if (!sets.length) continue
    const t = await resolver.resolve(e.id, sets, { preview })
    exercises.push({ exercise_template_id: t.id, superset_id: null, notes: e.note || null, sets: sets.map(s => hevySet(s, t.type, S.unit)) })
  }
  if (!exercises.length) return null
  return { workout: {
    title: (w.name || 'Workout').slice(0, 100),
    description: w.note || null,
    start_time: new Date(w.start).toISOString(),
    end_time: new Date(Math.max(w.end || w.start, w.start + 60000)).toISOString(),
    is_private: false,
    exercises,
  } }
}

async function ogRoutineToHevy(r, S, resolver, { forPut, preview } = {}) {
  const sg = new Map()
  const exercises = []
  for (const e of r.ex || []) {
    const cardio = e.min != null || e.speed != null
    const sample = cardio ? [{ min: e.min, speed: e.speed }] : e.mode === 'time' ? [{ sec: e.sec, w: e.weight }] : [{ w: e.weight, r: e.reps }]
    const t = await resolver.resolve(e.id, sample, { preview })
    const work = { phase: null, w: e.weight, r: e.reps, sec: e.mode === 'time' ? e.sec : null, min: e.min ?? null, speed: e.speed ?? null }
    const sets = []
    for (let i = 0; i < Math.min(5, e.warmupSets || 0); i++) sets.push({ ...hevySet({ ...work, phase: 'warmup', w: null }, t.type, S.unit) })
    if (Array.isArray(e.pyramid) && e.pyramid.length && (e.mode || 'reps') === 'reps') {
      // Pyramid: one Hevy set per target, with its own weight when one is planned. "max" → a failure set.
      e.pyramid.forEach((rp, i) => {
        const w = Number(e.pyramidWeight?.[i]) > 0 ? e.pyramidWeight[i] : e.weight
        sets.push(hevySet({ ...work, w, r: rp === 'max' ? 0 : rp, failure: rp === 'max' }, t.type, S.unit))
      })
    } else for (let i = 0; i < Math.max(1, e.sets || 1); i++) {
      const s = hevySet(work, t.type, S.unit)
      if (e.prog === 'double' && e.repsMin && e.reps > e.repsMin && 'reps' in s) { s.rep_range = { start: e.repsMin, end: e.reps }; s.reps = null }
      sets.push(s)
    }
    if (e.sg && !sg.has(e.sg)) sg.set(e.sg, sg.size)
    exercises.push({ exercise_template_id: t.id, superset_id: e.sg ? sg.get(e.sg) : null, rest_seconds: e.restSec ?? null, notes: e.note || null, sets })
  }
  return { routine: { title: (r.name || 'Routine').slice(0, 100), ...(forPut ? {} : { folder_id: null }), notes: '', exercises } }
}

// ------------------------------------------------ Hevy routines, set by set --
// openGym's importer plans every work set like the first one. A Hevy routine whose work sets
// differ (31.75 kg ×10, 36.29 kg ×8, …) becomes an openGym pyramid instead: one rep target and
// one weight per set (pyramid / pyramidWeight, at most 10 sets), so nothing is flattened.
const PYRAMID_MAX_SETS = 10
function setBySet(cfg, he, unit) {
  if ((cfg.mode || 'reps') !== 'reps' || cfg.min != null) return
  const work = (he.sets || []).filter(s => !/warm/i.test(String(s.type || '')))
  const reps = work.map(s => s.reps ?? s.rep_range?.end ?? null)
  if (work[0]?.reps == null && work[0]?.rep_range?.end) cfg.reps = Math.round(work[0].rep_range.end)   // a rep range, not "10"
  if (work.length < 2 || work.length > PYRAMID_MAX_SETS) return
  const kg = work.map(s => Number(s.weight_kg) || 0)
  if (reps.every(r => r === reps[0]) && kg.every(w => w === kg[0])) return
  cfg.pyramid = reps.map(r => (r == null || r < 1 ? cfg.reps : Math.round(r)))
  const wl = kg.map(w => (w > 0 ? Math.round((unit === 'lb' ? w / LB : w) * 100) / 100 : 0))
  if (wl.some(w => w > 0)) cfg.pyramidWeight = wl
  cfg.sets = work.length
  delete cfg.repsMin; delete cfg.prog            // a pyramid is never progressed
}
// parseHevyRoutines, then set by set. Also returns the plain parse, to tell an untouched old
// import (which can be upgraded in place) from a routine edited in openGym.
function parseRoutines(hevyRoutines, templates, opts) {
  const plain = parseHevyRoutines(hevyRoutines, templates, opts)
  const rich = structuredClone(plain)
  const byId = new Map(rich.routines.map(p => [p.hevyId, p]))
  for (const hr of hevyRoutines) {
    const p = byId.get(hr.id)
    if (!p) continue
    // which Hevy exercises the importer kept (it skips ones it can't place), in order
    const kept = (hr.exercises || []).filter(he => parseHevyRoutines([{ ...hr, exercises: [he] }], templates, opts).routines.length)
    if (kept.length === p.ex.length) kept.forEach((he, i) => setBySet(p.ex[i], he, opts.unit))
  }
  return { plain, rich }
}
// openGym's server puts back a pyramid field that a write leaves out (it takes the writer for an app
// that doesn't know the field), so "no ladder" has to be written as an empty list. Only where the
// routine had one; the exercises are paired by the server, so every entry says it.
const LADDER = ['pyramid', 'pyramidWeight', 'pyramidRest']
// A Hevy update replaces what Hevy owns and keeps openGym's own settings per exercise.
function keepExtras(newEx, oldEx) {
  const had = LADDER.filter(k => oldEx.some(o => k in o))
  const noLadder = e => ({ ...Object.fromEntries(had.filter(k => k !== 'pyramidRest' || !e.pyramid).map(k => [k, []])), ...e })
  const used = new Set()
  return newEx.map(e => {
    const i = oldEx.findIndex((o, j) => !used.has(j) && o.id === e.id)
    const flat = noLadder(e)
    if (i < 0) return flat
    used.add(i)
    const extras = Object.fromEntries(Object.entries(oldEx[i]).filter(([k]) => !OWNED_R.includes(k)
      && !(k === 'warmupSets' && 'warmupSets' in e) && !(k === 'pyramidRest' && !e.pyramid) && !(k === 'repsMin' && e.pyramid)))
    return { ...extras, ...flat }
  })
}

// ------------------------------------------------------- dated routines --
// A Hevy routine whose title holds a date is put on that day in openGym's plan (S.dayPlan, one
// routine per date). Accepted, anywhere in the title, case-insensitive:
//   Dec 16 · December 16 · Tue Dec 16 · Dec 16th · Dec 16, 2027   (month day)
//   16 Dec · 16 December · 16 Dec 2027                            (day month)
//   2026-12-16                                                    (ISO)
// Without a year, the date nearest to today is taken (Dec 30 in early January is last year).
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const DATE_RES = [
  [new RegExp(`\\b(\\d{4})-(\\d{2})-(\\d{2})\\b`), m => [+m[1], +m[2], +m[3]]],
  [new RegExp(`\\b${MON}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?`, 'i'), m => [m[3] ? +m[3] : null, MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, +m[2]]],
  [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MON}\\b\\.?(?:,?\\s+(\\d{4})\\b)?`, 'i'), m => [m[3] ? +m[3] : null, MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, +m[1]]],
]
const isoOf = (y, mo, d) => {
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null
}
export const localToday = () => new Date().toLocaleDateString('en-CA')   // YYYY-MM-DD in TZ

export function titleDate(title, today = localToday()) {
  for (const [re, pick] of DATE_RES) {
    const m = re.exec(String(title || ''))
    if (!m) continue
    const [y, mo, d] = pick(m)
    if (y != null) return isoOf(y, mo, d)
    const ty = +today.slice(0, 4), t = Date.parse(today)
    const near = [ty - 1, ty, ty + 1].map(yy => isoOf(yy, mo, d)).filter(Boolean)
      .sort((a, b) => Math.abs(Date.parse(a) - t) - Math.abs(Date.parse(b) - t))
    return near[0] || null
  }
  return null
}

// Puts dated routines on their day. Each routine's record remembers the date it was planned for
// (rec.day), so a day is set once: moving or clearing it in openGym afterwards is respected, and
// only a new date in the Hevy title plans it again (and takes it off the old day). A day that
// already holds another routine, or a rest day, is left alone with one note. Past dates are skipped.
function planDatedRoutines(S, hevyRoutines, rmap, R, today = localToday()) {
  S.dayPlan = S.dayPlan && typeof S.dayPlan === 'object' ? S.dayPlan : {}
  let dirty = false
  for (const hr of hevyRoutines) {
    const ogR = S.routines.find(x => x?.hevyId === hr.id)
    const rec = rmap[hr.id]
    if (!ogR || !rec) continue
    const iso = titleDate(hr.title, today)
    if ((rec.day || null) === iso) continue
    if (rec.day && S.dayPlan[rec.day] === ogR.id && rec.day >= today) { delete S.dayPlan[rec.day]; dirty = true }   // date changed
    delete rec.day; delete rec.dayOg
    if (!iso || iso < today) continue
    rec.day = iso; rec.dayOg = ogR.id
    const cur = S.dayPlan[iso]
    if (cur === ogR.id) continue
    if (cur === 'rest' || (cur && S.routines.some(x => x?.id === cur))) {
      const other = cur === 'rest' ? 'a rest day' : `"${S.routines.find(x => x.id === cur).name}"`
      R.notes.push(`routine "${ogR.name}" is dated ${iso}, but that day already has ${other} in openGym's plan; left as is`)
      continue
    }
    S.dayPlan[iso] = ogR.id
    R.routines.planned.push(`${iso} ${ogR.name}`)
    dirty = true
  }
  return dirty
}

// ------------------------------------------------------------------- run --
export async function runSync(store, env, log = console.log) {
  const st = store.read()
  if (!st.token) throw new OpenGymError('Not paired with openGym yet: docker exec hevy2opengym node src/main.mjs pair CODE')
  const og = openGym(env.OPENGYM_URL, () => st.token)
  const key = env.HEVY_API_KEY
  if (!key) throw new HevyError('HEVY_API_KEY is not set')
  const opt = {
    routines: env.SYNC_ROUTINES !== 'false',
    deletes: env.SYNC_DELETES !== 'false',
    plan: env.PLAN_DATED_ROUTINES !== 'false',
    push: env.PUSH_TO_HEVY !== 'false',
    backfill: env.BACKFILL_SINCE || null,
    dry: /^(1|true|yes|on)$/i.test(env.DRY_RUN || ''),
    auto: String(env.HEVY_WRITES || 'ask').toLowerCase() === 'auto',
  }
  // Every write to Hevy goes through here. Hevy's API cannot delete, so with DRY_RUN on the
  // request is logged in full and not sent, and the caller records nothing as synced.
  const dryRun = []
  const write = (method, path, body) => {
    if (!opt.dry) return hevy(method, path, key, { body })
    dryRun.push(`${method} ${path}`)
    log(`DRY_RUN would ${method} ${path} ${JSON.stringify(body)}`)
    return null
  }
  if (opt.dry && opt.push) log('DRY_RUN is on: nothing will be sent to Hevy')

  const me = await og.me()
  if (me?.token) { st.token = me.token; store.write(st); log('openGym token renewed') }

  const runStarted = new Date().toISOString()
  // Starts at the first run with push on (DRY_RUN counts), not at a one-way run before it.
  if (opt.push && !st.pushSince) { st.pushSince = env.PUSH_SINCE || runStarted; store.write(st) }

  // ---- questions (HEVY_WRITES=ask) ------------------------------------------
  // A question stays open, with the same key, while the item is as it was when asked. If the item
  // changes again, it is asked anew (the old answer no longer applies). Answers live in st.answers.
  st.pending = st.pending || {}
  st.answers = st.answers || {}
  st.skipped = st.skipped || {}     // "Don't send" answers: pid → fingerprint (asked again if it changes)
  st.heldHevy = st.heldHevy || {}   // Hevy workouts waiting on a both-sides question (the feed shows them once)
  const seen = new Set(), stale = []
  const ask = (pid, q) => {
    seen.add(pid)
    if (opt.auto) return q.auto
    let p = st.pending[pid]
    if (p && p.sig !== q.sig) { if (p.msg) stale.push(p.msg); delete st.answers[p.k]; p = null }
    if (!p) {
      st.nextKey = (st.nextKey || 0) + 1
      p = st.pending[pid] = { k: String(st.nextKey), kind: q.kind, sig: q.sig, at: runStarted }
    }
    Object.assign(p, { title: q.title, from: q.from || null, lines: q.lines || [] })
    store.write(st)
    return st.answers[p.k] || null
  }
  const done = pid => {
    const p = st.pending[pid]
    if (!p) return
    delete st.answers[p.k]
    delete st.pending[pid]
    store.write(st)
  }

  if (!st.templates || !st.templatesAt || Date.now() - st.templatesAt > DAY) {
    st.templates = await hevyPages('/v1/exercise_templates', key, 'exercise_templates', 100)
    st.templatesAt = Date.now()
  }

  // Hevy workouts changed since the last run (10 min overlap; re-reading is harmless).
  const events = await hevyPages('/v1/workouts/events', key, 'events', 10, { since: st.lastSince || opt.backfill || '1970-01-01T00:00:00Z' })
  const latest = new Map(), deleted = new Set()
  for (const ev of events) {
    if (ev.type === 'updated' && ev.workout?.id) {
      const prev = latest.get(ev.workout.id)
      if (!prev || hevyTime(ev.workout) > hevyTime(prev)) latest.set(ev.workout.id, ev.workout)
      deleted.delete(ev.workout.id)
    } else if (ev.type === 'deleted' && ev.id) { deleted.add(ev.id); latest.delete(ev.id) }
  }
  for (const [hid, w] of Object.entries(st.heldHevy)) {
    if (deleted.has(hid)) { delete st.heldHevy[hid]; continue }
    if (!latest.has(hid) || hevyTime(w) > hevyTime(latest.get(hid))) latest.set(hid, w)
  }
  const known = new Set(st.templates.map(t => t.id))
  if ([...latest.values()].some(w => (w.exercises || []).some(e => e.exercise_template_id && !known.has(e.exercise_template_id)))) {
    st.templates = await hevyPages('/v1/exercise_templates', key, 'exercise_templates', 100)
    st.templatesAt = Date.now()
  }
  const hevyRoutines = opt.routines ? await hevyPages('/v1/routines', key, 'routines', 10) : []
  const hevyWorkouts = [...latest.values()].sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)))

  // Writes to Hevy are recorded in `st` straight away (and saved), so a retry after an openGym
  // conflict never creates the same thing in Hevy twice. Changes to openGym are recorded in
  // copies that only replace `st`'s once openGym has accepted the write.
  st.mapping = st.mapping || {}   // hevy workout id → { og, u, oh, from, gone }
  st.rmap = st.rmap || {}         // hevy routine id → { u, oh, from, og, day, dayOg, gone }
  const createdInHevy = new Set()   // routines this run created in Hevy (not in the list fetched above)
  // What was written to Hevy survives an openGym retry, so it is reported once, from here.
  const toHevy = { pushed: [], pushedUpdates: [], routines: 0, notes: [] }

  for (let attempt = 1; attempt <= 4; attempt++) {
    const doc = await og.getData()
    if (!doc?.state) throw new OpenGymError('openGym has no data for this profile yet. Open the app once, then sync again.')
    const S = doc.state
    S.workouts = Array.isArray(S.workouts) ? S.workouts : []
    S.routines = Array.isArray(S.routines) ? S.routines : []
    const mapping = structuredClone(st.mapping)
    const rmap = structuredClone(st.rmap)
    const R = { added: [], updated: [], deleted: [], notes: [], routines: { added: 0, updated: 0, deleted: 0, planned: [] } }
    let ogDirty = false
    dryRun.length = 0
    const resolver = exerciseResolver(S, st, key, write, toHevy.notes, opt.dry)
    const unit = S.unit === 'lb' ? 'lb' : 'kg'
    const afterSave = []   // questions settled by this openGym write: closed once it is accepted
    const conflicted = new Set(), sendAnyway = new Set()
    const creates = () => [...resolver.previewNew.values()].map(t => `creates Hevy exercise "${t}"`)

    // Before version 2 every openGym difference counted as an edit to send back, so openGym's own
    // touches and settings Hevy doesn't have looked like edits. Every link starts afresh from what
    // openGym holds now; from here on only real edits are asked about.
    if ((st.v || 1) < STATE_VERSION) {
      let n = 0
      for (const [hid, m] of Object.entries(mapping)) {
        const cur = S.workouts.find(x => x?.id === m.og)
        mapping[hid] = { ...m, from: m.from || 'hevy', ...(cur ? { oh: hashW(cur) } : {}) }
        n++
      }
      for (const [hid, rec] of Object.entries(rmap)) {
        const r = S.routines.find(x => x?.hevyId === hid)
        rmap[hid] = { ...rec, from: rec.from || (rec.og ? 'og' : 'hevy'), ...(r ? { oh: hashR(r) } : {}) }
        n++
      }
      if (n) R.notes.push(`upgraded: ${n} existing links start fresh from what openGym holds now (nothing sent to Hevy)`)
    }

    // Routines pushed to Hevy on an earlier attempt: put their link back on this copy.
    for (const [hid, rec] of Object.entries(st.rmap)) {
      if (rec.og) { const r = S.routines.find(x => x?.id === rec.og); if (r && r.hevyId !== hid) { r.hevyId = hid; ogDirty = true } }
    }

    // ---- routines --------------------------------------------------------
    if (opt.routines) {
      const { plain, rich } = parseRoutines(hevyRoutines, st.templates, { unit, customEx: S.customEx || [] })
      const richById = new Map(rich.routines.map(p => [p.hevyId, p]))
      const plainById = new Map(plain.routines.map(p => [p.hevyId, p]))
      const takeFromHevy = hr => {
        const p = richById.get(hr.id)
        if (!p) return null
        const old = S.routines.find(x => x?.hevyId === hr.id)
        const oldEx = old ? structuredClone(old.ex || []) : null
        mergeHevyRoutines(S, { ...rich, routines: [p] })
        const now = S.routines.find(x => x?.hevyId === hr.id)
        if (now && oldEx) now.ex = keepExtras(now.ex, oldEx)
        ogDirty = true
        return now
      }
      const pushRoutine = async (hr, ogR, rec, pid) => {
        const body = await ogRoutineToHevy(ogR, S, resolver, { forPut: true })
        const res = await write('PUT', `/v1/routines/${hr.id}`, body)
        if (opt.dry) return
        const u = first(res?.routine)?.updated_at || (await hevy('GET', `/v1/routines/${hr.id}`, key))?.routine?.updated_at || new Date().toISOString()
        rmap[hr.id] = st.rmap[hr.id] = { ...rec, u, oh: hashR(ogR) }
        done(pid)
        toHevy.routines++
      }
      for (const hr of hevyRoutines) {
        const ogR = S.routines.find(x => x?.hevyId === hr.id)
        let rec = rmap[hr.id]
        if (!ogR) {
          if (rec) {                                   // deleted in openGym
            if (!rec.gone) { rec.gone = true; R.notes.push(`routine "${hr.title}" was deleted in openGym; delete it in Hevy by hand`) }
            continue
          }
          const made = takeFromHevy(hr)
          if (made) { rmap[hr.id] = { u: hr.updated_at, oh: hashR(made), from: 'hevy' }; R.routines.added++ }
          continue
        }
        if (!rec) { const x = takeFromHevy(hr); rmap[hr.id] = { u: hr.updated_at, oh: hashR(x || ogR), from: 'hevy' }; continue }   // first sight: Hevy's copy
        const hevyChanged = rec.u !== hr.updated_at
        const ogChanged = !!rec.oh && hashR(ogR) !== rec.oh
        if (!ogChanged) {
          // openGym's copied ladders on a Hevy routine: put the entries back as Hevy has them, once per Hevy version.
          if (rec.fixed !== hr.updated_at && (ogR.ex || []).some((e, i, ex) => copiedPyramid(ex, i))) {
            const ex = ogR.ex || []
            for (const [i, e] of ex.entries()) if (copiedPyramid(ex, i)) { e.pyramid = []; delete e.pyramidRest }   // [] = no ladder; openGym keeps a field a write leaves out
            ogR._ts = Date.now()
            ogDirty = true
            rmap[hr.id] = rec = { ...rec, fixed: hr.updated_at }
          }
          const p = plainById.get(hr.id), q = richById.get(hr.id)
          // Hevy changed, or an untouched old (flattened) import: take Hevy's, set by set.
          const upgrade = !hevyChanged && p && q && hashR(p) === hashR(ogR) && hashR(q) !== hashR(ogR)
          if (hevyChanged || upgrade) {
            const before = hashR(ogR)
            const x = takeFromHevy(hr) || ogR
            if (hashR(x) !== before) R.routines.updated++
            rmap[hr.id] = { ...rec, u: hr.updated_at, oh: hashR(x) }
          }
          continue
        }
        if (!opt.push) {                               // one-way: Hevy's edits still come in
          if (hevyChanged) { const x = takeFromHevy(hr) || ogR; R.routines.updated++; rmap[hr.id] = { ...rec, u: hr.updated_at, oh: hashR(x) } }
          continue
        }
        if (!hevyChanged) {                            // edited in openGym only
          resolver.previewNew.clear()
          await ogRoutineToHevy(ogR, S, resolver, { forPut: true, preview: true })
          const pid = `ur:${hr.id}`
          const c = ask(pid, { kind: 'ur', auto: 's', sig: hashR(ogR), title: ogR.name, from: rec.from,
            lines: [...diffR(S, rec.oh, hashR(ogR)), ...lostInHevy(ogR), ...creates()] })
          if (c === 'k') { rmap[hr.id] = { ...rec, oh: hashR(ogR) }; afterSave.push(pid) }
          else if (c === 's') await pushRoutine(hr, ogR, rec, pid)
          continue
        }
        // edited on both sides
        const pid = `cr:${hr.id}`
        const hevyHash = richById.get(hr.id) ? hashR(richById.get(hr.id)) : rec.oh
        const c = ask(pid, { kind: 'cr', auto: hevyTime(hr) >= ogTime(ogR) ? 'h' : 'o', sig: `${hashR(ogR)}|${hr.updated_at}`, title: ogR.name, from: rec.from,
          lines: [...diffR(S, rec.oh, hashR(ogR)).map(l => `openGym: ${l}`), ...diffR(S, rec.oh, hevyHash).map(l => `Hevy: ${l}`)] })
        if (c === 'h') {
          const x = takeFromHevy(hr) || ogR
          R.routines.updated++
          rmap[hr.id] = { ...rec, u: hr.updated_at, oh: hashR(x) }
          afterSave.push(pid)
        } else if (c === 'o') await pushRoutine(hr, ogR, rec, pid)
      }
      // Hevy routines that are gone from Hevy: remove their openGym copy.
      if (opt.deletes && hevyRoutines.length) {
        const live = new Set([...hevyRoutines.map(r => r.id), ...createdInHevy])
        const before = S.routines.length
        S.routines = S.routines.filter(r => !(r?.hevyId && rmap[r.hevyId] && !live.has(r.hevyId)))
        for (const hid of Object.keys(rmap)) {
          if (live.has(hid)) continue
          const { day, dayOg } = rmap[hid]
          if (day && dayOg && S.dayPlan?.[day] === dayOg) { delete S.dayPlan[day]; ogDirty = true }   // its plan day goes too
          delete rmap[hid]
        }
        if (S.routines.length !== before) { R.routines.deleted += before - S.routines.length; ogDirty = true }
      }
      // A Hevy routine with a date in its title ("Push Dec 16") goes on that day in openGym's plan.
      if (opt.plan && planDatedRoutines(S, hevyRoutines, rmap, R)) ogDirty = true
      // Routines made in openGym: create them in Hevy, once you say so.
      if (opt.push) {
        for (const r of S.routines) {
          if (!r || r.hevyId || !(r.ex || []).length) continue
          const pid = `nr:${r.id}`
          if (st.skipped[pid] === hashR(r)) continue
          resolver.previewNew.clear()
          const preview = await ogRoutineToHevy(r, S, resolver, { preview: true })
          const c = ask(pid, { kind: 'nr', auto: 's', sig: hashR(r), title: r.name, from: 'og',
            lines: [`${preview.routine.exercises.length} exercises`, ...lostInHevy(r), ...creates()] })
          if (c === 'n') { st.skipped[pid] = hashR(r); done(pid); continue }
          if (c !== 's') continue
          const body = await ogRoutineToHevy(r, S, resolver)
          const res = await write('POST', '/v1/routines', body)
          if (opt.dry) continue
          const made = first(res?.routine)
          if (!made?.id) throw new HevyError(`Hevy did not return the new routine "${r.name}"`)
          r.hevyId = made.id
          createdInHevy.add(made.id)
          ogDirty = true
          rmap[made.id] = st.rmap[made.id] = { u: made.updated_at || new Date().toISOString(), oh: hashR(r), og: r.id, from: 'og' }
          done(pid)
          toHevy.routines++
        }
      }
    }
    const routineByHevyId = new Map(S.routines.filter(r => r?.hevyId).map(r => [r.hevyId, r]))

    // ---- workouts: Hevy → openGym ----------------------------------------
    for (const w of hevyWorkouts) {
      if (opt.backfill && String(w.start_time) < opt.backfill) continue
      const m = mapping[w.id]
      if (m && m.u === w.updated_at) { delete st.heldHevy[w.id]; continue }   // nothing new (incl. our own pushes)
      const ow = hevyToOg(S, w, st.templates, routineByHevyId)
      if (!ow) continue
      const title = `${ow.d} ${ow.name}`
      if (m) {
        const cur = S.workouts.find(x => x?.id === m.og)
        if (!cur) { m.u = w.updated_at; continue }                  // deleted in openGym: handled below
        const ogChanged = !!m.oh && hashW(cur) !== m.oh
        if (ogChanged && opt.push) {                                // edited on both sides
          const pid = `cw:${w.id}`
          const c = ask(pid, { kind: 'cw', auto: ogTime(cur) > hevyTime(w) ? 'o' : 'h', sig: `${hashW(cur)}|${w.updated_at}`, title: `${cur.d} ${cur.name}`, from: m.from,
            lines: [...diffW(S, m.oh, hashW(cur)).map(l => `openGym: ${l}`), ...diffW(S, m.oh, hashW({ ...ow, id: cur.id })).map(l => `Hevy: ${l}`)] })
          if (!c) { st.heldHevy[w.id] = w; conflicted.add(w.id); continue }   // nothing moves until you answer
          if (c === 'o') { st.heldHevy[w.id] = w; sendAnyway.add(w.id); continue }   // sent below
          afterSave.push(pid)
        }
        const next = { ...ow, id: cur.id, prs: cur.prs || [], ...(cur.media ? { media: cur.media } : {}), ...(cur.bw != null ? { bw: cur.bw } : {}) }
        if (hashW(next) !== hashW(cur)) { Object.assign(cur, next); seedWeights(S, cur); R.updated.push(title); ogDirty = true }
        mapping[w.id] = { ...m, og: cur.id, u: w.updated_at, oh: hashW(cur) }
        afterSave.push(`held:${w.id}`)
        continue
      }
      // Not linked yet: the same session may already be in openGym (the one-time import, or a
      // workout this sync pushed whose link was lost). Take it over instead of copying it.
      const same = S.workouts.find(x => x?.id === ow.id)
        || S.workouts.find(x => x?.d === ow.d && Math.abs((x.start || 0) - ow.start) < 120000)
      if (same && !Object.values(mapping).some(v => v.og === same.id)) {
        if (hashW({ ...ow, id: same.id }) !== hashW(same)) { Object.assign(same, { ...ow, id: same.id, prs: same.prs || [] }); R.updated.push(title); ogDirty = true }
        mapping[w.id] = { og: same.id, u: w.updated_at, oh: hashW(same), from: 'hevy' }
        continue
      }
      S.workouts.push(ow)
      seedWeights(S, ow)
      mapping[w.id] = { og: ow.id, u: w.updated_at, oh: hashW(ow), from: 'hevy' }
      R.added.push(title)
      ogDirty = true
    }
    if (opt.deletes) {
      for (const hid of deleted) {
        const m = mapping[hid]
        if (!m) continue
        const i = S.workouts.findIndex(x => x?.id === m.og)
        if (i >= 0) { R.deleted.push(`${S.workouts[i].d} ${S.workouts[i].name}`); S.workouts.splice(i, 1); ogDirty = true }
        delete mapping[hid]
      }
    }

    // ---- workouts: openGym → Hevy ----------------------------------------
    if (opt.push) {
      const linked = new Map(Object.entries(mapping).map(([hid, m]) => [m.og, hid]))
      for (const w of S.workouts) {
        if (!w?.id || !w.start) continue
        const hid = linked.get(w.id)
        if (hid) {
          if (conflicted.has(hid)) continue
          const m = mapping[hid]
          if (!m.oh) { m.oh = hashW(w); continue }                  // linked before two-way: start tracking
          if (hashW(w) === m.oh) continue
          resolver.previewNew.clear()
          if (!(await ogWorkoutToHevy(w, S, resolver, { preview: true }))) { m.oh = hashW(w); continue }
          let pid = `cw:${hid}`
          if (!sendAnyway.has(hid)) {                               // edited in openGym only
            pid = `uw:${hid}`
            const c = ask(pid, { kind: 'uw', auto: 's', sig: hashW(w), title: `${w.d} ${w.name}`, from: m.from, lines: [...diffW(S, m.oh, hashW(w)), ...creates()] })
            if (c === 'k') { m.oh = hashW(w); afterSave.push(pid); continue }
            if (c !== 's') continue
          }
          const res = await write('PUT', `/v1/workouts/${hid}`, await ogWorkoutToHevy(w, S, resolver))
          if (opt.dry) continue
          const u = first(res?.workout ?? res)?.updated_at || (await hevy('GET', `/v1/workouts/${hid}`, key))?.updated_at || new Date().toISOString()
          mapping[hid] = st.mapping[hid] = { ...m, og: w.id, u, oh: hashW(w) }
          delete st.heldHevy[hid]
          done(pid)
          toHevy.pushedUpdates.push(`${w.d} ${w.name}`)
          continue
        }
        // Not in Hevy yet: only workouts from PUSH_SINCE on, finished, with sets done.
        if (new Date(w.start).toISOString() < st.pushSince) continue
        if (!(w.end > w.start)) continue
        const pid = `nw:${w.id}`
        if (st.skipped[pid] === hashW(w)) continue
        resolver.previewNew.clear()
        if (!(await ogWorkoutToHevy(w, S, resolver, { preview: true }))) continue
        const c = ask(pid, { kind: 'nw', auto: 's', sig: hashW(w), title: `${w.d} ${w.name}`, from: 'og',
          lines: [...(w.entries || []).filter(e => (e.sets || []).some(s => s.done !== false))
            .map(e => `${exName(S, e.id)}: ${e.sets.filter(s => s.done !== false).map(s => fmtSet([s.w, s.r, s.sec, s.min, s.speed])).join(', ')}`), ...creates()] })
        if (c === 'n') { st.skipped[pid] = hashW(w); done(pid); continue }
        if (c !== 's') continue
        const res = await write('POST', '/v1/workouts', await ogWorkoutToHevy(w, S, resolver))
        if (opt.dry) continue
        const made = first(res?.workout ?? res)
        if (!made?.id) throw new HevyError(`Hevy did not return the new workout "${w.name}"`)
        mapping[made.id] = st.mapping[made.id] = { og: w.id, u: made.updated_at || new Date().toISOString(), oh: hashW(w), from: 'og' }
        done(pid)
        toHevy.pushed.push(`${w.d} ${w.name}`)
      }
      // Linked workouts deleted in openGym: Hevy can't delete, so say so once.
      for (const [hid, m] of Object.entries(mapping)) {
        if (m.gone || S.workouts.some(x => x?.id === m.og)) continue
        m.gone = true
        const hw = latest.get(hid)
        R.notes.push(`workout ${hw ? `"${hw.title}" ` : ''}was deleted in openGym; delete it in Hevy by hand`)
      }
    }

    if (ogDirty) {
      S.workouts.sort((a, b) => (a.d === b.d ? (a.start || 0) - (b.start || 0) : a.d < b.d ? -1 : 1))
      const r = await og.putData(S, doc.rev ?? 0)
      if (r.status === 409) { log(`openGym changed during the sync (attempt ${attempt}), retrying`); await sleep(500 * attempt); continue }
      if (r.status !== 200) throw new OpenGymError(`openGym PUT /api/data → HTTP ${r.status}: ${r.text.slice(0, 200)}`)
    }
    for (const pid of afterSave) { if (pid.startsWith('held:')) delete st.heldHevy[pid.slice(5)]; else done(pid) }
    // Questions no longer needed (the item went back to how it was, or is gone): drop them.
    if (opt.push) for (const pid of Object.keys(st.pending)) if (!seen.has(pid)) { if (st.pending[pid].msg) stale.push(st.pending[pid].msg); done(pid) }
    st.mapping = mapping
    st.rmap = rmap
    // Names for the web site (it never calls Hevy or openGym), keyed by Hevy id.
    st.names = { w: {}, r: {} }
    for (const [hid, m] of Object.entries(mapping)) {
      const w = S.workouts.find(x => x?.id === m.og)
      if (w) st.names.w[hid] = { t: w.name || '', d: w.d || '' }
    }
    for (const hid of Object.keys(rmap)) {
      const r = S.routines.find(x => x?.hevyId === hid) || S.routines.find(x => x?.id === rmap[hid].og)
      if (r) st.names.r[hid] = r.name || ''
    }
    st.v = STATE_VERSION
    st.lastSince = new Date(Date.parse(runStarted) - 10 * 60000).toISOString()
    st.lastRun = runStarted
    Object.assign(R, { pushed: toHevy.pushed, pushedUpdates: toHevy.pushedUpdates, notes: [...toHevy.notes, ...R.notes], hevyEvents: events.length })
    R.routines.pushed = toHevy.routines
    R.dryRun = [...dryRun]
    R.waiting = Object.values(st.pending).filter(p => !st.answers[p.k]).length
    R.stale = stale
    R.changed = ogDirty || toHevy.pushed.length + toHevy.pushedUpdates.length + toHevy.routines > 0
    st.lastReport = R
    store.write(st)
    return R
  }
  throw new OpenGymError('openGym kept changing during the sync (4 conflicts). Will try again next run.')
}

// ----------------------------------------------------------- read-only check --
// `node src/main.mjs check`: GET requests only. Compares what Hevy really returns with what the
// sync reads, and prints shapes and counts (no workout content). Throws on the first mismatch.
export async function checkHevy(key, log = console.log) {
  const problems = []
  const expect = (ok, msg) => { log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) problems.push(msg) }
  const isTime = v => typeof v === 'string' && !Number.isNaN(Date.parse(v))
  const keys = o => (o && typeof o === 'object' ? Object.keys(o).sort().join(',') : typeof o)

  const tp = await hevy('GET', '/v1/exercise_templates', key, { params: { page: 1, pageSize: 100 } })
  expect(Array.isArray(tp?.exercise_templates) && Number.isInteger(tp.page_count), `exercise_templates page: ${keys(tp)}`)
  const tpl = await hevyPages('/v1/exercise_templates', key, 'exercise_templates', 100)
  const customs = tpl.filter(t => t.is_custom)
  expect(tpl.every(t => typeof t.id === 'string' && t.title && t.type), `${tpl.length} templates, all with string id, title, type (${customs.length} custom)`)
  log(`     id formats: ${[...new Set(tpl.map(t => (/^[0-9A-F]{8}$/.test(t.id) ? 'hex8' : /^[0-9a-f-]{36}$/.test(t.id) ? 'uuid' : 'other')))].join(', ')}; types: ${[...new Set(tpl.map(t => t.type))].join(', ')}`)
  const unknown = Object.keys(HEVY_ID_MAP).filter(id => !tpl.some(t => t.id === id)).length
  log(`     openGym's Hevy id table: ${Object.keys(HEVY_ID_MAP).length - unknown} of ${Object.keys(HEVY_ID_MAP).length} ids found in your Hevy`)

  const rp = await hevy('GET', '/v1/routines', key, { params: { page: 1, pageSize: 10 } })
  expect(Array.isArray(rp?.routines), `routines page: ${keys(rp)}`)
  const r0 = rp?.routines?.[0]
  if (r0) {
    expect(typeof r0.id === 'string' && isTime(r0.updated_at), `routine fields: ${keys(r0)}`)
    const one = await hevy('GET', `/v1/routines/${r0.id}`, key)
    expect(one?.routine?.id === r0.id && one.routine.updated_at === r0.updated_at, 'GET /v1/routines/{id} → { routine: {…} } with the same updated_at as the list')
    const s0 = r0.exercises?.[0]?.sets?.[0]
    if (s0) log(`     routine set fields: ${keys(s0)}`)
  } else log('     (no routines in Hevy to look at)')

  const ep = await hevy('GET', '/v1/workouts/events', key, { params: { page: 1, pageSize: 10, since: new Date(Date.now() - 60 * DAY).toISOString() } })
  expect(Array.isArray(ep?.events), `workouts/events page: ${keys(ep)}`)
  const types = [...new Set((ep?.events || []).map(e => e.type))]
  expect(types.every(t => t === 'updated' || t === 'deleted'), `event types: ${types.join(', ') || '(none in 60 days)'}`)
  const up = (ep?.events || []).find(e => e.type === 'updated')
  if (up) {
    const w = up.workout
    expect(typeof w?.id === 'string' && isTime(w.updated_at) && isTime(w.start_time), `updated event workout fields: ${keys(w)}`)
    const one = await hevy('GET', `/v1/workouts/${w.id}`, key)
    expect(one?.id === w.id && one.updated_at === w.updated_at, 'GET /v1/workouts/{id} is the bare workout, same updated_at as the feed')
    const ex = w.exercises?.[0]
    if (ex) { log(`     exercise fields: ${keys(ex)}`); log(`     set fields: ${keys(ex.sets?.[0])}`) }
    expect((w.exercises || []).every(e => tpl.some(t => t.id === e.exercise_template_id)), 'every exercise in that workout is in the template list')
  }
  const del = (ep?.events || []).find(e => e.type === 'deleted')
  if (del) expect(typeof del.id === 'string' && isTime(del.deleted_at), `deleted event fields: ${keys(del)}`)

  const past = await hevy('GET', '/v1/routines', key, { params: { page: 9999, pageSize: 10 } })
  expect(past == null || (Array.isArray(past.routines) && !past.routines.length), `a page past the end → ${past == null ? '404 (handled)' : 'empty list'}`)
  if (problems.length) throw new HevyError(`${problems.length} check(s) failed:\n- ${problems.join('\n- ')}`)
  log('All read-only checks passed. Nothing was written to Hevy.')
}
