import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { MarketInstaller } from './market-install.js';
import { MarketSkills } from './market-skill-lifecycle.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { privateAcceptanceRepository } from '@shiko-ai/system-shared';

test('a Skill contribution uses the selected file and an upgrade checks its preview against the current copy', async t => {
  const home = await temporaryHome(t);
  const id = 'skills/first-batch-notes';
  function release(version: string, commit: string, note: string) {
    return fixtureRelease(commit, { id, version, name: 'Notes', type: 'skill', market_group: 'gear',
      summary: 'Notes', entrypoints: { skill: 'payload/SKILL.md' } }, {
      'payload/SKILL.md': '---\nname: first-batch-notes\ndescription: Notes\n---\n\nNotes.\n',
      'payload/example.md': note, 'payload/table.csv': 'k,v\r\n',
    });
  }
  const base = release('1.0.0', '3a50a117993aa16b663c67e90433b88f6e664309', 'original\n');
  const next = release('1.1.0', 'b'.repeat(40), 'upstream\n');
  const catalog = { ...fixtureCatalog(2, [base], [next]), skillBase: async () => base };
  const host = { callCapability: () => assert.fail('unexpected host call') } as unknown as PluginHostBridge;
  const installer = new MarketInstaller(home, catalog, host);
  const skills = new MarketSkills(home, catalog);
  const request = { ...pin(base), options: { localIds: { [id]: 'my-notes' } } };
  const preview = await installer.preview(request);
  assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);

  const copy = join(home, 'skills', 'my-notes');
  await writeFile(join(copy, 'example.md'), 'author change\n');
  await writeFile(join(copy, 'table.csv'), 'local only\r\n');
  const staged = await skills.contributionPreview('my-notes');
  const chosen = staged.hunks.find(row => row.path === 'example.md');
  assert.ok(chosen);
  const contribution = await skills.contributionExport('my-notes', staged.previewId, [chosen.id]);
  assert.deepEqual(contribution.files.map(row => row.path), ['example.md']);
  assert.equal(Buffer.from(contribution.files[0].new_bytes_base64!, 'base64').toString(), 'author change\n');
  assert.deepEqual(contribution.target, { commit: base.commit_sha, repository: 'shiko-ai/market-of-ai', path: `${id}/payload` });
  const config = join(home, 'config', 'shiko.market');
  await mkdir(config, { recursive: true });
  await writeFile(join(config, 'private-skill-acceptance.json'), JSON.stringify({ repository: privateAcceptanceRepository }));
  assert.deepEqual((await skills.contributionPreview('my-notes')).target,
    { ...contribution.target, repository: privateAcceptanceRepository });

  const upgrade = { localId: 'my-notes', target: pin(next) };
  const plan = await skills.mergePreview(upgrade);
  await writeFile(join(copy, 'table.csv'), 'changed since preview\r\n');
  await assert.rejects(skills.mergeApply({ ...upgrade, previewId: plan.previewId }), { code: 'LOCAL_RESOURCE_CHANGED' });
  assert.equal(await readFile(join(copy, 'example.md'), 'utf8'), 'author change\n');
  assert.equal((await skills.list(id))[0].base.version, base.version);
});
