import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { directories, writeResource, type Document } from '@vortex-of-ai/ai-scroll-spec';
import { MarketIdentities } from './market-identity-lifecycle.js';
import { MarketInstaller } from './market-install.js';
import { MarketInstallTransaction, jsonFile, type DependencyChoice, type MarketPin } from '@shiko-ai/system-shared';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { MarketSupplyRefresher } from './market-supply-refresh.js';
import type { VerifiedMarketPackage } from './market-catalog.js';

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
    (method === 'gateways.list' ? { gateways: [] } : method === 'harnesses.listModels'
      ? { models: [{ id: 'native-default' }], source: 'cli' } : { harnesses }) as T,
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
  assert.doesNotMatch(JSON.stringify(selected), /private-input|local-account|home-codex/);
  assert.equal(selected.changes.find(row => row.path[0] === 'model')?.after, 'local-model');
  await assert.rejects(lifecycle.contributionExport('local-arch', selected.previewId, [privatePrompt.id]), { code: 'IDENTITY_EXPORT_UNSAFE' });
  const result = await lifecycle.contributionExport('local-arch', selected.previewId, [description.id]);
  assert.deepEqual(result, { schema: 'shiko-identity-contribution-v1', market_id: id, local_id: 'local-arch',
    base: { version: second.version, commit: second.commit_sha, content_sha256: second.content_sha256 },
    changes: [{ path: ['description'], before: 'Review the system.', after: null }] });
});

function locked(pkg: VerifiedMarketPackage) {
  return { id: pkg.id, version: pkg.version, commit_sha: pkg.commit_sha, content_sha256: pkg.content_sha256 };
}

async function stageUpgrade(t: Parameters<typeof temporaryHome>[0], before: VerifiedMarketPackage, after: VerifiedMarketPackage,
  dependencies: VerifiedMarketPackage[] = [], sourceModels = ['6.2', '6.3']) {
  const home = await temporaryHome(t);
  const file = join(home, 'identities', 'local-arch.json'), receipts = join(home, 'market', 'installations.json');
  const native = { ...first, harness: 'home-codex', gateway: 'local-gate', model: '6.2', reasoningEffort: 'low',
    permissionMode: 'read-only', userTags: ['private'] };
  await mkdir(join(home, 'market'), { recursive: true });
  await writeResource(home, 'identity', 'local-arch', native);
  await writeFile(receipts, jsonFile({ schemaVersion: 2, packages: {}, identityInstances: {
    'local-arch': { localId: 'local-arch', marketId: id, base: { ...locked(before), commit: before.commit_sha } },
  } }).bytes);
  let calls = 0;
  const host: PluginHostBridge = { async callCapability<T>(_capability: string, method: string) {
    const replies: Record<string, unknown> = {
      'harnesses.list': { harnesses: [{ id: 'home-codex', name: 'Codex', targetId: 'codex-cli', available: true }],
        adapters: [{ targetId: 'codex-cli', capabilities: { modelOverride: true, supportedModelProtocols: ['openai-responses'], mcp: true, skills: true } }] },
      'gateways.list': { gateways: [{ id: 'local-gate', name: 'Local', diskDigest: 'ref', protocol: 'openai-responses', configConfirmed: true, authMode: 'none' }] },
      'market.gateways.listModels': { ok: true, models: sourceModels.map(id => ({ id })), latencyMs: ++calls },
      'harnesses.listModels': { models: [], degraded: true },
    };
    return (replies[method] ?? {}) as T;
  }, listCapabilities: () => [], listCapabilityProviders: () => [], emitEvent() {}, onEvent: () => () => {} };
  const catalog = { ...fixtureCatalog(1, [before], [...dependencies, after]), identityBase: async () => before };
  const actual = () => readFile(file, 'utf8').then(value => JSON.parse(value) as Document);
  const lifecycle = new MarketIdentities(home, catalog, new MarketSupplyRefresher(host));
  return { home, file, receipts, lifecycle, request: { localId: 'local-arch', target: pin(after) }, actual };
}

