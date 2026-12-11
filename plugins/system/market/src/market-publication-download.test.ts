import * as assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isVortexError, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { hash } from '@shiko-ai/system-shared';
import { emptyPublicationDirectory, stagePublicationDownload } from './market-publication-download.js';
import { writeIntakeResponseFixture } from './testing/publication.js';
import { MarketSkillPublication } from './market-skill-publication.js';

async function selection(directory: string) {
  const root = await lstat(directory, { bigint: true });
  const parent = await lstat(dirname(directory), { bigint: true });
  return { path: directory, dev: String(root.dev), ino: String(root.ino), parentDev: String(parent.dev), parentIno: String(parent.ino) };
}

async function savedDraft(t: TestContext) {
  const home = await temporaryHome(t);
  const directory = join(home, 'selection', 'download');
  await Promise.all([mkdir(directory, { recursive: true }), mkdir(join(home, 'market'))]);
  const binding = { origin: 'https://market.example', accountId: 'author', draftId: '055ece3d-39f3-47d8-a4d4-531831ac313e' };
  const itemId = 'skills/notes';
  const bytes = Buffer.from('k,v\r\n1,2\r\n');
  const file = { path: itemId + '/payload/table.csv', mode: '100644' };
  const draft = { id: binding.draftId, kind: 'submissions', item_id: itemId, version: '1.0.0',
    repository: 'shiko-ai/market-of-ai', owner_github: 'author' };
  const review = { ...draft, files: [{ ...file, bytes: bytes.length, sha256: hash(bytes) }] };
  await writeFile(join(home, 'market/publication-draft.json'), JSON.stringify({ remote: { ...binding, review } }));
  const { path, ...picked } = await selection(directory);
  const request = { directory: path, ...picked, ...binding };
  const observed = { gets: 0, responseFile: '', bytes, account: binding.accountId, beforeStatus: async () => {} };
  const host = { async callCapability(_capability: string, method: string, params: Record<string, unknown>) {
    if (method === 'platform.account.status') {
      await observed.beforeStatus();
      return { origin: binding.origin, user: { id: observed.account }, state: 'logged-in' };
    }
    assert.equal(method, 'platform.account.request');
    assert.deepEqual([params.endpoint, params.pathParams, params.expectedUserId], ['market.submissions.get', { draftId: draft.id }, binding.accountId]);
    observed.gets++;
    observed.responseFile = String(params.responseFile);
    return writeIntakeResponseFixture(observed.responseFile, 200, { ...draft, files: [{ ...file, after_base64: observed.bytes.toString('base64') }] });
  } } as unknown as PluginHostBridge;
  return { home, directory, bytes, observed, save: () => new MarketSkillPublication(home, host).saveFiles(request) };
}

test('an authored download checks the current account and the reviewed bytes before saving', async t => {
  const f = await savedDraft(t);
  f.observed.account = 'other';
  await assert.rejects(f.save());
  assert.equal(f.observed.gets, 0);
  f.observed.account = 'author';
  f.observed.bytes = Buffer.from('different');
  await assert.rejects(f.save(), /摘要/);
  assert.deepEqual(await readdir(f.directory), []);
  f.observed.bytes = f.bytes;
  const getsBefore = f.observed.gets;
  const receipt = await f.save();
  assert.equal(receipt.fileCount, 1);
  assert.equal(f.observed.gets, getsBefore + 1);
  assert.deepEqual(await readFile(join(f.directory, 'table.csv')), f.bytes);
  await assert.rejects(lstat(dirname(f.observed.responseFile)), { code: 'ENOENT' });
});

test('the last check before the author GET covers the directory, its parent and emptiness', async t => {
  for (const change of ['directory', 'parent', 'contents']) await t.test(change, async c => {
    const f = await savedDraft(c);
    let changed = false;
    f.observed.beforeStatus = async () => {
      const intake = join(f.home, 'cache/market/intake');
      const entries = await readdir(intake).catch(() => [] as string[]);
      if (changed || !entries.some(name => name.startsWith('publication-'))) return;
      changed = true;
      const moved = join(f.home, 'original');
      if (change === 'contents') return writeFile(join(f.directory, 'existing'), 'user data');
      const directory = change === 'parent' ? dirname(f.directory) : f.directory;
      await rename(directory, moved);
      await mkdir(directory);
      if (change === 'parent') await rename(join(moved, 'download'), f.directory);
    };
    await assert.rejects(f.save(), change === 'contents' ? /所选目录非空/ : /所选目录或其父目录已变动/);
    assert.equal(changed, true);
    assert.equal(f.observed.gets, 0);
    assert.deepEqual(await readdir(f.directory), change === 'contents' ? ['existing'] : []);
    if (change === 'contents') assert.equal(await readFile(join(f.directory, 'existing'), 'utf8'), 'user data');
  });
});

test('rollback zeroes the open file after a rename and preserves the replacement', async t => {
  const root = await temporaryHome(t);
  const target = await emptyPublicationDirectory(await selection(root));
  try {
    const original = join(root, 'original'), moved = join(root, 'moved');
    const staged = await stagePublicationDownload(target, {
      directories: [], files: [{ path: 'original', bytes: Buffer.from('private content'), mode: 0o644 }],
    });
    await rename(original, moved);
    await writeFile(original, 'replacement');
    await assert.rejects(staged.commit(), error => {
      assert.ok(isVortexError(error));
      const outcome = error.details?.rollback as { cleaned: boolean; verifiedZero: boolean } | undefined;
      assert.ok(outcome?.verifiedZero);
      assert.equal(outcome.cleaned, false);
      return true;
    });
    assert.equal((await lstat(moved)).size, 0);
    assert.equal(await readFile(original, 'utf8'), 'replacement');
  } finally {
    await target.handle.close();
  }
});
