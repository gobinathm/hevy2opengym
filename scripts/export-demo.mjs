// Save the demo site (made-up data) as static files, for GitHub Pages.
//   node scripts/export-demo.mjs OUT_DIR [BASE_PATH]      BASE_PATH: /hevy2opengym/ (default)
// Needs dist/hevy-lib.mjs; dist/site.css is copied when it has been built.
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'

const [out, base = '/hevy2opengym/'] = process.argv.slice(2)
if (!out || !/^\/([\w.-]+\/)*$/.test(base)) { console.error('usage: export-demo.mjs OUT_DIR [/base/path/]'); process.exit(2) }

// Settings pages show which values the environment sets: export with none.
for (const k of Object.keys(process.env)) if (!['PATH', 'HOME', 'TZ', 'TMPDIR'].includes(k)) delete process.env[k]
process.env.TZ ||= 'UTC'
const { DEFAULTS } = await import('../src/config.mjs')
const { startWeb } = await import('../src/web/server.mjs')
const { demoStore, demoActions } = await import('../src/web/demo.mjs')

const PAGES = ['', 'workouts', 'routines', 'questions', 'exercises', 'history', 'settings', 'setup']
const PORT = 4994
const store = demoStore()
const server = startWeb({ cfg: () => ({ ...DEFAULTS, WEB_PORT: PORT, HEVY_API_KEY: 'demo' }), store, actions: demoActions(store, {}), demo: true })
await once(server, 'listening')

const toStatic = html => html
  .replace(/<input type="hidden" name="csrf"[^>]*>/g, '')
  .replace(/<form method="post" action="([^"]*)"/g, '<form data-demo="$1"')
  .replace(/href="\/site\.css"/g, `href="${base}site.css"`)
  .replace(/href="\/([a-z]*)"/g, (_, p) => `href="${base}${p ? p + '/' : ''}"`)
  .replace('</body>', `<script src="${base}demo.js"></script></body>`)

for (const p of PAGES) {
  const r = await fetch(`http://127.0.0.1:${PORT}/${p}`, { redirect: 'manual' })
  if (r.status !== 200) throw new Error(`/${p} → HTTP ${r.status}`)
  fs.mkdirSync(path.join(out, p), { recursive: true })
  fs.writeFileSync(path.join(out, p, 'index.html'), toStatic(await r.text()))
}
fs.writeFileSync(path.join(out, 'site.css'), await (await fetch(`http://127.0.0.1:${PORT}/site.css`)).text())
fs.copyFileSync(new URL('./demo.js', import.meta.url), path.join(out, 'demo.js'))
server.close(); server.closeAllConnections()
console.log(`demo exported to ${out} for ${base}`)
