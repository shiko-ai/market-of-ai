import { strict as assert } from 'node:assert';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { observeDownload } from './market-engineering-lab-evidence.js';
import { isEngineeringScenario } from './market-engineering-lab.js';

test('recognizes only the three supported engineering scenarios', () => {
  for (const id of ['review-branch', 'release-acceptance', 'update-reminder'])
    assert.ok(isEngineeringScenario('scenarios/' + id));
  for (const id of ['scenarios/shift-handoff', 'scenarios/../release-acceptance', 'judges/review-branch-review'])
    assert.ok(!isEngineeringScenario(id));
});

test('a download click cannot reuse a stale HTTP receipt', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'shiko-download-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, 'candidate'),
    folder = join(home, '.candidate.uat-host');
  await mkdir(folder);
  const logfile = join(folder, 'events.jsonl');
  const receipt =
    JSON.stringify({
      time: new Date().toISOString(),
      operation: 'download',
      method: 'GET',
      path: '/file',
      status: 404,
    }) + '\n';
  await writeFile(logfile, receipt);
  const link = { protocol: 'http:', path: '/file' };
  await assert.rejects(
    observeDownload(workspace, async () => link, 60),
    /没有观测到/,
  );
  assert.deepEqual(await observeDownload(workspace, async () => ({ protocol: 'blob:', path: '/local' })), {
    source: 'browser-cache',
    http: false,
  });
  assert.deepEqual(
    await observeDownload(workspace, async () => {
      await appendFile(logfile, receipt);
      return link;
    }),
    { path: '/file', status: 404 },
  );
});
