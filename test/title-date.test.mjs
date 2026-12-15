// Dates in Hevy routine titles → openGym plan days. Run: node --test test/title-date.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { titleDate } from '../src/sync.mjs'

const today = '2026-12-15'

test('month day', () => {
  assert.equal(titleDate('Dec 16', today), '2026-12-16')
  assert.equal(titleDate('Push Day Dec 16', today), '2026-12-16')
  assert.equal(titleDate('December 16 – Legs', today), '2026-12-16')
  assert.equal(titleDate('Tue Dec 16 Pull', today), '2026-12-16')
  assert.equal(titleDate('dec 16th', today), '2026-12-16')
  assert.equal(titleDate('Sept 3', today), '2026-09-03')
})

test('day month', () => {
  assert.equal(titleDate('16 Dec', today), '2026-12-16')
  assert.equal(titleDate('Legs · 16 December', today), '2026-12-16')
  assert.equal(titleDate('2nd Jan upper', today), '2027-01-02')
})

test('ISO and explicit years', () => {
  assert.equal(titleDate('2027-03-01 Deload', today), '2027-03-01')
  assert.equal(titleDate('Dec 16, 2027', today), '2027-12-16')
  assert.equal(titleDate('16 Dec 2025', today), '2025-12-16')
})

test('no year: the date nearest today', () => {
  assert.equal(titleDate('Jan 3', today), '2027-01-03')          // next month, not 11 months ago
  assert.equal(titleDate('Dec 30', '2027-01-04'), '2026-12-30')   // last week, not next December
  assert.equal(titleDate('Jun 10', today), '2027-06-10')          // 177 days ahead beats 188 days ago
})

test('not a date', () => {
  for (const t of ['Push Day', '5x5 Strength', 'Feb 30', 'Upper A', 'Mayhem 10', 'Decline 12', '2026-13-01'])
    assert.equal(titleDate(t, today), null, t)
})
