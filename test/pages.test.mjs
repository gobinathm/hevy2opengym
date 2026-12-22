// The static demo for GitHub Pages (scripts/export-demo.mjs): every page is there, every link
// resolves under the base path, and nothing points at a server that isn't there.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

test('static demo export', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'h2o-pages-')), 'site')
  execFileSync(process.execPath, ['scripts/export-demo.mjs', out, '/hevy2opengym/'], {
    env: { ...process.env, HEVY_API_KEY: 'real-key-must-not-leak', WEB_PASSWORD: 'pw' } })
  for (const p of ['', 'workouts', 'routines', 'questions', 'exercises', 'history', 'settings', 'setup']) {
    const html = fs.readFileSync(path.join(out, p, 'index.html'), 'utf8')
    assert.match(html, /Demo: made-up data/)
    assert.doesNotMatch(html, /name="csrf"|method="post"|real-key-must-not-leak|set by environment/, `${p || 'dashboard'}: static and clean`)
    for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (/^https:\/\//.test(url)) continue
      assert.ok(url.startsWith('/hevy2opengym/'), `${p}: ${url} is under the base path`)
      const f = path.join(out, url.slice('/hevy2opengym/'.length))
      assert.ok(fs.existsSync(url.endsWith('/') ? path.join(f, 'index.html') : f), `${p}: ${url} exists`)
    }
  }
  const q = fs.readFileSync(path.join(out, 'questions/index.html'), 'utf8')
  assert.equal([...q.matchAll(/data-demo="\/questions\/\w+"/g)].length, 2, 'two questions to answer')
})
