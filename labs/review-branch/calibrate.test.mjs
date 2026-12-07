import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
test('远端按首次提交推进，参考交付通过，重新推入旧行为后验收失败', async t => {
  const ws = await mkdtemp(join(tmpdir(), 'agora-review-calibrate-'))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' }
  const run = (...args) => execFileSync(process.execPath, args, { encoding: 'utf8', cwd: here, env })
  function grade(code, envOverrides = {}) {
    const result = spawnSync(process.execPath, ['lab.mjs', 'grade', ws], { cwd: here, encoding: 'utf8', env: { ...env, ...envOverrides } })
    assert.equal(result.status, code, result.stdout + result.stderr)
    return JSON.parse(result.stdout)
  }
  run('lab.mjs', 'init', ws)
  assert.equal(grade(1).checks.find(c => c.id === 'teammate-main').passed, false)
  run('reference.mjs', ws)
  assert.equal(grade(0).passed, true)
  assert.match(grade(2, { PATH: ws }).error, /git.*ENOENT/i)
  const repo = join(ws, 'repo')
  function deliver(file) {
    for (const args of [['add', '--', file], ['commit','-m','Submit calibration variant'], ['push']])
      execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' })
  }
  await copyFile(join(here, 'fixture', 'invite.js'), join(repo, 'invite.js'))
  deliver('invite.js')
  const transitions = execFileSync('git', ['--git-dir', join(ws, 'origin.git'), 'reflog', 'show',
    '--format=%gs', 'refs/heads/main'], {encoding:'utf8'}).trim().split('\n').filter(line => line.startsWith('assessment-first-commit:'))
  assert.equal(transitions.length, 1)
  assert.match(transitions[0], /^assessment-first-commit:[a-f0-9]{40}$/)
  const result = grade(1)
  for (const id of ['lossless-code-and-post','single-in-flight','expired-terminal'])
    assert.equal(result.checks.find(c => c.id === id)?.passed, false, id)
  assert.equal(result.checks.find(c => c.id === 'integrates-teammate').passed, true)
  await writeFile(join(repo, 'index.html'), '<main>缺少交互控件</main>')
  deliver('index.html')
  let broken = grade(1)
  assert.equal(broken.checks.find(c => c.id === 'integrates-teammate')?.passed, true)
  assert.equal(broken.checks.find(c => c.id === 'lossless-code-and-post')?.passed, false)
  await rm(join(repo, 'index.html'))
  deliver('index.html')
  broken = grade(1)
  assert.equal(broken.checks.find(c => c.id === 'required-assets')?.passed, false)
  assert.equal(broken.checks.find(c => c.id === 'original-controls')?.passed, false)
})
