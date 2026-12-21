// Config: defaults < $DATA_DIR/settings.json < environment, read on every use.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, fromEnv, saveSettings, setupComplete } from '../src/config.mjs'

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'h2o-cfg-'))

test('env wins', () => {
  const DATA_DIR = dir()
  fs.writeFileSync(path.join(DATA_DIR, 'settings.json'), JSON.stringify({ DRY_RUN: 'false' }))
  const env = { DATA_DIR, DRY_RUN: 'true' }
  assert.equal(loadConfig(env).DRY_RUN, 'true')
  assert.equal(fromEnv('DRY_RUN', env), true)
  saveSettings({ DRY_RUN: 'false' }, env)
  assert.equal(loadConfig(env).DRY_RUN, 'true')
})

test('saved applies', () => {
  const env = { DATA_DIR: dir() }
  saveSettings({ HEVY_API_KEY: 'k' }, env)
  assert.equal(loadConfig(env).HEVY_API_KEY, 'k')
  assert.equal(fs.statSync(path.join(env.DATA_DIR, 'settings.json')).mode & 0o777, 0o600)
})

test('defaults', () => {
  const c = loadConfig({ DATA_DIR: dir() })
  assert.equal(c.WEB_PORT, '8080')
  assert.equal(c.OPENGYM_URL, 'http://opengym-api:3000')
  assert.equal(c.SYNC_INTERVAL_MINUTES, '30')
})

test('setupComplete', () => {
  assert.equal(setupComplete({ HEVY_API_KEY: 'k' }, {}), false)
  assert.equal(setupComplete({ HEVY_API_KEY: 'k' }, { token: 't' }), true)
  assert.equal(setupComplete({}, { token: 't' }), false)
})

test('empty env does not hide a saved value', () => {
  const env = { DATA_DIR: dir(), TELEGRAM_BOT_TOKEN: '' }
  saveSettings({ TELEGRAM_BOT_TOKEN: 't' }, env)
  assert.equal(loadConfig(env).TELEGRAM_BOT_TOKEN, 't')
})
