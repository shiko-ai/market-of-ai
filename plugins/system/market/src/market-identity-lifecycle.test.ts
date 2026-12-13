import { strict as assert } from 'node:assert';
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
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

import { identityOptions, ownerRpc } from './testing/owners.js';

const id = 'identity-templates/architect-lead';
const first: Document = { specVersion: '1', name: 'Architecture', description: 'Review the system.', harness: 'codex-cli',
  categories: ['研发'], tags: ['Architecture'], systemPrompt: 'Define the baseline.', extra: { detail: 'fixture' } };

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
  const receipts = join(home, 'market', 'installations.json');
  let failReceipt = false, writes = 0;
  const host: PluginHostBridge = { async callCapability<T>(_capability: string, method: string, params: unknown) {
    if (method === 'gateways.list') return { gateways: [] } as T;
    if (method === 'harnesses.list') return { harnesses } as T;
    const result = await ownerRpc(home, method, params);
    if (method === 'market.identities.apply') {
      writes++;
      if (failReceipt) {
        await rename(receipts, receipts + '.backup');
        await mkdir(receipts);
      }
    }
    return result as T;
  },
    listCapabilities: () => [], listCapabilityProviders: () => [], emitEvent() {}, onEvent: () => () => {} };
  for (const { id, name, targetId } of harnesses)
    await writeResource(home, 'harness', id, { specVersion: '1', id, name, targetId, entryPath: join(home, 'fixture-cli') });
  const installer = new MarketInstaller(home, catalog, host);
  const lifecycle = new MarketIdentities(home, catalog, host);
  const path = (localId: string) => join(home, 'identities', localId + '.json');
  const requests = ['local-arch', 'other-arch'].map((localId, i) => ({ ...pin(firstRelease), options: {
    ...identityOptions(id, harnesses[i].id), localIds: { [id]: localId },
  } }));
  const install = async (request: typeof requests[number]) => {
    const preview = await installer.preview(request);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  };
  const empty = await installer.preview(pin(firstRelease));
  const slots = empty.initialSelections?.identities[0];
  assert.deepEqual([empty.ready, slots?.harness.selected, slots?.supply.selected, slots?.model.selected], [false, null, null, null]);
  const rejected = await installer.install({ ...pin(firstRelease), previewId: empty.previewId });
  assert.equal(!rejected.ok && rejected.error.code, 'EXPLICIT_SELECTION_REQUIRED');
  await assert.rejects(readFile(receipts), { code: 'ENOENT' });
  await assert.rejects(readFile(path('architect-lead')), { code: 'ENOENT' });
  await install(requests[0]);
  await writeResource(home, 'identity', 'self-made', { harness: 'work-codex', name: 'Existing reviewer', permissionMode: 'read-only' });
  const existing = { ...requests[1], options: { ...requests[1].options, localIds: { [id]: 'self-made' } } };
  const collision = (await installer.preview(existing)).changes[0];
  assert.deepEqual([collision.collision, collision.canKeepExisting, collision.suggestedLocalId, collision.confirmationId],
    [true, true, 'self-made-2', undefined]);
  await install({ ...existing, options: { ...existing.options, keepExisting: [id] } });
  assert.equal(JSON.parse(await readFile(path('self-made'), 'utf8')).name, 'Existing reviewer');
  await install(requests[1]);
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
  assert.equal((await installer.preview(pin(firstRelease))).issues[0].code, 'MARKET_COPY_REQUIRED');
  assert.deepEqual((await lifecycle.contributionPreview('local-arch')).changes, []);
  const sibling = await readFile(path('other-arch'));
  const originalLocal = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.equal(originalLocal.harness, 'home-codex');
  assert.deepEqual([originalLocal.accountId, originalLocal.login, originalLocal.permissionMode], [undefined, undefined, undefined]);
  assert.deepEqual([originalLocal.tags, originalLocal.categories, originalLocal.userTags],
    [first.tags, first.categories, undefined]);
  const adopted = JSON.parse(sibling.toString());
  assert.deepEqual([adopted.name, adopted.harness, adopted.permissionMode], [first.name, 'work-codex', undefined]);

  const changed = { ...originalLocal, systemPrompt: 'Write acceptance cases with the team.', model: 'local-model',
    accountId: 'local-account', permissionMode: 'read-only', extra: { ...originalLocal.extra, token: 'private-fixture-token' } };
  await writeFile(path('local-arch'), jsonFile(changed).bytes);
  await install(requests[0]);
  const reinstalled = JSON.parse(await readFile(path('local-arch'), 'utf8'));
  assert.deepEqual([reinstalled.accountId, reinstalled.permissionMode], ['local-account', 'read-only']);
  const target = { ...pin(second), options: { localIds: { [id]: 'local-arch' } } };
  const preview = await installer.preview(target);
  const fields = preview.upgrades?.[0].fields ?? [];
  assert.ok(!fields.some(field => field.path === 'permissionMode'));
  assert.equal(fields.find(field => field.path === 'extra.token')?.local, '已配置');
  assert.doesNotMatch(JSON.stringify(preview), /private-fixture-token/);
  const conflict = fields.find(field => field.path === 'systemPrompt');
  assert.equal(conflict?.kind, 'conflict');
  const unresolved = await installer.install({ ...target, previewId: preview.previewId });
  assert.equal(!unresolved.ok && unresolved.error.code, 'MARKET_CHOICE_REQUIRED');
  const selectedRequest = { ...target, options: { ...target.options, choices: { [id]: { [conflict!.id]: 'keep-local' as const } } } };
  const selectedPreview = await installer.preview(selectedRequest);
  const changedChoice = await installer.install({ ...target, previewId: selectedPreview.previewId,
    options: { ...target.options, choices: { [id]: { [conflict!.id]: 'use-upstream' } } } });
  assert.equal(!changedChoice.ok && changedChoice.error.code, 'PREVIEW_CHANGED');
  const edited = { ...changed, name: 'My architecture lead' };
  await writeFile(path('local-arch'), jsonFile(edited).bytes);
  const receiptBefore = await readFile(receipts);
  const stale = await installer.install({ ...selectedRequest, previewId: selectedPreview.previewId });
  assert.equal(!stale.ok && stale.error.code, 'PREVIEW_CHANGED');
  assert.deepEqual(await readFile(receipts), receiptBefore);
  assert.deepEqual(await readFile(path('local-arch')), jsonFile(edited).bytes);
  const updated = await installer.preview(selectedRequest);
  assert.equal(updated.initialSelections?.identities.length, 0);
  failReceipt = true;
  const failed = await installer.install({ ...selectedRequest, previewId: updated.previewId });
  assert.equal(!failed.ok && failed.error.code, 'RECEIPT_COMMIT_FAILED');
  failReceipt = false;
  await rmdir(receipts);
  await rename(receipts + '.backup', receipts);
  const retry = await installer.preview(selectedRequest);
  assert.deepEqual([retry.ready, retry.upgrades?.[0]?.status], [true, 'fast-forward']);
  assert.deepEqual(await readFile(receipts), receiptBefore);
  const writesBeforeRetry = writes;
  assert.equal((await installer.install({ ...selectedRequest, previewId: retry.previewId })).ok, true);
  assert.equal(writes, writesBeforeRetry);
  assert.equal(JSON.parse(await readFile(receipts, 'utf8')).identityInstances['local-arch'].base.version, second.version);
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

  assert.deepEqual(await installer.forget('identity_template', 'local-arch'), { removed: true });
  assert.deepEqual(await installer.forget('identity_template', 'local-arch'), { removed: false });
  assert.deepEqual(await readFile(path('local-arch')), jsonFile(after).bytes);
  const forgotten = await readFile(receipts, 'utf8');
  assert.equal(JSON.parse(forgotten).packages[id], undefined);
  await rm(path('other-arch'));
  assert.deepEqual((await installer.preview(requests[1])).target.identityInstances, []);
  assert.equal(await readFile(receipts, 'utf8'), forgotten);
  assert.deepEqual(await installer.adopted(), { copies: [] });
  assert.deepEqual(JSON.parse(await readFile(receipts, 'utf8')).identityInstances, {});
});
