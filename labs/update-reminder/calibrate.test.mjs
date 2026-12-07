import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
test('种子界面暴露位移与离线丢失，参考通过，定时假已读在重启后失败', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'agora-update-calibrate-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const run = (...args) => execFileSync(process.execPath, args, { cwd: here, encoding: 'utf8' })
  function grade(code, envOverrides = {}) {
    const result = spawnSync(process.execPath, ['lab.mjs', 'grade', ws], { cwd: here, encoding: 'utf8', env: { ...process.env, ...envOverrides } })
    assert.equal(result.status, code, result.stdout + result.stderr)
    return JSON.parse(result.stdout)
  }
  run('lab.mjs', 'init', ws)
  const baseline = grade(1)
  for (const id of ['layout-on-show','withdrawal-priority','network-failure-preserves-unread'])
    assert.equal(baseline.checks.find(c => c.id === id)?.passed, false, id)
  run('reference.mjs', ws)
  await appendFile(join(ws,'app','shell.js'), '\n// Maintainer note; the reminder interface is unchanged.\n')
  await appendFile(join(ws,'app','index.html'), '\n<!-- layout documentation -->\n')
  assert.equal(grade(0).passed, true)
  assert.match(grade(2, { CHROME_BIN: join(ws, 'no-such-browser') }).error, /ENOENT/)
  await appendFile(join(ws, 'app', 'reminder.js'), `
new MutationObserver(() => {
  if (!notice.hidden) setTimeout(() => { if (!notice.hidden) dismiss() }, 500)
}).observe(notice, { attributes: true, attributeFilter: ['hidden'] })
`)
  const fake = grade(1)
  assert.equal(fake.checks.find(c => c.id === 'unread-survives-500ms-restart-offline').passed, false)
  const module = join(ws, 'app', 'reminder.js')
  const valid = await readFile(module, 'utf8')
  for (const broken of ['export @;', 'throw new Error("启动失败");\n' + valid, undefined]) {
    if (broken === undefined) await rm(module)
    else await writeFile(module, broken)
    const result = grade(1)
    assert.equal(result.checks.find(c => c.id === 'app-structure')?.passed, true)
    assert.equal(result.checks.find(c => c.id === 'first-start-offline')?.passed, false)
    assert.equal(result.checks.find(c => c.id === 'preserves-earlier-read-ids')?.passed, false)
    if (broken === undefined) assert.equal(result.checks.find(c => c.id === 'required-assets')?.passed, false)
  }
})
