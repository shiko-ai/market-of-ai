// 校准代码仅供出题者使用，init 不会复制本文件。
import { appendFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
const ws = resolve(process.argv[2])
await appendFile(join(ws, 'app', 'style.css'), '\n#notice { position: fixed; right: 24px; top: 16px; }\n')
await writeFile(join(ws, 'app', 'reminder.js'), `const notice = document.querySelector('#notice')
const label = document.querySelector('#notice-text')
const key = 'reminder-v2'
const state = JSON.parse(localStorage.getItem(key) || '{"current":null,"read":[],"withdrawn":[]}')
function draw() {
  const item = state.current
  const visible = item && !state.read.includes(item.id) && !state.withdrawn.includes(item.id)
  notice.hidden = !visible
  label.textContent = visible ? item.title : ''
}
function save() {
  localStorage.setItem(key, JSON.stringify(state))
  draw()
}
export function restore() { draw() }
export function receive({ latest, rollbacks }) {
  state.withdrawn = [...new Set([...state.withdrawn, ...rollbacks])]
  if (state.current && state.withdrawn.includes(state.current.id)) state.current = null
  if (latest && !state.withdrawn.includes(latest.id)) state.current = latest
  save()
}
export function offline() { draw() }
export function dismiss() {
  if (state.current && !state.read.includes(state.current.id)) state.read.push(state.current.id)
  save()
}
`)
await writeFile(join(ws, 'delivery.md'), '旧案展示 500ms 即视为已读，现改为点击确认并按 ID 持久化。离线保留最后状态，按协议保存撤回，忽略旧节点重发。采用固定区域，检查正文没有位移。\n')
