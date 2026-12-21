// DEMO=true: the web site on made-up data, for a public demo. Nothing is read from or sent to
// Hevy, openGym or Telegram, and nothing is written to disk; every change lives in memory until restart.
import { answerQuestion } from '../sync.mjs'

const day = n => new Date(Date.now() - n * 86400000)
const iso = n => day(n).toISOString()
const d = n => iso(n).slice(0, 10)

export function demoState() {
  const W = [
    ['Push A', 1, 'hevy'], ['Back + Shoulder Detail', 2, 'og'], ['Legs: Squat Focus', 3, 'hevy'], ['Push B', 5, 'hevy'],
    ['20 Heel Touches per side', 5, 'og'], ['Pull A', 6, 'hevy'], ['Legs: Hinge Focus', 8, 'hevy'], ['Zone 2 Row', 9, 'og'],
  ]
  const R = [['Push A', 'hevy'], ['Push B', 'hevy'], ['Pull A', 'hevy'], ['Legs: Squat Focus', 'hevy'], ['Mobility 15', 'og']]
  const st = {
    token: 'demo', v: 2, mapping: {}, rmap: {}, names: { w: {}, r: {} }, pending: {}, answers: {}, nextKey: 3,
    lastRun: iso(0.01), lastError: null,
    lastReport: { added: ['Push A'], updated: [], deleted: [], pushed: ['Back + Shoulder Detail'], pushedUpdates: [], notes: [], routines: { added: 0, updated: 1, deleted: 0, planned: [], pushed: 0 } },
    templates: [
      { id: 'D04AC939', title: 'Squat (Barbell)' }, { id: '79D0BB3A', title: 'Bench Press (Barbell)' }, { id: 'C6272009', title: 'Deadlift (Barbell)' },
      { id: '7B8D84E8', title: 'Lateral Raise (Dumbbell)' }, { id: 'demo-gbw', title: 'Glute Bridge Walk' }, { id: 'demo-ht', title: 'Alternate Heel Touchers' },
    ],
    exMap: { '0043': 'D04AC939', '0025': '79D0BB3A', '0032': 'C6272009', '0334': '7B8D84E8', 'og-gbw': 'demo-gbw', 'og-ht': 'demo-ht' },
    createdEx: { 'og-gbw': 'Glute Bridge Walk', 'og-ht': 'Alternate Heel Touchers' },
  }
  W.forEach(([t, ago, from], i) => { const hid = `demo-w${i}`; st.mapping[hid] = { og: `og-w${i}`, u: iso(ago), from }; st.names.w[hid] = { t, d: d(ago) } })
  R.forEach(([t, from], i) => { const hid = `demo-r${i}`; st.rmap[hid] = { u: iso(10 + i), from }; st.names.r[hid] = t })
  st.pending['nw:og-new'] = { k: '1', kind: 'nw', sig: 'a', title: `${d(0)} 50 Glute Bridges + 50 Sit-Ups`, from: 'og', at: iso(0.02),
    lines: ['sit up: BW×10, BW×10, BW×10', 'glute bridge walk: BW×10, BW×10, BW×10'] }
  st.pending['ur:demo-r1'] = { k: '2', kind: 'ur', sig: 'b', title: 'Push B', from: 'hevy', at: iso(0.5),
    lines: ['Bench Press (Barbell): 3×8 @ 80 → 3×8 @ 82.5', 'kept only in openGym: tempo'] }
  st.history = Array.from({ length: 10 }, (_, i) => ({
    at: iso(i * 0.0208 + 0.01), ok: i !== 6,
    text: i === 6 ? 'openGym did not answer (timeout). Will try again next run.' : `sync: from Hevy +${i % 3 ? 0 : 1} ~0 -0 | to Hevy +${i === 2 ? 1 : 0} ~0`,
  }))
  return st
}

export function demoStore(st = demoState()) {
  return { read: () => structuredClone(st), write: s => { Object.keys(st).forEach(k => delete st[k]); Object.assign(st, structuredClone(s)) } }
}

export function demoActions(store, overrides) {
  const ran = text => { const st = store.read(); st.lastRun = new Date().toISOString(); st.history = [{ at: st.lastRun, ok: true, text }, ...st.history].slice(0, 100); store.write(st) }
  const no = () => { throw new Error('Demo: nothing is checked or saved here. On your own server this connects for real.') }
  return {
    async syncNow() { ran('sync: from Hevy +0 ~0 -0 | to Hevy +0 ~0 (demo)'); return { ok: true } },
    async answer(key, choice) {
      const st = store.read()
      const p = answerQuestion(st, key, choice)
      delete st.pending[Object.keys(st.pending).find(k => st.pending[k].k === p.k)]
      store.write(st)
      ran(`sync: ${p.label.toLowerCase()} "${p.title}" (demo)`)
      return p
    },
    setHevyKey: no, pair: no, setTelegram: no,
    saveSettings(body) {
      for (const k of ['SYNC_ROUTINES', 'PLAN_DATED_ROUTINES', 'SYNC_DELETES', 'SYNC_INTERVAL_MINUTES', 'PUSH_TO_HEVY', 'HEVY_WRITES', 'DRY_RUN']) if (k in body) overrides[k] = String(body[k])
      return {}
    },
  }
}