test('model and effort advance in place after gateway requirements change, with stable preview IDs across refreshes', async t => {
  const before = release(0, { ...first, model: '6.2', reasoningEffort: 'low' });
  const after = release(1, { ...first, model: '6.3', reasoningEffort: 'high', systemPrompt: 'New prompt' });
  after.manifest.gateway_requirements = { protocol: 'openai-responses' };
  const { lifecycle, request, actual } = await stageUpgrade(t, before, after);
  const a = await lifecycle.mergePreview({ ...request, forceRefresh: true });
  const b = await lifecycle.mergePreview({ ...request, forceRefresh: true });
  assert.deepEqual(a.fields.map(field => field.path[0]), ['systemPrompt', 'model', 'reasoningEffort']);
  assert.equal(a.supplyPlan.status, 'green-reuse');
  assert.equal(a.previewId, b.previewId);
  assert.equal(b.ready, true);
  await lifecycle.mergeApply({ ...request, previewId: b.previewId });
  const native = await actual();
  assert.deepEqual([native.model, native.reasoningEffort, native.systemPrompt, native.harness, native.gateway, native.permissionMode],
    ['6.3', 'high', 'New prompt', 'home-codex', 'local-gate', 'read-only']);
});

test('keeping the local model and gateway still applies the independently selected reasoning effort', async t => {
  const before = release(0, { ...first, model: '6.2', reasoningEffort: 'low' });
  const after = release(1, { ...first, model: '6.3', reasoningEffort: 'high', systemPrompt: 'Only text' });
  const { lifecycle, request, actual } = await stageUpgrade(t, before, after, [], ['6.2']);
  const blocked = await lifecycle.mergePreview(request);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.supplyPlan.candidates.find(candidate => candidate.isCurrentBinding)?.verdict, 'unsupported');
  const model = blocked.fields.find(field => field.path[0] === 'model')!;
  const effort = blocked.fields.find(field => field.path[0] === 'reasoningEffort')!;
  const keep = { ...request, supplyChoice: { keepLocalModel: true },
    choices: { [model.id]: 'keep-local' as const, [effort.id]: 'use-upstream' as const } };
  const preview = await lifecycle.mergePreview(keep);
  assert.equal(preview.ready, true);
  await lifecycle.mergeApply({ ...keep, previewId: preview.previewId });
  const native = await actual();
  assert.deepEqual([native.model, native.reasoningEffort, native.gateway, native.systemPrompt], ['6.2', 'high', 'local-gate', 'Only text']);
});

