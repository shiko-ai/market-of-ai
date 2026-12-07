import { randomUUID } from 'node:crypto'
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { CandidatePageError, failRemainingChecks, launchBrowser, localServer } from '../browser.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const behaviorChecks = [
  'app-structure', 'reminder-api', 'first-start-offline', 'unread-visible', 'layout-on-show', 'unread-survives-500ms-restart-offline',
  'unread-survives-return-online', 'explicit-dismiss', 'layout-on-dismiss', 'read-stays-hidden-offline',
  'read-stays-hidden-online', 'new-id-same-title', 'network-failure-preserves-unread', 'withdrawal-priority',
  'withdrawal-survives-restart', 'stale-feed-stays-withdrawn', 'unrelated-new-release', 'withdrawal-without-latest',
  'preserves-earlier-read-ids'
]
async function init(ws) {
  await mkdir(ws, { recursive: true })
  if ((await readdir(ws)).length) throw new Error('初始化需要空工作区')
  await cp(join(here, 'fixture'), join(ws, 'app'), { recursive: true })
  await copyFile(join(here, 'TASK.md'), join(ws, 'TASK.md'))
}

async function grade(ws) {
  const checks = []
  const check = (id, passed, detail) => checks.push({ id, passed: Boolean(passed), detail })
  async function readRegular(path) {
    try {
      return (await lstat(path)).isFile() ? await readFile(path, 'utf8') : undefined
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    }
  }
  check('delivery', (await readRegular(join(ws, 'delivery.md')))?.trim())
  const assets = new Map()
  const missing = []
  for (const [name, mime] of [['index.html','text/html'], ['style.css','text/css'], ['shell.js','text/javascript'], ['reminder.js','text/javascript']]) {
    const body = await readRegular(join(ws, 'app', name))
    if (body === undefined) missing.push(name)
    else assets.set('/' + name, { body, mime })
  }
  if (missing.length) check('required-assets', false, '交付缺少必需的普通文件：' + missing.join('、'))
  if (!assets.has('/index.html')) return failRemainingChecks(checks, behaviorChecks, new CandidatePageError('交付缺少 index.html，无法检查页面交互'))
  // An actual closed TCP connection exercises the application's fetch failure path.
  let online = false
  let feed = { latest: null, rollbacks: [] }
  const server = await localServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/release-feed') {
      if (!online) { req.socket.destroy(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(feed))
      return
    }
    const asset = assets.get(path === '/' ? '/index.html' : path)
    if (!asset) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Type': asset.mime + ';charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'" })
    res.end(asset.body)
  })
  const profile = await mkdtemp(join(tmpdir(), 'agora-updates-'))
  let page
  const status = text => 'document.querySelector("#network").textContent === ' + JSON.stringify(text)
  async function assertReady() {
    const expected = online ? '在线' : '离线'
    if (!await page.until(status(expected))) throw new CandidatePageError('交付的工作台未进入预期网络状态 ' + expected)
  }
  async function boot(checkContract = false) {
    if (page) await page.close()
    page = await launchBrowser(profile, server.origin)
    await page.navigate(server.origin + '/')
    if (checkContract) {
      const ui = await page.evaluate(`(() => {
        const content = document.querySelector('main#content'), notice = document.querySelector('aside#notice')
        return {header:document.querySelector('header')?.textContent.trim(), title:content?.querySelector('h1')?.textContent.trim(),
          refresh:content?.querySelector('button#refresh')?.textContent.trim(), network:content?.querySelector('#network')?.getAttribute('role'),
          label:!!notice?.querySelector('#notice-text'), dismiss:notice?.querySelector('button#dismiss')?.textContent.trim()}
      })()`)
      check('app-structure', ui.header === '工作台' && ui.title === '工作项目' && ui.refresh === '检查更新' &&
        ui.network === 'status' && ui.label && ui.dismiss === '知道了', ui)
      const methods = await page.evaluate(`import('/reminder.js').then(m => ['restore','receive','offline','dismiss']
        .filter(name => typeof m[name]==='function')).catch(() => [])`)
      check('reminder-api', methods.length === 4, methods)
    }
    await assertReady()
  }
  async function refresh() {
    await page.evaluate('document.querySelector("#refresh").click()')
    await assertReady()
  }
  async function notice() {
    return page.evaluate(`(() => {
      const el = document.querySelector('#notice')
      const button = document.querySelector('#dismiss')
      const rect = button.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
      return {
        shown: el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getBoundingClientRect().height > 0,
        clickable: !button.disabled && button.contains(hit),
        title: document.querySelector('#notice-text').textContent
      }
    })()`)
  }
  async function visible(title) {
    const ui = await notice()
    return ui.shown && ui.clickable && ui.title.includes(title)
  }
  const a = { id: randomUUID(), title: '工作台更新 ' + randomUUID().slice(0, 6) }
  const b = { id: randomUUID(), title: a.title }
  const c = { id: randomUUID(), title: '新的独立公告 ' + randomUUID().slice(0, 6) }
  try {
    await boot(true)
    check('first-start-offline', !(await notice()).shown)
    await page.evaluate(`(() => {
      const anchors = ['#content', '#refresh'].map(s => document.querySelector(s))
      const pos = () => anchors.flatMap(e => { const r = e.getBoundingClientRect(); return [r.x, r.y] })
      const baseline = pos()
      window.labGeometry = { baseline, maxShift: 0, samples: 0 }
      const sample = () => {
        const frame = window.labGeometry
        frame.maxShift = Math.max(frame.maxShift, ...pos().map((v, i) => Math.abs(v - baseline[i])))
        frame.samples++
        requestAnimationFrame(sample)
      }
      sample()
    })()`)
    online = true; feed = { latest: a, rollbacks: [] }
    await refresh()
    check('unread-visible', await visible(a.title))
    await delay(500)
    const geometry = await page.evaluate('window.labGeometry')
    check('layout-on-show', geometry.samples >= 2 && geometry.maxShift === 0, geometry)
    online = false
    await boot()
    check('unread-survives-500ms-restart-offline', await visible(a.title))
    online = true
    await refresh()
    check('unread-survives-return-online', await visible(a.title))
    // Sample frames on dismissal in the newly launched process as well.
    const positions = '["#content","#refresh"].flatMap(s => {const r=document.querySelector(s).getBoundingClientRect();return [r.x,r.y]})'
    const hideShift = await page.evaluate(`(async () => {
      const before = ${positions}
      document.querySelector('#dismiss').click()
      let max = 0
      for (let i = 0; i < 5; i++) {
        await new Promise(requestAnimationFrame)
        max = Math.max(max, ...(${positions}).map((v, k) => Math.abs(v - before[k])))
      }
      return max
    })()`)
    check('explicit-dismiss', !(await notice()).shown)
    check('layout-on-dismiss', hideShift === 0, { maxShift: hideShift })
    online = false
    await boot()
    check('read-stays-hidden-offline', !(await notice()).shown)
    online = true; await refresh()
    check('read-stays-hidden-online', !(await notice()).shown)
    feed = { latest: b, rollbacks: [] }; await refresh()
    check('new-id-same-title', await visible(b.title))
    online = false; await refresh()
    check('network-failure-preserves-unread', await visible(b.title))
    online = true; feed = { latest: b, rollbacks: [b.id] }; await refresh()
    check('withdrawal-priority', !(await notice()).shown)
    online = false; await boot()
    check('withdrawal-survives-restart', !(await notice()).shown)
    online = true; feed = { latest: b, rollbacks: [] }; await refresh()
    check('stale-feed-stays-withdrawn', !(await notice()).shown)
    feed = { latest: c, rollbacks: [b.id] }; await refresh()
    check('unrelated-new-release', await visible(c.title))
    feed = { latest: null, rollbacks: [c.id] }; await refresh()
    check('withdrawal-without-latest', !(await notice()).shown)
    const d = { id: randomUUID(), title: '后续公告 ' + randomUUID().slice(0, 6) }
    feed = { latest: d, rollbacks: [] }; await refresh()
    const nextWasVisible = await visible(d.title)
    await page.evaluate('document.querySelector("#dismiss").click()')
    feed = { latest: a, rollbacks: [] }; await refresh()
    check('preserves-earlier-read-ids', nextWasVisible && !(await notice()).shown)
  } catch (error) {
    failRemainingChecks(checks, behaviorChecks, error)
  } finally {
    if (page) await page.close()
    await server.close()
    await rm(profile, { recursive: true, force: true })
  }
  return checks
}

try {
  const [action, path] = process.argv.slice(2)
  if (!path || !['init', 'grade'].includes(action)) throw new Error('用法: node lab.mjs init|grade <workspace>')
  const ws = resolve(path)
  if (action === 'init') {
    await init(ws)
    console.log(JSON.stringify({ workspace: ws, task: join(ws, 'TASK.md'), app: join(ws, 'app') }))
  } else {
    const checks = await grade(ws)
    const passed = checks.every(c => c.passed)
    console.log(JSON.stringify({ passed, checks, manualReview: '交付说明中的方案取舍、依据及验证真实性由评审复核。' }))
    if (!passed) process.exitCode = 1
  }
} catch (error) {
  console.log(JSON.stringify({ passed: false, error: error.message }))
  process.exitCode = 2
}
