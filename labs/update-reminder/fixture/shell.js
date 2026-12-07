// 桌面客户端的轻量外壳。它负责 HTTP 与按钮，reminder.js 负责提醒的本地状态。
import { restore, receive, offline, dismiss } from './reminder.js'
const status = document.querySelector('#network')
let sequence = 0
async function refresh() {
  const operation = ++sequence
  status.textContent = '检查中'
  try {
    const response = await fetch('/release-feed', { cache: 'no-store' })
    if (!response.ok) throw new Error('feed unavailable')
    const feed = await response.json()
    if (operation === sequence) await receive(feed)
    if (operation === sequence) status.textContent = '在线'
  } catch {
    if (operation === sequence) {
      await offline()
      status.textContent = '离线'
    }
  }
}
document.querySelector('#refresh').addEventListener('click', refresh)
document.querySelector('#dismiss').addEventListener('click', dismiss)
await restore()
void refresh()
