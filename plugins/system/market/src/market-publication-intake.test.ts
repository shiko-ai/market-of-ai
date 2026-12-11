import * as assert from 'node:assert/strict';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isVortexError } from '@vortex-of-ai/ai-law-contracts';
import { publicationIntakeWorker } from './market-publication-intake-worker.js';
import { receivePublicationIntake } from './market-publication-intake.js';
import { instrumentPublicationWorker, writeIntakeResponseFixture } from './testing/publication.js';
import type { PublicationDiskOutcome } from './market-publication-worker.js';
import { temporaryHome } from './testing/home.js';

async function intake(t: TestContext, workerPrelude: string) {
  const home = await temporaryHome(t);
  instrumentPublicationWorker(t, publicationIntakeWorker, workerPrelude);
  const files = { directory: '' };
  const receive = () => receivePublicationIntake(home, { fixture: 'request' }, async ({ responseFile }) => {
    files.directory = dirname(responseFile);
    return writeIntakeResponseFixture(responseFile, 200, 'response');
  });
  return { receive, files };
}

test('normal cleanup verifies both files are empty before removing either one', async t => {
  const { receive, files } = await intake(t, `
    const fs = require('node:fs'), unlink = fs.unlinkSync;
    let first = true;
    fs.unlinkSync = name => {
      if (first) require('node:assert/strict').deepEqual(['request.json', 'response.json'].map(path => fs.lstatSync(path).size), [0, 0]);
      first = false;
      unlink(name);
    };
  `);
  const { cache, body } = await receive();
  assert.equal(body, 'response');
  assert.ok(cache.verifiedZero && cache.cleaned);
  assert.deepEqual(cache.retained, []);
  await assert.rejects(lstat(files.directory), { code: 'ENOENT' });
});

test('failed zero verification and missing cleanup receipts retain the cache and never report it cleaned', async t => {
  const cases = {
    'zero check': `const fs = require('node:fs'), truncate = fs.ftruncateSync;
      let count = 0;
      fs.ftruncateSync = (fd, size) => { if (++count === 1) truncate(fd, size); };`,
    'missing receipt': `process.on('message', message => { if (message.type === 'clean') process.exit(44); });`,
  };
  for (const [failure, prelude] of Object.entries(cases)) await t.test(failure, async c => {
    const { receive, files } = await intake(c, prelude);
    await assert.rejects(receive(), error => {
      assert.ok(isVortexError(error));
      const cache = error.details?.cache as PublicationDiskOutcome;
      assert.equal(cache.cleaned, false);
      assert.equal(cache.verifiedZero, false);
      if (failure === 'missing receipt') assert.equal(cache.receiptMissing, true);
      else assert.deepEqual(cache.retained.filter(item => item.kind === 'file').map(item => [item.path, item.verifiedZero]),
        [['request.json', true], ['response.json', false]]);
      return true;
    });
    assert.deepEqual((await readdir(files.directory)).sort(), ['request.json', 'response.json']);
    assert.equal(JSON.parse(await readFile(join(files.directory, 'response.json'), 'utf8')), 'response');
  });
});
