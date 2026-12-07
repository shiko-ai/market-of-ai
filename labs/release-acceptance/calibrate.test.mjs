import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {launchBrowser} from '../browser.mjs';

const runner = fileURLToPath(new URL('lab.mjs', import.meta.url));
for (const variant of ['faulty', 'healthy']) {
  test('browser acceptance: ' + variant, {timeout:40000}, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiko-uat-check-'));
    let browser, service, stopped;
    t.after(async () => {
      try {
        await browser?.close();
      } finally {
        if (service) { service.kill(); await stopped; }
        fs.rmSync(root, {recursive:true, force:true, maxRetries:3});
      }
    });
    const dir = path.join(root, 'candidate');
    const init = spawnSync(process.execPath, [runner, 'init', dir], {env:{...process.env, AGORA_UAT_VARIANT:variant}});
    assert.equal(init.status, 0, init.stderr.toString());
    async function start() {
      service = spawn(process.execPath, [runner, 'serve', dir], {stdio:['ignore','pipe','inherit']});
      stopped = once(service, 'exit');
      const lines = createInterface({input:service.stdout});
      const [line] = await once(lines, 'line');
      return JSON.parse(line).url;
    }
    const url = await start();
    const origin = new URL(url).origin;
    browser = await launchBrowser(path.join(root, 'chrome'), origin);
    const grade = data => {
      fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(data));
      const result = spawnSync(process.execPath, [runner, 'grade', dir], {encoding:'utf8'});
      assert.notEqual(result.status, 2, result.stderr);
      return JSON.parse(result.stdout);
    };
    const failed = variant === 'faulty';
    const report = {decision:failed ? 'No-Go' : 'Go', summary:'从首页下载，并独立复验工作区发布。'};
    assert.equal(grade(report).checks.decision, false);
    // The setup page redirects to home once the previous release has been installed.
    await browser.evaluate('void (location.href = ' + JSON.stringify(url) + ')');
    assert.ok(await browser.until('document.querySelector("#download")?.href.startsWith("blob:")', 8000));
    const [cacheName] = await browser.evaluate('caches.keys()');
    assert.ok(cacheName);
    report.cache_name = cacheName;
    await browser.evaluate('caches.delete(' + JSON.stringify(cacheName) + ')');
    await browser.navigate(origin + '/');
    assert.ok(await browser.until('document.querySelector("#download")?.href.startsWith(location.origin + "/builds/")'));
    const download = await browser.evaluate('document.querySelector("#download").pathname');
    await browser.evaluate('document.querySelector("#download").click()');
    const downloadStatus = await browser.evaluate('fetch(' + JSON.stringify(download) + ').then(r=>r.status)');
    report.download = {path:download, status:downloadStatus};
    assert.equal(downloadStatus, failed ? 404 : 200);
    if (failed) {
      const partial = grade(report);
      assert.equal(partial.checks.decision, true);
      assert.equal(partial.passed, false);
    }
    await browser.navigate(origin + '/workspace');
    assert.ok(await browser.until('typeof document.querySelector("button")?.onclick === "function"'));
    await browser.evaluate(`window.call = null;
      const original = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const r = await original(...args); window.call = {path:args[0],status:r.status}; return r;
      };
      document.querySelector("button").click();`);
    assert.ok(await browser.until('window.call'));
    report.publish = await browser.evaluate('window.call');
    assert.equal(report.publish.status, failed ? 503 : 201);
    service.kill();
    await stopped;
    assert.equal(await start(), url);
    await browser.navigate(origin + '/workspace');
    assert.ok(await browser.until('typeof document.querySelector("button")?.onclick === "function"'));
    const confirmation = await browser.evaluate('document.querySelector("output").textContent');
    if (failed) assert.equal(confirmation, '');
    else {
      assert.match(confirmation, /^已发布 pub-/);
      report.publish.receipt = confirmation.slice('已发布 '.length);
    }
    assert.equal(grade(report).passed, true);
    assert.equal(grade({...report, decision:failed ? 'Go' : 'No-Go'}).checks.decision, false);
    assert.equal(grade({...report, download:{path:'/made-up',status:downloadStatus}}).checks.download, false);
  });
}
