import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchBrowser, localServer } from '../browser.mjs'

test('candidate page can reach its assigned origin only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agora-browser-boundary-'))
  const own = await localServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>fixture</title>') })
  let visits = 0
  const other = await localServer((_req, res) => { visits++; res.end('outside this fixture') })
  let browser
  try {
    browser = await launchBrowser(dir, own.origin)
    await browser.navigate(own.origin + '/')
    assert.equal(await browser.evaluate('document.title'), 'fixture')
    await browser.evaluate('fetch(' + JSON.stringify(other.origin + '/') + ',{mode:"no-cors"}).catch(()=>null).then(()=>true)')
    assert.equal(visits, 0)
  } finally {
    await browser?.close()
    await Promise.all([own.close(), other.close()])
    await rm(dir,{recursive:true,force:true,maxRetries:3})
  }
})
