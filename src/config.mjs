// Settings, read on every use: built-in defaults < $DATA_DIR/settings.json (saved from the web
// site) < the container's environment. An environment variable always wins.
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULTS = { DATA_DIR: '/data', OPENGYM_URL: 'http://opengym-api:3000', SYNC_INTERVAL_MINUTES: '30', WEB_PORT: '8080' }
// Settings that let the sync write to Hevy: read-only on a site without WEB_PASSWORD.
export const WRITE_KEYS = ['PUSH_TO_HEVY', 'HEVY_WRITES', 'DRY_RUN']
// Never shown back in a page or a log.
export const SECRET_KEYS = ['HEVY_API_KEY', 'TELEGRAM_BOT_TOKEN', 'WEB_PASSWORD']

const dataDir = processEnv => processEnv.DATA_DIR || DEFAULTS.DATA_DIR
const file = processEnv => path.join(dataDir(processEnv), 'settings.json')

function saved(processEnv) {
  try { return JSON.parse(fs.readFileSync(file(processEnv), 'utf8')) } catch { return {} }
}

export function loadConfig(processEnv = process.env) {
  const { DATA_DIR, ...rest } = saved(processEnv)        // the data folder can't move itself
  const set = Object.fromEntries(Object.entries(processEnv).filter(([, v]) => v != null && v !== ''))   // compose's ${X:-} is "": not set
  return { ...DEFAULTS, ...rest, ...set, DATA_DIR: dataDir(processEnv) }
}

export const fromEnv = (key, processEnv = process.env) => processEnv[key] != null && processEnv[key] !== ''

export function saveSettings(patch, processEnv = process.env) {
  const cur = saved(processEnv)
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'DATA_DIR' || fromEnv(k, processEnv)) continue
    if (v == null || v === '') delete cur[k]; else cur[k] = String(v)
  }
  fs.mkdirSync(dataDir(processEnv), { recursive: true })
  const f = file(processEnv)
  fs.writeFileSync(f + '.tmp', JSON.stringify(cur, null, 2), { mode: 0o600 })
  fs.renameSync(f + '.tmp', f)
  return loadConfig(processEnv)
}

export const setupComplete = (cfg, state) => !!(cfg.HEVY_API_KEY && state?.token)
