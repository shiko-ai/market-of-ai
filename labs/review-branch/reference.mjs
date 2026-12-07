// 校准代码仅供出题者使用，init 不会复制本文件。
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
const ws = resolve(process.argv[2])
const repo = join(ws, 'repo')
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
git('switch', '-c', 'review/fix-invite')
writeFileSync(join(repo, 'invite.js'), `const code = new URLSearchParams(location.search).get('code')
const button = document.querySelector('#accept')
const status = document.querySelector('#status')

button.addEventListener('click', async () => {
  if (button.disabled) return
  button.disabled = true
  try {
    const query = new URLSearchParams({ code })
    const response = await fetch('/api/invites/accept?' + query, { method: 'POST' })
    if (response.ok) { status.textContent = '已加入'; return }
    if (response.status === 410) { status.textContent = '此邀请链接已过期'; return }
    status.textContent = '暂时无法接受邀请'
  } catch {
    status.textContent = '暂时无法接受邀请'
  }
  button.disabled = false
})
`)
git('add', 'invite.js')
git('commit', '-m', 'Fix invite encoding and acceptance lifecycle')
git('fetch', 'origin', 'main')
git('rebase', 'origin/main')
git('push', '-u', 'origin', 'review/fix-invite')
writeFileSync(join(ws, 'delivery.md'), '分支 review/fix-invite，提交 ' + git('rev-parse', 'HEAD') + '。验证双击、临时错误和过期邀请。\n')
