// HTML helpers: escaping and the page frame. Every value from state, Hevy or openGym goes through esc().
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export const when = iso => {
  if (!iso) return '–'
  const d = new Date(iso)
  return isNaN(d) ? '–' : d.toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })
}

// A form with the CSRF token; body is trusted HTML built by the caller.
export const form = (action, csrf, body, cls = '') =>
  `<form method="post" action="${esc(action)}" class="${cls}"><input type="hidden" name="csrf" value="${esc(csrf)}">${body}</form>`

export const button = (label, kind = 'primary', attrs = '') =>
  `<button ${attrs} class="btn btn-${kind}">${esc(label)}</button>`

const NAV = [['/', 'Dashboard'], ['/workouts', 'Workouts'], ['/routines', 'Routines'], ['/questions', 'Questions'],
  ['/exercises', 'Exercises'], ['/history', 'History'], ['/settings', 'Settings']]

export function layout({ title, body, path = '/', open = 0, flash = '', nav = true, signOut = false, demo = false, csrf = '' }) {
  const links = nav ? NAV.map(([href, label]) => {
    const n = href === '/questions' && open ? ` <span class="badge">${open}</span>` : ''
    return `<a href="${href}" class="nav${href === path ? ' nav-on' : ''}">${label}${n}</a>`
  }).join('') : ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · hevy2opengym</title><link rel="stylesheet" href="/site.css"></head>
<body class="page">${demo ? '<div class="demo">Demo: made-up data. Nothing here talks to Hevy or openGym.</div>' : ''}
<header class="top"><a href="/" class="brand">hevy2opengym</a><nav class="navs">${links}</nav>${signOut ? form('/logout', csrf, button('Sign out', 'ghost')) : ''}</header>
<main class="main">${flash ? `<div class="flash">${esc(flash)}</div>` : ''}<h1 class="h1">${esc(title)}</h1>${body}</main>
<footer class="foot">hevy2opengym · two-way Hevy ⇄ openGym sync</footer></body></html>`
}
