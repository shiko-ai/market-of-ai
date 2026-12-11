import { strict as assert } from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { writeResource, type Document } from '@vortex-of-ai/ai-scroll-spec';
import { MarketIdentities } from './market-identity-lifecycle.js';
import { MarketInstaller } from './market-install.js';
import type { MarketPin } from '@shiko-ai/system-shared';
import { jsonFile } from '@shiko-ai/system-shared';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';

const id = 'identity-templates/architect-lead';
const first: Document = { specVersion: '1', name: 'Architecture', description: 'Review the system.', harness: 'codex-cli',
  categories: ['研发'], tags: ['Architecture'], systemPrompt: 'Define the baseline.' };

function release(minor: number, document: Document) {
  return fixtureRelease((minor + 1).toString(16).repeat(40), { id, version: `1.${minor}.0`, type: 'identity_template',
    market_group: 'people', name: document.name, summary: 'Design', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' } }, { 'identity.json': JSON.stringify(document) });
}

test('identity upgrades check the precise copy and current receipt, and export only selected public fields', async t => {
  const home = await temporaryHome(t);
  const firstRelease = release(0, { ...first, accountId: 'source-account', login: 'identity', permissionMode: 'full-access' });
  const second = release(1, { ...first, systemPrompt: 'Identify testable boundaries.', tags: ['Design'], permissionMode: 'edits' });
  let latest = firstRelease;
  let offline = false;
  const catalog = {
    ...fixtureCatalog(4, [firstRelease], [second]),
    list: async () => {
      if (offline) throw new Error('Catalog unavailable');
      return {
        schema_version: '1.1' as const, repo: 'shiko-ai/market-of-ai' as const, catalog_revision: 4, head_sha: latest.commit_sha,
        taxonomy_sha: 'a'.repeat(16), item_count: 1, taxonomy: { version: '1', officialCategories: [], allowedLicenses: [] },
        items: [{ ...latest, ...latest.manifest, source: 'official' as const }], releases: [firstRelease, second], rollbacks: [],
      };
    },
    identityBase: async (target: MarketPin & { content_sha256: string }) => {
      const pkg = (await catalog.resolve(target)).packages[0];
      assert.equal(pkg.content_sha256, target.content_sha256);
      return pkg;
    },
  };
  const harnesses = ['home-codex', 'work-codex'].map(id => ({ id, name: id, available: true, targetId: 'codex-cli' }));
  const host: PluginHostBridge = { callCapability: async <T>(_capability: string, method: string) =>
    (method === 'gateways.list' ? { gateways: [] } : { harnesses }) as T,
    listCapabilities: () => [], listCapabilityProviders: () => [],
    emitEvent() {}, onEvent: () => () => {} };
  for (const { id, name, targetId } of harnesses)
    await writeResource(home, 'harness', id, { specVersion: '1', id, name, targetId, entryPath: join(home, 'fixture-cli') });
  const installer = new MarketInstaller(home, catalog, host);
  const lifecycle = new MarketIdentities(home, catalog);
  const path = (localId: string) => join(home, 'identities', localId + '.json');
  const receipts = join(home, 'market', 'installations.json');
  const requests = ['local-arch', 'other-arch'].map((localId, i) => ({ ...pin(firstRelease), options: {
    localIds: { [id]: localId }, harnesses: { [id + '::codex-cli']: harnesses[i].id },
  } }));
  const install = async (request: typeof requests[number]) => {
    const preview = await installer.preview(request);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  };
  await install(requests[0]);
  const existing = requests[1];
  await writeResource(home, 'identity', 'other-arch', { harness: 'work-codex', name: 'Existing reviewer', permissionMode: 'read-only' });
  const adoption = await installer.preview(existing);
  const confirmation = adoption.changes.find(change => change.target.id === 'other-arch')?.confirmationId;
  assert.ok(confirmation);
  const confirmed = { ...existing, options: { ...existing.options, confirmations: [confirmation] } };
  await install(confirmed);
  const updates = async (refresh = false) => (await installer.adopted(refresh)).copies.filter(copy => copy.update);
  assert.deepEqual(await updates(), []);
  latest = second;
  assert.deepEqual((await updates(true)).map(copy => [copy.localId, copy.base, copy.update]),
    ['local-arch', 'other-arch'].map(localId => [localId, pin(firstRelease), pin(second)]));
  offline = true;
  const cachedCopies = await installer.adopted(true);
  assert.equal(cachedCopies.catalogUnavailable, true);
  assert.deepEqual(cachedCopies.copies.map(copy => [copy.localId, copy.base.version, copy.update]),
    [['local-arch', '1.0.0', undefined], ['other-arch', '1.0.0', undefined]]);
  offline = false;
  assert.equal((await installer.preview(pin(firstRelease))).issues[0].code, 'IDENTITY_TARGET_REQUIRED');
  assert.deepEqual((await lifecycle.contributionPreview('local-arch')).changes, []);
  const sibling = await readFile(path('other-arch'));
  const originalLocal = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.equal(originalLocal.harness, 'home-codex');
  assert.deepEqual([originalLocal.accountId, originalLocal.login, originalLocal.permissionMode], [undefined, undefined, undefined]);
  assert.deepEqual([originalLocal.tags, originalLocal.categories, originalLocal.userTags],
    [first.tags, first.categories, undefined]);
  const adopted = JSON.parse(sibling.toString());
  assert.deepEqual([adopted.name, adopted.harness, adopted.permissionMode], [first.name, 'work-codex', 'read-only']);

  const changed = { ...originalLocal, systemPrompt: 'Write acceptance cases with the team.', model: 'local-model',
    accountId: 'local-account', permissionMode: 'read-only' };
  await writeFile(path('local-arch'), jsonFile(changed).bytes);
  await install(requests[0]);
  const reinstalled = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.deepEqual([reinstalled.accountId, reinstalled.permissionMode], ['local-account', 'read-only']);
  const target = { localId: 'local-arch', target: pin(second) };
  const preview = await lifecycle.mergePreview(target);
  assert.ok(!preview.fields.some(field => field.path.join('.') === 'permissionMode'));
  const conflict = preview.fields.find(field => field.path[0] === 'systemPrompt');
  assert.equal(conflict?.kind, 'conflict');
  await assert.rejects(lifecycle.mergeApply({ ...target, previewId: preview.previewId }), { code: 'IDENTITY_CHOICE_REQUIRED' });
  const keep = { [conflict!.id]: 'keep-local' } as const;
  const edited = { ...changed, name: 'My architecture lead' };
  await writeFile(path('local-arch'), jsonFile(edited).bytes);
  const receiptBefore = await readFile(receipts);
  await assert.rejects(lifecycle.mergeApply({ ...target, previewId: preview.previewId, choices: keep }), { code: 'LOCAL_RESOURCE_CHANGED' });
  assert.deepEqual(await readFile(receipts), receiptBefore);
  assert.deepEqual(await readFile(path('local-arch')), jsonFile(edited).bytes);
  const updated = await lifecycle.mergePreview(target);
  await lifecycle.mergeApply({ ...target, previewId: updated.previewId, choices: keep });
  const merged = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.deepEqual(merged, { ...edited, tags: ['Design'] });
  assert.deepEqual(await readFile(path('other-arch')), sibling);
  assert.deepEqual((await updates()).map(copy => copy.localId), ['other-arch']);
  const after = { ...merged, systemPrompt: 'Private note in /Users/qa/private-input' };
  delete after.description;
  await writeFile(path('local-arch'), jsonFile(after).bytes);
  const selected = await lifecycle.contributionPreview('local-arch');
  const description = selected.changes.find(row => row.path[0] === 'description')!;
  const privatePrompt = selected.changes.find(row => row.path[0] === 'systemPrompt')!;
  assert.equal(privatePrompt.selectable, false);
  assert.doesNotMatch(JSON.stringify(selected), /private-input|local-account|local-model|home-codex/);
  await assert.rejects(lifecycle.contributionExport('local-arch', selected.previewId, [privatePrompt.id]), { code: 'IDENTITY_EXPORT_UNSAFE' });
  const result = await lifecycle.contributionExport('local-arch', selected.previewId, [description.id]);
  assert.deepEqual(result, { schema: 'shiko-identity-contribution-v1', market_id: id, local_id: 'local-arch',
    base: { version: second.version, commit: second.commit_sha, content_sha256: second.content_sha256 },
    changes: [{ path: ['description'], before: 'Review the system.', after: null }] });
});