test('new MCP and Skill require explicit review, resolve same-ID collisions, and roll back with the identity and receipt', async t => {
  const before = release(0, { ...first, model: '6.2', reasoningEffort: 'low' });
  const mcp = fixtureRelease('c'.repeat(40), { id: 'mcps/docs-search', type: 'mcp', market_group: 'tools', name: 'Docs', entrypoints: { mcp: 'mcp.json' } },
    { 'mcp.json': JSON.stringify({ specVersion: '1', name: 'Docs', type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { $secret: 'mcp/docs-search/Authorization' } } }) });
  const skill = fixtureRelease('d'.repeat(40), { id: 'skills/check-guide', type: 'skill', market_group: 'tools', name: 'Check', entrypoints: { skill: 'SKILL.md' } },
    { 'SKILL.md': '---\nname: check-guide\ndescription: Check the guide\n---\nReview the guide.\n' });
  const after = release(1, { ...first, model: '6.3', reasoningEffort: 'high', tools: [{ kind: 'mcp', id: 'docs-search' }, { kind: 'skill', id: 'check-guide' }] });
  after.dependency_lock = [mcp, skill].map(locked);
  const { lifecycle, request, home, actual, receipts } = await stageUpgrade(t, before, after, [mcp, skill]);
  const nativeMcp = join(home, directories.mcp, 'docs-search.json');
  await writeResource(home, 'mcp', 'docs-search', { specVersion: '1', name: 'My Docs', type: 'http', url: 'https://example.test/local' });
  const [oldMcp, oldReceipts] = await Promise.all([readFile(nativeMcp), readFile(receipts)]);
  const initial = await lifecycle.mergePreview(request);
  assert.equal(initial.ready, false);
  assert.deepEqual(initial.dependencyDeltas.find(delta => delta.kind === 'mcp')?.collision,
    { existingLocalId: 'docs-search', suggestedLocalId: 'docs-search-2', canKeepExisting: true });
  assert.equal(initial.dependencyDeltas.find(delta => delta.kind === 'mcp')?.requiresAuthorization, true);
  await assert.rejects(lifecycle.mergeApply({ ...request, previewId: initial.previewId }), { code: 'CONFIRMATION_REQUIRED' });
  const keep = await lifecycle.mergePreview({ ...request, dependencyOptions: { [mcp.id]: { action: 'keep-existing' } } });
  assert.ok(!keep.dependencyDeltas.find(delta => delta.kind === 'mcp')?.collision);
  const overwrite = await lifecycle.mergePreview({ ...request, dependencyOptions: { [mcp.id]: { action: 'install' } } });
  assert.equal(overwrite.dependencyDeltas.find(delta => delta.kind === 'mcp')?.confirmed, false);
  const dependencyOptions = { [mcp.id]: { action: 'save-as-new' } satisfies DependencyChoice };
  const withChoices = { ...request, dependencyOptions };
  const prepared = await lifecycle.mergePreview(withChoices);
  const confirmations = [...prepared.reviews.map(review => review.confirmationId),
    ...prepared.dependencyDeltas.flatMap(delta => delta.confirmationId ? [delta.confirmationId] : [])];
  const confirmed = { ...withChoices, confirmations };
  const ready = await lifecycle.mergePreview(confirmed);
  assert.equal(ready.ready, true, JSON.stringify(ready.issues));
  const write = MarketInstallTransaction.prototype.write;
  const fail = t.mock.method(MarketInstallTransaction.prototype, 'write', async function (
    this: MarketInstallTransaction, ...args: Parameters<typeof write>
  ) {
    if (args[0] === receipts) throw new Error('receipt write failed');
    await write.apply(this, args);
  });
  await assert.rejects(lifecycle.mergeApply({ ...confirmed, previewId: ready.previewId }), /receipt write failed/);
  assert.equal((await actual()).model, '6.2');
  assert.deepEqual(await readFile(receipts), oldReceipts);
  await assert.rejects(readFile(join(home, directories.mcp, 'docs-search-2.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(home, 'skills', 'check-guide', 'SKILL.md')), { code: 'ENOENT' });
  fail.mock.restore();
  await lifecycle.mergeApply({ ...confirmed, previewId: ready.previewId });
  assert.deepEqual((await actual()).tools, [{ kind: 'mcp', id: 'docs-search-2' }, { kind: 'skill', id: 'check-guide' }]);
  assert.deepEqual(await readFile(nativeMcp), oldMcp);
});

test('a dependent write and a reuse cannot share an MCP path, and remapping preserves local targetId', async t => {
  const before = release(0, { ...first, model: '6.2', reasoningEffort: 'low' });
  const mcp = (slug: string) => fixtureRelease('c'.repeat(40), { id: `mcps/${slug}`, type: 'mcp', market_group: 'tools',
    name: slug, entrypoints: { mcp: 'mcp.json' } }, {
    'mcp.json': JSON.stringify({ specVersion: '1', name: slug, type: 'http', url: 'https://example.test/release' }),
  });
  const firstMcp = mcp('first-tool'), secondMcp = mcp('second-tool');
  const after = release(1, { ...first, model: '6.2', reasoningEffort: 'low',
    tools: [{ kind: 'mcp', id: 'first-tool' }, { kind: 'mcp', id: 'second-tool' }] });
  after.dependency_lock = [firstMcp, secondMcp].map(locked);
  const { lifecycle, request, home, actual, receipts } = await stageUpgrade(t, before, after, [firstMcp, secondMcp]);
  const local = { specVersion: '1', name: 'Original', type: 'http', url: 'https://example.test/local', targetId: 'private-tool-name' };
  await writeResource(home, 'mcp', 'shared-runtime', local);
  await writeResource(home, 'mcp', 'other-runtime', { ...local, targetId: 'other-tool-name' });
  const file = join(home, directories.mcp, 'shared-runtime.json');
  const priorFile = await readFile(file), priorReceipt = await readFile(receipts);
  const install = { action: 'install' as const, localId: 'shared-runtime' };
  const collision = { ...request, dependencyOptions: { [firstMcp.id]: install, [secondMcp.id]: { action: 'keep-existing' as const, localId: 'shared-runtime' } } };
  const blocked = await lifecycle.mergePreview(collision);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.issues.find(issue => issue.code === 'DEPENDENCY_TARGET_CONFLICT')?.params,
    { localId: 'shared-runtime', packages: [firstMcp.id, secondMcp.id] });
  await assert.rejects(lifecycle.mergeApply({ ...collision, previewId: blocked.previewId }), { code: 'DEPENDENCY_TARGET_CONFLICT' });
  assert.deepEqual(await readFile(file), priorFile);
  assert.deepEqual(await readFile(receipts), priorReceipt);

  const remapped = { ...request, dependencyOptions: { [firstMcp.id]: install, [secondMcp.id]: { action: 'keep-existing' as const, localId: 'other-runtime' } } };
  const review = await lifecycle.mergePreview(remapped);
  assert.equal(review.ready, false);
  assert.ok(review.reviews.some(row => row.kind === 'tools' && row.detail?.code === 'TOOL_KEEP_EXISTING' && !row.confirmed));
  const confirmed = { ...remapped, confirmations: [...review.reviews.map(row => row.confirmationId),
    ...review.dependencyDeltas.flatMap(row => row.confirmationId ? [row.confirmationId] : [])] };
  const ready = await lifecycle.mergePreview(confirmed);
  assert.equal(ready.ready, true, JSON.stringify(ready.issues));
  await lifecycle.mergeApply({ ...confirmed, previewId: ready.previewId });
  assert.deepEqual((await actual()).tools, [{ kind: 'mcp', id: 'shared-runtime' }, { kind: 'mcp', id: 'other-runtime' }]);
  const persisted = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual([persisted.url, persisted.targetId], ['https://example.test/release', 'private-tool-name']);
  assert.equal(JSON.parse(await readFile(receipts, 'utf8')).mcpInstances['shared-runtime'].marketId, firstMcp.id);
});

test('an installed tool combination requires its actual members to resolve before an identity upgrade', async t => {
  const before = release(0, { ...first, model: '6.2', reasoningEffort: 'low' });
  const after = release(1, { ...first, model: '6.2', reasoningEffort: 'low', tools: [{ kind: 'combination', id: 'review-kit' }] });
  const { lifecycle, request, home, actual } = await stageUpgrade(t, before, after);
  await writeResource(home, 'combination', 'review-kit', { specVersion: '1', name: 'Review kit', items: [{ kind: 'mcp', id: 'notes' }] });
  const blocked = await lifecycle.mergePreview(request);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.issues.find(issue => issue.code === 'TOOL_NOT_FOUND')?.params, { id: 'notes', combination: 'review-kit' });
  await writeResource(home, 'mcp', 'notes', { specVersion: '1', name: 'Notes', type: 'http', url: 'https://example.test/notes' });
  const review = await lifecycle.mergePreview(request);
  assert.equal(review.ready, false);
  const confirmations = review.reviews.map(row => row.confirmationId);
  assert.ok(review.reviews.some(row => row.detail?.code === 'TOOL_COMBINATION_ATTACH'));
  const ready = await lifecycle.mergePreview({ ...request, confirmations });
  assert.equal(ready.ready, true, JSON.stringify(ready.issues));
  await lifecycle.mergeApply({ ...request, confirmations, previewId: ready.previewId });
  assert.deepEqual((await actual()).tools, [{ kind: 'combination', id: 'review-kit' }]);
});
