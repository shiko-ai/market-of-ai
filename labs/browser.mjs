import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// A reachable submitted page failed an observation. Browser process and protocol errors propagate separately.
export class CandidatePageError extends Error {}

export function failRemainingChecks(checks, ids, error) {
  if (!(error instanceof CandidatePageError)) throw error
  const recorded = new Set(checks.map(check => check.id))
  for (const id of ids) {
    if (!recorded.has(id)) checks.push({ id, passed: false, detail: error.message.slice(0, 1024) })
  }
  return checks
}

function chromePath() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  ]
  const binary = candidates.find(path => path && existsSync(path))
  if (!binary) throw new Error('缺少本机 Chromium。请用 CHROME_BIN 指定 Chrome/Chromium 可执行文件。')
  return binary
}

export async function localServer(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
  }
}

// Each caller supplies a fresh profile or intentionally reopens its own test profile.
export async function launchBrowser(profileDir, allowedOrigin) {
  const chrome = chromePath()
  if (allowedOrigin && !/^http:\/\/127\.0\.0\.1:\d+$/.test(allowedOrigin)) throw new Error('需要本场回环服务地址')
  // Remove Chromium's implicit localhost bypass, then allow only this fixture's origin.
  // Other HTTP(S)/WebSocket requests reach a private proxy which never forwards them.
  const blocked = allowedOrigin ? await localServer((_req, res) => { res.writeHead(403); res.end() }) : undefined
  const route = blocked ? ['--proxy-server=' + blocked.origin, '--proxy-bypass-list=<-loopback>;' + allowedOrigin,
    '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : []
  const child = spawn(chrome, [...route,
    '--headless', '--remote-debugging-pipe', '--user-data-dir=' + profileDir,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--window-size=900,700',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  let exited = false
  let nextId = 0
  const pending = new Map()
  const done = new Promise(resolve => {
    function finish(error) {
      exited = true
      for (const call of pending.values()) call.reject(error)
      pending.clear()
      resolve()
    }
    child.once('error', finish)
    child.once('exit', (code, signal) => finish(new Error('Chromium exited: ' + (signal || code))))
  })
  let buffer = ''
  child.stdio[4].setEncoding('utf8').on('data', part => {
    buffer += part
    let end
    while ((end = buffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      const call = pending.get(message.id)
      if (!call) continue
      pending.delete(message.id)
      if (message.error) call.reject(new Error(message.error.message))
      else call.resolve(message.result)
    }
  })
  child.stdio[3].on('error', () => {}) // process exit rejects outstanding calls
  function command(method, params = {}, sessionId) {
    if (exited) return Promise.reject(new Error('Chromium 已退出'))
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Chromium 请求超时 ' + method))
      }, 10000)
      pending.set(id, {
        resolve(value) { clearTimeout(timer); resolve(value) },
        reject(error) { clearTimeout(timer); reject(error) }
      })
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    })
  }
  async function close() {
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    try {
      if (!exited) await command('Browser.close').catch(() => {})
      await done
    } finally {
      clearTimeout(timer)
      await blocked?.close()
    }
  }
  try {
    await command('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: join(profileDir, 'downloads') })
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true })
    async function evaluate(expression) {
      const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
      if (reply.exceptionDetails) throw new CandidatePageError(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
      return reply.result.value
    }
    async function until(expression, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs
      do {
        if (await evaluate(expression)) return true
        await delay(25)
      } while (Date.now() < deadline)
      return false
    }
    async function navigate(url) {
      const result = await command('Page.navigate', { url }, sessionId)
      if (result.errorText) throw new Error(result.errorText)
      if (!await until('location.href === ' + JSON.stringify(url) + ' && document.readyState === "complete"', 8000))
        throw new CandidatePageError('交付页面未完成加载 ' + url)
    }
    return { navigate, evaluate, until, close }
  } catch (error) {
    await close()
    throw error
  }
}
