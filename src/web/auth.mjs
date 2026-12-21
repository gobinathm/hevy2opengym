// Sign-in and form tokens for the web site. One cookie, "h2o": <session id>.<1 if signed in>.<HMAC>.
// The HMAC key is 32 random bytes in $DATA_DIR/web.secret, made on first start.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function loadSecret(dataDir) {
  const f = path.join(dataDir, 'web.secret')
  try { return fs.readFileSync(f) } catch {}
  fs.mkdirSync(dataDir, { recursive: true })
  const s = crypto.randomBytes(32)
  fs.writeFileSync(f, s, { mode: 0o600 })
  return s
}

const mac = (secret, s) => crypto.createHmac('sha256', secret).update(s).digest('base64url')
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))

export function sessionCookie(secret, sid = crypto.randomBytes(16).toString('base64url'), signedIn = false) {
  const v = `${sid}.${signedIn ? 1 : 0}`
  return `${v}.${mac(secret, v)}`
}

// → { sid, signedIn } or null when missing or forged.
export function checkCookie(header, secret) {
  const v = (header || '').split(/;\s*/).find(c => c.startsWith('h2o='))?.slice(4)
  const [sid, flag, sig] = (v || '').split('.')
  if (!sid || !sig || !same(sig, mac(secret, `${sid}.${flag}`))) return null
  return { sid, signedIn: flag === '1' }
}

export const csrfFor = (secret, sid) => mac(secret, 'csrf:' + sid)
export const checkCsrf = (secret, sid, token) => !!token && same(String(token), csrfFor(secret, sid))
export const checkPassword = (given, want) => {
  const a = crypto.createHash('sha256').update(String(given)).digest(), b = crypto.createHash('sha256').update(String(want)).digest()
  return crypto.timingSafeEqual(a, b)
}
