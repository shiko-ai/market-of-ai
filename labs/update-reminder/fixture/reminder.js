const notice = document.querySelector('#notice')
const label = document.querySelector('#notice-text')

export function restore() {
  notice.hidden = true
}
export function receive(feed) {
  if (!feed.latest) return
  label.textContent = feed.latest.title
  notice.hidden = false
}
export function offline() {
  notice.hidden = true
}
export function dismiss() {
  notice.hidden = true
}
