// The web site: plain node:http, server-rendered pages. Started by src/main.mjs when WEB_UI=true.
//   startWeb({ cfg, store, actions, demo }) → http.Server
//   cfg()     current settings (src/config.mjs)
//   store     { read(), write(st) } (in memory for the demo)
//   actions   { syncNow, answer, setHevyKey, pair, setTelegram, saveSettings } (src/main.mjs or src/web/demo.mjs)
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSecret, sessionCookie, checkCookie, csrfFor, checkCsrf, checkPassword } from './auth.mjs'
import { layout, esc, form, button } from './html.mjs'
import * as pages from './pages.mjs'
import { setupComplete } from '../config.mjs'

const CSS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../dist/site.css')

const readBody = req => new Promise((resolve, reject) => {
  let raw = ''
  req.on('data', c => { raw += c; if (raw.length > 64 * 1024) { reject(new Error('too big')); req.destroy() } })
  req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(raw))))
  req.on('error', reject)
})

export function startWeb({ cfg, store, actions, demo = false, log = () => {} }) {
  const secret = demo ? Buffer.from('demo-not-secret-demo-not-secret!') : loadSecret(cfg().DATA_DIR)
  const css = (() => { try { return fs.readFileSync(CSS) } catch { return '' } })()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const https = req.headers['x-forwarded-proto'] === 'https'
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(body) }
    const go = (to, cookie) => send(303, '', { location: to, ...(cookie ? { 'set-cookie': cookie } : {}) })
    const setCookie = v => `h2o=${v}; Path=/; HttpOnly; SameSite=Lax${https ? '; Secure' : ''}; Max-Age=${60 * 60 * 24 * 90}`
    try {
      if (url.pathname === '/site.css') { res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'max-age=3600' }); return res.end(css) }

      const c = cfg()
      const pw = demo ? '' : c.WEB_PASSWORD || ''
      let sess = checkCookie(req.headers.cookie, secret), fresh = null
      if (!sess) { sess = { sid: undefined, signedIn: false }; fresh = sessionCookie(secret); sess.sid = fresh.split('.')[0] }
      const cookieHeader = fresh ? { 'set-cookie': setCookie(fresh) } : {}
      const csrf = csrfFor(secret, sess.sid)
      const signedIn = !pw || sess.signedIn
      const st = store.read()
      const open = Object.values(st.pending || {}).filter(p => !st.answers?.[p.k]).length
      const frame = (title, body, extra = {}) => layout({ title, body, path: url.pathname, open, demo, csrf, signOut: !!pw, ...extra })
      const page = (title, body, status = 200, extra) => send(status, frame(title, body, { flash: url.searchParams.get('m') || '', ...extra }), cookieHeader)
      const ctx = { st, cfg: c, csrf, demo, locked: !pw, flash: url.searchParams.get('m') || '' }

      let body = {}
      if (req.method === 'POST') {
        body = await readBody(req)
        if (!checkCsrf(secret, sess.sid, body.csrf)) return send(403, frame('Not allowed', '<p>This form expired. Go back, reload the page and try again.</p>'), cookieHeader)
      }

      // Sign-in
      if (url.pathname === '/login') {
        if (!pw) return go('/')
        if (req.method === 'POST') {
          if (!checkPassword(body.password || '', pw)) return send(401, frame('Sign in', pages.login(ctx, 'Wrong password.'), { nav: false, signOut: false }), cookieHeader)
          return go('/', setCookie(sessionCookie(secret, sess.sid, true)))
        }
        return send(200, frame('Sign in', pages.login(ctx), { nav: false, signOut: false }), cookieHeader)
      }
      if (!signedIn) return go('/login', fresh ? setCookie(fresh) : undefined)
      if (url.pathname === '/logout' && req.method === 'POST') return go('/login', setCookie(sessionCookie(secret)))

      const flashTo = (to, msg) => go(`${to}?m=${encodeURIComponent(msg)}`)
      const act = async (fn, to, okMsg) => {
        try { const r = await fn(); return flashTo(to, typeof okMsg === 'function' ? okMsg(r) : okMsg) } catch (e) { return flashTo(to, e.message) }
      }

      // Setup and settings. Once set up, a site without a password can't re-pair openGym or swap the
      // Hevy key: either would let someone else's workouts become (permanent) Hevy writes.
      const keysLocked = !pw && !demo && setupComplete(c, st)
      const KEYS_MSG = 'Set WEB_PASSWORD to re-pair openGym or change the Hevy key here, or do it with environment variables and pair CODE.'
      if (keysLocked && req.method === 'POST' && (url.pathname === '/setup/hevy' || url.pathname === '/setup/opengym' || String(body.HEVY_API_KEY || '').trim() || body.OPENGYM_URL))
        return send(403, frame('Not allowed', `<p>${esc(KEYS_MSG)}</p>`), cookieHeader)
      ctx.keysLocked = keysLocked
      if (url.pathname === '/setup' && req.method === 'GET') return page('Setup', pages.setup(ctx))
      if (url.pathname === '/setup/hevy' && req.method === 'POST')
        return act(() => actions.setHevyKey(body.HEVY_API_KEY || ''), '/setup', 'Hevy API key works and is saved.')
      if (url.pathname === '/setup/opengym' && req.method === 'POST')
        return act(() => actions.pair(body.OPENGYM_URL || '', body.code || ''), '/setup', r => `Paired with openGym${r?.name ? ' as ' + r.name : ''}.`)
      if (url.pathname === '/setup/telegram' && req.method === 'POST')
        return act(() => actions.setTelegram(body.TELEGRAM_BOT_TOKEN || '', body.TELEGRAM_CHAT_ID || ''), '/setup', 'Telegram test message sent and saved.')
      if (url.pathname === '/settings' && req.method === 'POST') {
        const r = actions.saveSettings(body, { locked: !pw })
        if (r.refused) return send(403, frame('Not allowed', `<p>${esc(r.refused)}</p>`), cookieHeader)
        return flashTo(body.back === 'setup' ? '/setup' : '/settings', 'Saved.')
      }
      if (url.pathname === '/settings') return page('Settings', pages.settings(ctx))

      if (!setupComplete(c, st)) return go('/setup')

      if (url.pathname === '/sync' && req.method === 'POST') return act(() => actions.syncNow(), '/', r => r?.ok === false ? `Sync failed: ${r.error}` : 'Synced.')
      const qm = url.pathname.match(/^\/questions\/([\w-]+)$/)
      if (qm && req.method === 'POST') return act(() => actions.answer(qm[1], body.choice || ''), '/questions', p => `${p.label}: done at the sync that just ran.`)

      const view = { '/': ['Dashboard', pages.dashboard], '/workouts': ['Workouts', pages.workouts], '/routines': ['Routines', pages.routines],
        '/questions': ['Questions', pages.questions], '/exercises': ['Exercises', pages.exercises], '/history': ['History', pages.history] }[url.pathname]
      if (view && req.method === 'GET') return page(view[0], view[1](ctx))
      return page('Not found', '<p>Nothing here. <a class="link" href="/">Back to the dashboard</a>.</p>', 404)
    } catch (e) {
      log('web:', e.message)
      if (!res.headersSent) send(500, layout({ title: 'Something went wrong', body: `<p>${esc(e.message)}</p>`, nav: false }))
    }
  })
  const port = Number(cfg().WEB_PORT) || 8080
  server.listen(port, '0.0.0.0', () => log(`web site on port ${port}${demo ? ' (demo)' : ''}`))
  return server
}
