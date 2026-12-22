// Buttons on the static demo: there is no server behind them. Answering a question shows the
// answer on the page; everything else says so. Nothing is sent or kept.
document.addEventListener('submit', ev => {
  const form = ev.target.closest('form[data-demo]')
  if (!form) return
  ev.preventDefault()
  if (form.dataset.demo.startsWith('/questions/')) {
    const p = document.createElement('p')
    p.className = 'muted'
    p.textContent = `Answered: ${ev.submitter?.textContent || 'done'}. On your own server the sync acts on it right away.`
    form.replaceWith(p)
    const badge = document.querySelector('.badge')
    const left = document.querySelectorAll('form[data-demo^="/questions/"]').length
    if (badge) left ? badge.textContent = left : badge.remove()
    return
  }
  let box = document.querySelector('.flash')
  if (!box) {
    box = document.createElement('div')
    box.className = 'flash'
    box.setAttribute('role', 'status')
    document.querySelector('main').prepend(box)
  }
  box.textContent = 'Demo: this works on your own server. Nothing was sent or saved.'
  box.scrollIntoView({ block: 'center' })
})
