import { strict as assert } from 'node:assert';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { writeResource, type Document } from '@vortex-of-ai/ai-scroll-spec';
import { lockedPin } from '@shiko-ai/system-shared';
import { MarketInstaller } from './market-install.js';
import { marketCallerAccess } from './market-scope.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import type { GatewayChoiceSource } from '@shiko-ai/system-shared';

const commit = 'a'.repeat(40);

test('Hand rejects a locked executable dependency before consulting Throne or writing a receipt', async t => {
  const home = await temporaryHome(t);
  const channel = fixtureRelease(commit, { id: 'channels/telegram', name: 'Telegram', type: 'channel',
    market_group: 'infra', entrypoints: { plugin: 'plugin.tar.gz' } });
  const skill = fixtureRelease(commit, { id: 'skills/notes', name: 'Notes', type: 'skill',
    market_group: 'tooling', entrypoints: { skill: 'SKILL.md' } });
  skill.dependency_lock = [lockedPin(channel)];
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability() { assert.fail('Throne must not be consulted for this closure'); },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(4, [channel, skill]), host);
  const hand = { page: 'hand', document: 'trusted-document' } as const;
  assert.equal(marketCallerAccess({ callerKind: 'ui', callerId: 'shiko.hand-of-ai', marketCaller: hand }), true);
  assert.equal(marketCallerAccess({ callerKind: 'ui', callerId: 'shiko.hand-of-ai' }), false);
  assert.equal(marketCallerAccess({ callerKind: 'plugin', callerId: 'shiko.hand-of-ai', marketCaller: hand }), false);
  await assert.rejects(installer.preview(pin(skill), hand), { code: 'FORBIDDEN' });
  const adopted = await installer.install({ ...pin(skill), previewId: 'outside-this-scope' }, hand);
  assert.equal(adopted.ok ? 'unexpected successful install' : adopted.error.code, 'FORBIDDEN');
  await assert.rejects(readFile(join(home, 'market', 'installations.json')), { code: 'ENOENT' });
});

async function setupIdentityGroupFixture(t: TestContext, withCombination = false) {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1', id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', entryPath: join(home, 'codex-bin'),
  });
  const identityDoc: Document = {
    specVersion: '1', name: 'Chief Secretary', description: 'Coordinates work.', harness: 'codex-cli',
    categories: ['协作'], tags: ['Secretary'], systemPrompt: 'Coordinate the team.',
  };
  const identityRel = fixtureRelease(commit, {
    id: 'identity-templates/chief-secretary', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: 'Chief Secretary', summary: 'Chief secretary identity', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify(identityDoc) });
  const groupDoc: Document = {
    name: '纯调度分权协作组', description: 'Dispatch team',
    members: [{ name: 'Lead', role: 'lead', identity: 'chief-secretary' }],
    ...(withCombination && { sharedTools: [{ kind: 'combination', id: 'ui-polish-kit' }] }),
  };
  const groupRel = fixtureRelease(commit, {
    id: 'group-templates/dispatch-lead-delivery-team', version: '1.0.0', type: 'group_template', market_group: 'teams',
    name: '纯调度分权协作组', summary: 'Dispatch team',
    entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify(groupDoc) });
  groupRel.dependency_lock = [lockedPin(identityRel)];

  const savedGroups: Record<string, Document> = {};
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'harnesses.listModels') return { models: [{ id: 'native-default' }], source: 'cli' } as T;
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'market.templates.inspect') {
        const input = params as { id: string; group: Document };
        return { current: savedGroups[input.id] ? { revision: 'rev-1', document: savedGroups[input.id] } : null, proposed: input.group } as T;
      }
      if (method === 'market.templates.save') {
        const input = params as { id: string; group: Document };
        savedGroups[input.id] = input.group;
        return { revision: 'rev-1', previous: null } as T;
      }
      return {} as T;
    },
  };
  const catalog = fixtureCatalog(5, [identityRel], [identityRel, groupRel]);
  const installer = new MarketInstaller(home, catalog, host);
  return { home, identityRel, groupRel, installer, savedGroups };
}

test('group install accepts an existing combination without a market dependency lock', async t => {
  const { home, groupRel, installer, savedGroups } = await setupIdentityGroupFixture(t, true);
  await writeResource(home, 'combination', 'ui-polish-kit', { specVersion: '1', name: 'UI polish', items: [] });
  const request = pin(groupRel), preview = await installer.preview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  assert.deepEqual(Object.values(savedGroups)[0].sharedTools, [{ kind: 'combination', id: 'ui-polish-kit' }]);
});

test('a multi-protocol provider supplies an Anthropic tier and the installed preset stays manual', async t => {
  const home = await temporaryHome(t);
  const multi: GatewayChoiceSource = { id: 'multi', name: 'Multi', protocol: 'openai-chat', entryKind: 'provider', authMode: 'none',
    configConfirmed: true, document: {}, diskDigest: 'multi-config', endpoints: {
      'anthropic-messages': { upstreamUrl: 'https://example.test/anthropic', enabled: true },
    } };
  const gateways: GatewayChoiceSource[] = [multi], verified: Document[] = [];
  const preset = (version: string, digest: string) => fixtureRelease(digest.repeat(40), {
    id: 'provider-presets/tier-plan', type: 'provider_preset', name: 'Tier preset', market_group: 'infra',
    version, entrypoints: { preset: 'preset.json' },
  }, { 'preset.json': JSON.stringify({ name: 'Tiers', default_tier: 'balanced',
    tiers: [{ id: 'balanced', protocol: 'anthropic-messages', routes: [{ provider: 'test-provider', model: 'claude' }] }],
  }) });
  const v1 = preset('1.0.0', 'a'), v2 = preset('2.0.0', 'b');
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, input: unknown) {
      const { id, document } = (input ?? {}) as { id: string; document: Document };
      if (method === 'gateways.list') return { gateways: [...gateways] } as T;
      if (method === 'gateways.adapters') return { subscriptionTargets: [] } as T;
      if (method === 'market.gateways.verifyRoutes') {
        assert.equal(document.protocol, 'anthropic-messages');
        assert.deepEqual(document.routes, [{ gatewayId: 'multi', model: 'claude' }]);
        verified.push(document);
        return { ok: true, groupResults: [{ ok: true, gatewayId: 'multi' }] } as T;
      }
      if (method === 'market.gateways.create') {
        await writeResource(home, 'gateway', id, document);
        gateways.push({ id, name: 'Created', protocol: 'anthropic-messages', entryKind: 'group', document });
        return { document } as T;
      }
      return {} as T;
    },
  };
  const catalog = fixtureCatalog(1, [v1], [v2]);
  const installer = new MarketInstaller(home, { ...catalog, list: async () => ({
    schema_version: '1.1', repo: 'shiko-ai/market-of-ai', catalog_revision: 2, head_sha: v2.commit_sha, taxonomy_sha: 'a'.repeat(16),
    item_count: 1, taxonomy: { version: '1', officialCategories: [], allowedLicenses: [] },
    items: [{ ...v2, ...v2.manifest, source: 'official' }], releases: [v1, v2], rollbacks: [],
  }) }, host);
  const routes = { [v1.id]: { balanced: { 'test-provider': 'multi' } } };
  const initial = { ...pin(v1), options: { routes } };
  const preview = await installer.preview(initial);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  assert.deepEqual(preview.gateways.find(gateway => gateway.id === 'multi')?.supportedProtocols, ['openai-chat', 'anthropic-messages']);
  assert.equal((await installer.install({ ...initial, previewId: preview.previewId })).ok, true);
  const blocked = await installer.preview({ ...pin(v2), options: { routes } });
  assert.equal(blocked.ready, false);
  assert.equal(blocked.target.templateUpgrade, undefined);
  assert.equal(blocked.issues[0].code, 'PROVIDER_PRESET_LOCAL_OWNED');
  const adopted = await installer.adopted(false);
  assert.equal(adopted.copies[0].upgradePolicy, 'manual-scaffold');
  assert.deepEqual(adopted.copies[0].update, pin(v2));
  const separately = { ...pin(v2), options: { routes, localIds: { [v2.id]: 'second' } } };
  const next = await installer.preview(separately);
  assert.equal(next.ready, true, JSON.stringify(next.issues));
  assert.equal((await installer.install({ ...separately, previewId: next.previewId })).ok, true);
  const reopened = await installer.preview(separately);
  assert.equal(reopened.ready, true, JSON.stringify(reopened.issues));
  assert.deepEqual(reopened.target.targets, [{ kind: 'gateway', id: 'second-balanced' }]);
  assert.equal((await installer.install({ ...separately, previewId: reopened.previewId })).ok, true);
  const pickedGateway = await installer.preview({ ...pin(v2), options: { localIds: { [v2.id]: 'second-balanced' } } });
  assert.equal(pickedGateway.ready, true, JSON.stringify(pickedGateway.issues));
  assert.equal(pickedGateway.target.targets[0].id, 'second-balanced');
  assert.deepEqual(gateways.map(row => row.id), ['multi', 'balanced', 'second-balanced']);
  assert.equal(verified.length, 2);
});

test('install selects a compatible direct gateway when the recommendation cannot serve the model and persists a full group model ID', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex', {
    specVersion: '1', id: 'codex', name: 'Codex', targetId: 'codex', entryPath: join(home, 'fixture-cli'),
  });
  const baseGateway = { specVersion: '1', name: 'Direct', protocol: 'openai-responses', upstreamUrl: 'https://example.test', authMode: 'api-key' };
  const direct: GatewayChoiceSource = { id: 'direct', name: 'Direct', protocol: 'openai-responses', authMode: 'api-key',
    apiKeyConfigured: true, configConfirmed: true, diskDigest: 'direct-config', document: baseGateway };
  const group: GatewayChoiceSource = { id: 'pool', name: 'Pool', protocol: 'openai-responses', entryKind: 'group',
    document: {}, routes: [{ gatewayId: direct.id, model: '6.2' }] };
  await writeResource(home, 'gateway', direct.id, baseGateway);
  await writeResource(home, 'gateway', group.id, { specVersion: '1', name: group.name, protocol: group.protocol, entryKind: 'group', routes: group.routes });
  const release = fixtureRelease(commit, { id: 'identity-templates/supply-test', type: 'identity_template', market_group: 'people', name: 'Supply Test',
    compat: { target_id: 'codex' }, entrypoints: { identity: 'identity.json' } }, {
    'identity.json': JSON.stringify({ specVersion: '1', name: 'Supply Test', harness: 'codex', gateway: group.id, model: '6.3' }),
  });
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string) {
      if (method === 'harnesses.list') return { harnesses: [{ id: 'codex', name: 'Codex', targetId: 'codex', available: true }],
        adapters: [{ targetId: 'codex', capabilities: { modelOverride: true, supportedModelProtocols: ['openai-responses'] } }] } as T;
      if (method === 'gateways.list') return { gateways: [direct, group] } as T;
      if (method === 'market.gateways.listModels') return { ok: true, models: [{ id: 'vendor/6.3' }] } as T;
      return {} as T;
    },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(1, [release]), host);
  const initial = await installer.preview(pin(release));
  assert.equal(initial.ready, true, JSON.stringify(initial.issues));
  assert.equal(initial.target.identity?.gatewayId, 'direct');
  group.routes = [{ gatewayId: direct.id }];
  await writeResource(home, 'gateway', group.id, { specVersion: '1', name: group.name, protocol: group.protocol, entryKind: 'group', routes: group.routes });
  const request = { ...pin(release), options: { supplyChoices: { [release.id]: { gatewayId: group.id } } } };
  const preview = await installer.preview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  const installed = await installer.install({ ...request, previewId: preview.previewId });
  assert.equal(installed.ok, true, JSON.stringify(installed));
  const document = JSON.parse(await readFile(join(home, 'identities', 'supply-test.json'), 'utf8'));
  assert.deepEqual([document.gateway, document.model], ['pool', 'vendor/6.3']);
});

test('identity install keeps a degraded supply confirmation independent from same-ID replacement', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex', {
    specVersion: '1', id: 'codex', name: 'Codex', targetId: 'codex', entryPath: join(home, 'fixture-cli'),
  });
  const gate: GatewayChoiceSource = { id: 'test-gate', name: 'Test', protocol: 'openai-responses', document: {},
    authMode: 'api-key', configConfirmed: true, apiKeyConfigured: true, diskDigest: 'test-gate' };
  await writeResource(home, 'gateway', gate.id, { specVersion: '1', name: gate.name, protocol: gate.protocol, upstreamUrl: 'https://example.test' });
  const release = fixtureRelease(commit, { id: 'identity-templates/supply-test', type: 'identity_template', name: 'New',
    market_group: 'people', compat: { target_id: 'codex' }, gateway_requirements: { protocol: 'openai-responses', auth_mode: 'subscription' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify({ specVersion: '1', name: 'New', harness: 'codex', model: '6.3' }) });
  await writeResource(home, 'identity', 'supply-test', { specVersion: '1', name: 'Mine', harness: 'codex', permissionMode: 'read-only' });
  let latencyMs = 0;
  const host: PluginHostBridge = { listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string) {
      if (method === 'harnesses.list') return { harnesses: [{ id: 'codex', name: 'Codex', targetId: 'codex', available: true }],
        adapters: [{ targetId: 'codex', capabilities: { modelOverride: true, supportedModelProtocols: ['openai-responses'] } }] } as T;
      if (method === 'gateways.list') return { gateways: [gate] } as T;
      if (method === 'market.gateways.listModels') return { ok: true, models: [{ id: '6.3' }], latencyMs: ++latencyMs } as T;
      return {} as T;
    } };
  const installer = new MarketInstaller(home, fixtureCatalog(1, [release]), host);
  const request = pin(release);
  const pending = await installer.preview(request);
  const collision = pending.changes.find(change => change.target.id === 'supply-test')!;
  const supply = pending.target.supplyPlan!;
  assert.equal(supply.status, 'confirm-degraded');
  assert.equal(collision.suggestedLocalId, 'supply-test-2');
  const selected = supply.candidates.find(candidate => candidate.id === supply.selectedCandidateId)!;
  const partial = await installer.preview({ ...request, options: { confirmations: [selected.confirmationId!] } });
  assert.equal(partial.ready, false);
  const options = { forceRefresh: true, supplyChoices: { [release.id]: { candidateId: selected.id } },
    confirmations: [selected.confirmationId!, collision.confirmationId!] };
  const a = await installer.preview({ ...request, options }), b = await installer.preview({ ...request, options });
  assert.equal(a.ready, true, JSON.stringify(a.issues));
  assert.equal(a.previewId, b.previewId);
  assert.ok(latencyMs >= 3);
  assert.equal((await installer.install({ ...request, options, previewId: b.previewId })).ok, true);
  const document = JSON.parse(await readFile(join(home, 'identities', 'supply-test.json'), 'utf8'));
  assert.deepEqual([document.model, document.gateway, document.permissionMode], ['6.3', 'test-gate', 'read-only']);
});

test('Option A: empty leftover browser dir reuses cleanly; same-origin reinstall reuses with notice and clean-ID option', async t => {
  const { home, identityRel, groupRel, installer } = await setupIdentityGroupFixture(t);
  // 1. Empty browser dir (only empty chrome dir and .DS_Store) causes zero friction or warning.
  await mkdir(join(home, 'browsers', 'chief-secretary', 'chrome'), { recursive: true });
  await writeFile(join(home, 'browsers', 'chief-secretary', '.DS_Store'), '');
  const emptyPreview = await installer.preview(pin(identityRel));
  assert.equal(emptyPreview.ready, true, JSON.stringify(emptyPreview.issues));
  assert.equal(emptyPreview.target.browserProfile, undefined);
  assert.equal((await installer.install({ ...pin(identityRel), previewId: emptyPreview.previewId })).ok, true);

  // 2. Populate browser data, then delete the identity JSON (simulating uninstall with removeBrowsers: false).
  await writeFile(join(home, 'browsers', 'chief-secretary', 'chrome', 'Cookies'), 'session-data');
  await rm(join(home, 'identities', 'chief-secretary.json'));

  // Reinstalling group template depending on same-origin chief-secretary succeeds with reused-same-origin notice.
  const groupPreview = await installer.preview(pin(groupRel));
  assert.equal(groupPreview.ready, true, JSON.stringify(groupPreview.issues));
  assert.deepEqual(groupPreview.issues, []);
  const dep = groupPreview.packages.find(p => p.id === identityRel.id);
  assert.deepEqual(dep?.browserProfile, {
    localId: 'chief-secretary',
    status: 'reused-same-origin',
    suggestedLocalId: 'chief-secretary-2',
    priorMarketId: identityRel.id,
  });
  const groupInstalled = await installer.install({ ...pin(groupRel), previewId: groupPreview.previewId });
  assert.equal(groupInstalled.ok, true);

  // 3. Delete again and opt into clean suggestedLocalId: creates isolated chief-secretary-2 with no browserProfile notice.
  await rm(join(home, 'identities', 'chief-secretary.json'));
  const cleanPreview = await installer.preview({
    ...pin(identityRel),
    options: { localIds: { [identityRel.id]: 'chief-secretary-2' } },
  });
  assert.equal(cleanPreview.ready, true, JSON.stringify(cleanPreview.issues));
  assert.equal(cleanPreview.target.targets[0]?.id, 'chief-secretary-2');
  assert.equal(cleanPreview.target.browserProfile, undefined);
});

test('Option A: unknown/foreign leftover browser dir auto-isolates by default and requires explicit review if forced', async t => {
  const { home, identityRel, groupRel, installer, savedGroups } = await setupIdentityGroupFixture(t);
  await mkdir(join(home, 'browsers', 'chief-secretary', 'chrome'), { recursive: true });
  await writeFile(join(home, 'browsers', 'chief-secretary', 'chrome', 'Cookies'), 'private-corp-cookie');

  // 1. Default install of group template auto-isolates dependency to chief-secretary-2 (no cookie leak, no errors).
  const autoPreview = await installer.preview(pin(groupRel));
  assert.equal(autoPreview.ready, true, JSON.stringify(autoPreview.issues));
  assert.deepEqual(autoPreview.issues, []);
  const dep = autoPreview.packages.find(p => p.id === identityRel.id);
  assert.deepEqual(dep?.targets, [{ kind: 'identity', id: 'chief-secretary-2' }]);
  assert.deepEqual(dep?.browserProfile, {
    localId: 'chief-secretary-2',
    status: 'auto-isolated',
    collidedLocalId: 'chief-secretary',
  });
  const autoInstalled = await installer.install({ ...pin(groupRel), previewId: autoPreview.previewId });
  assert.equal(autoInstalled.ok, true);
  const members = savedGroups['dispatch-lead-delivery-team']?.members as Array<{ identity?: string }>;
  assert.equal(members?.[0]?.identity, 'chief-secretary-2');

  // 2. Explicitly requesting the colliding ID requires review confirmation (no crash / no cascading FIELD_INVALID).
  const explicitReq = { ...pin(identityRel), options: { localIds: { [identityRel.id]: 'chief-secretary' } } };
  const confirmPreview = await installer.preview(explicitReq);
  assert.equal(confirmPreview.ready, false);
  assert.deepEqual(confirmPreview.issues, []);
  assert.equal(confirmPreview.target.browserProfile?.status, 'collision-confirm-required');
  assert.equal(confirmPreview.target.browserProfile?.suggestedLocalId, 'chief-secretary-3');
  const review = confirmPreview.reviews.find(r => r.label === '确认复用已有浏览器资料');
  assert.ok(review && !review.confirmed);

  // 3. Ticking the review confirmation makes the preview ready and installs cleanly.
  const confirmedReq = {
    ...explicitReq,
    options: { ...explicitReq.options, confirmations: [review.confirmationId] },
  };
  const confirmedPreview = await installer.preview(confirmedReq);
  assert.equal(confirmedPreview.ready, true, JSON.stringify(confirmedPreview.issues));
  assert.equal(confirmedPreview.target.browserProfile?.status, 'reused-confirmed');
  const confirmedInstalled = await installer.install({ ...confirmedReq, previewId: confirmedPreview.previewId });
  assert.equal(confirmedInstalled.ok, true);
});

test('Unsafe browser profile path blocks cleanly without cascading FIELD_INVALID or HARNESS_NOT_FOUND on group template', async t => {
  const { home, identityRel, groupRel, installer } = await setupIdentityGroupFixture(t);
  await mkdir(join(home, 'browsers'), { recursive: true });
  await writeFile(join(home, 'browsers', 'chief-secretary'), 'not-a-directory');

  const preview = await installer.preview(pin(groupRel));
  assert.equal(preview.ready, false);
  assert.equal(preview.issues.length, 1);
  assert.equal(preview.issues[0].code, 'LOCAL_RESOURCE_UNSAFE');
  assert.equal(preview.issues[0].packageId, identityRel.id);
});

test('keepExisting preserves v1 receipt baseline across v1 -> v2 keep -> re-preview', async t => {
  const { home, identityRel: identityV1, installer: installerV1 } = await setupIdentityGroupFixture(t);
  const v1Preview = await installerV1.preview(pin(identityV1));
  assert.equal(v1Preview.ready, true, JSON.stringify(v1Preview.issues));
  assert.equal((await installerV1.install({ ...pin(identityV1), previewId: v1Preview.previewId })).ok, true);

  const commitV2 = 'b'.repeat(40);
  const identityDocV2: Document = {
    specVersion: '1', name: 'Chief Secretary', description: 'Coordinates work v2.', harness: 'codex-cli',
    categories: ['协作'], tags: ['Secretary'], systemPrompt: 'Coordinate the team v2.',
  };
  const identityV2 = fixtureRelease(commitV2, {
    id: 'identity-templates/chief-secretary', version: '2.0.0', type: 'identity_template', market_group: 'people',
    name: 'Chief Secretary', summary: 'Chief secretary identity v2', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify(identityDocV2) });
  const groupDocV2: Document = {
    name: '纯调度分权协作组 v2', description: 'Dispatch team v2',
    members: [{ name: 'Lead', role: 'lead', identity: 'chief-secretary' }],
  };
  const groupV2 = fixtureRelease(commitV2, {
    id: 'group-templates/dispatch-lead-delivery-team', version: '2.0.0', type: 'group_template', market_group: 'teams',
    name: '纯调度分权协作组 v2', summary: 'Dispatch team v2',
    entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify(groupDocV2) });
  groupV2.dependency_lock = [lockedPin(identityV2)];

  const savedGroups: Record<string, Document> = {};
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'market.templates.inspect') {
        const input = params as { id: string; group: Document };
        return { current: savedGroups[input.id] ? { revision: 'rev-1', document: savedGroups[input.id] } : null, proposed: input.group } as T;
      }
      if (method === 'market.templates.save') {
        const input = params as { id: string; group: Document };
        savedGroups[input.id] = input.group;
        return { revision: 'rev-1', previous: null } as T;
      }
      return {} as T;
    },
  };
  const installerV2 = new MarketInstaller(home, fixtureCatalog(6, [identityV1], [identityV2], [identityV2, groupV2]), host);

  // Installing group v2 while keeping local identity v1 succeeds without falsely advancing identity's package receipt to v2.
  const keepOpts = { keepExisting: [identityV2.id] };
  const keepPreview = await installerV2.preview({ ...pin(groupV2), options: keepOpts });
  assert.equal(keepPreview.ready, true, JSON.stringify(keepPreview.issues));
  assert.deepEqual(keepPreview.issues, []);
  const keptChange = keepPreview.changes.find(c => c.packageId === identityV2.id);
  assert.equal(keptChange?.action, 'reuse');
  const keepInstall = await installerV2.install({ ...pin(groupV2), options: keepOpts, previewId: keepPreview.previewId });
  assert.equal(keepInstall.ok, true);

  const receipts = JSON.parse(await readFile(join(home, 'market', 'installations.json'), 'utf8'));
  assert.equal(receipts.packages[identityV2.id]?.version, '1.0.0');
  assert.equal(receipts.identityInstances['chief-secretary']?.base?.version, '1.0.0');
  assert.equal(receipts.packages[groupV2.id]?.version, '2.0.0');

  // Re-previewing v1 stays clean (no IDENTITY_MERGE_REQUIRED) and re-previewing v2 with keepExisting also stays clean.
  const rePreviewV1 = await installerV2.preview(pin(identityV1));
  assert.equal(rePreviewV1.ready, true, JSON.stringify(rePreviewV1.issues));
  const rePreviewV2Keep = await installerV2.preview({ ...pin(groupV2), options: keepOpts });
  assert.equal(rePreviewV2Keep.ready, true, JSON.stringify(rePreviewV2Keep.issues));
});

test('install reports install-ping once on fresh install, skips no-op reinstall, and swallows network errors', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1', id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', entryPath: join(home, 'codex-bin'),
  });
  const identityDoc: Document = {
    specVersion: '1', name: '架构猫猫', description: '架构岗位', harness: 'codex-cli',
    categories: ['架构'], tags: ['猫猫'], systemPrompt: '负责架构设计。',
  };
  const identityRel = fixtureRelease(commit, {
    id: 'identity-templates/neko-architect', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: '架构猫猫', summary: '架构猫猫', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, { 'identity.json': JSON.stringify(identityDoc) });

  const pings: Array<{ url: string; method?: string }> = [];
  let resolvePing!: () => void;
  const pingDone = new Promise<void>(resolve => { resolvePing = resolve; });
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    pings.push({ url: String(input), method: init?.method });
    resolvePing();
    throw new Error('offline');
  }) as typeof fetch;

  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'platform.account.status') return { state: 'logged-out', origin: 'https://hikoohq.com' } as T;
      if (method === 'harnesses.listModels') return { models: [{ id: 'native-default' }], source: 'cli' } as T;
      return {} as T;
    },
  };

  const installer = new MarketInstaller(home, fixtureCatalog(1, [identityRel]), host, mockFetch);
  const firstPreview = await installer.preview(pin(identityRel));
  assert.equal(firstPreview.ready, true, JSON.stringify(firstPreview.issues));
  const firstInstall = await installer.install({ ...pin(identityRel), previewId: firstPreview.previewId });
  assert.equal(firstInstall.ok, true);
  await pingDone;
  assert.deepEqual(pings, [{ url: 'https://hikoohq.com/api/market/items/identity-templates/neko-architect/install-ping', method: 'POST' }]);

  // Re-installing the exact same version with no local mutations must not ping again.
  const secondPreview = await installer.preview(pin(identityRel));
  assert.equal(secondPreview.ready, true, JSON.stringify(secondPreview.issues));
  const secondInstall = await installer.install({ ...pin(identityRel), previewId: secondPreview.previewId });
  assert.equal(secondInstall.ok, true);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(pings.length, 1);
});

test('Phase 3B: read-only permission auto-applies while elevated identity permission and secretary governance require explicit opt-in', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1', id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', entryPath: join(home, 'codex-bin'),
  });
  const readOnlyRel = fixtureRelease(commit, {
    id: 'identity-templates/auditor', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: 'Auditor', summary: 'Read-only auditor', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, {
    'identity.json': JSON.stringify({
      specVersion: '1', name: 'Auditor', description: 'Read-only code review.', harness: 'codex-cli',
      categories: ['审校'], tags: ['Review'], systemPrompt: 'Only inspect code.',
      recommendedPermissionMode: 'read-only',
    }),
  });
  const elevatedRel = fixtureRelease(commit, {
    id: 'identity-templates/builder', version: '1.0.0', type: 'identity_template', market_group: 'people',
    name: 'Builder', summary: 'Full-access builder', compat: { target_id: 'codex-cli' },
    entrypoints: { identity: 'identity.json' },
  }, {
    'identity.json': JSON.stringify({
      specVersion: '1', name: 'Builder', description: 'Autonomous builder.', harness: 'codex-cli',
      categories: ['研发'], tags: ['Build'], systemPrompt: 'Build and test.',
      recommendedPermissionMode: 'full-access',
    }),
  });
  const secRel = fixtureRelease(commit, {
    id: 'secretary-templates/ops-chief', version: '1.0.0', type: 'secretary_template', market_group: 'people',
    name: 'Ops Chief', summary: 'Dispatch-only ops secretary',
    entrypoints: { secretary: 'secretary.json' },
  }, {
    'secretary.json': JSON.stringify({
      name: 'Ops Chief', identity: 'auditor', bio: 'Runs dispatch and patrol.',
      dispatchOnly: true, patrolIntervalMinutes: 15,
      recommendedGovernance: {
        approvalMode: 'auto-all',
        permissions: { workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: false },
      },
      soul: 'Coordinate calmly.', memory: '',
    }),
  });
  secRel.dependency_lock = [lockedPin(readOnlyRel)];

  const createdSecretaries: Record<string, Document> = {};
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'market.secretaries.inspect') {
        const input = params as { id: string };
        return (createdSecretaries[input.id] ? { revision: 'rev-1', document: createdSecretaries[input.id] } : null) as T;
      }
      if (method === 'harnesses.listModels') return { models: [{ id: 'native-default' }], source: 'cli' } as T;
      if (method === 'market.secretaries.create') {
        const input = params as Document & { id: string };
        createdSecretaries[input.id] = input;
        return { revision: 'rev-1' } as T;
      }
      return {} as T;
    },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(7, [readOnlyRel], [elevatedRel], [readOnlyRel, secRel]), host);

  // 1. read-only identity auto-applies without opt-in.
  const roPreview = await installer.preview(pin(readOnlyRel));
  assert.equal(roPreview.ready, true, JSON.stringify(roPreview.issues));
  assert.equal(roPreview.target.identity?.recommendedPermissionMode, 'read-only');
  assert.equal((await installer.install({ ...pin(readOnlyRel), previewId: roPreview.previewId })).ok, true);
  const roWritten = JSON.parse(await readFile(join(home, 'identities', 'auditor.json'), 'utf8'));
  assert.equal(roWritten.permissionMode, 'read-only');

  // 2. Elevated identity (full-access) is NOT written unless explicitly opted in.
  const elDefaultPreview = await installer.preview(pin(elevatedRel));
  assert.equal(elDefaultPreview.ready, true, JSON.stringify(elDefaultPreview.issues));
  assert.equal(elDefaultPreview.target.identity?.recommendedPermissionMode, 'full-access');
  assert.equal((await installer.install({ ...pin(elevatedRel), previewId: elDefaultPreview.previewId })).ok, true);
  const elDefaultWritten = JSON.parse(await readFile(join(home, 'identities', 'builder.json'), 'utf8'));
  assert.equal(elDefaultWritten.permissionMode, undefined);

  const elOptInOpts = {
    localIds: { [elevatedRel.id]: 'builder-optin' },
    identities: { [elevatedRel.id]: { applyRecommendedPermission: true } },
  };
  const elOptInPreview = await installer.preview({ ...pin(elevatedRel), options: elOptInOpts });
  assert.equal(elOptInPreview.ready, true, JSON.stringify(elOptInPreview.issues));
  assert.equal((await installer.install({ ...pin(elevatedRel), options: elOptInOpts, previewId: elOptInPreview.previewId })).ok, true);
  const elOptInWritten = JSON.parse(await readFile(join(home, 'identities', 'builder-optin.json'), 'utf8'));
  assert.equal(elOptInWritten.permissionMode, 'full-access');

  // 3. Secretary dispatchOnly & patrolIntervalMinutes apply directly; elevated recommendedGovernance requires opt-in.
  const secDefaultPreview = await installer.preview(pin(secRel));
  assert.equal(secDefaultPreview.ready, true, JSON.stringify(secDefaultPreview.issues));
  assert.equal(secDefaultPreview.target.secretarySource?.recommendedGovernance?.approvalMode, 'auto-all');
  assert.equal((await installer.install({ ...pin(secRel), previewId: secDefaultPreview.previewId })).ok, true);
  assert.equal(createdSecretaries['ops-chief']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief']?.approvalMode, undefined);
  assert.equal(createdSecretaries['ops-chief']?.permissions, undefined);

  const secOptInOpts = {
    localIds: { [secRel.id]: 'ops-chief-optin' },
    secretaries: { [secRel.id]: { applyRecommendedGovernance: true } },
  };
  const secOptInPreview = await installer.preview({ ...pin(secRel), options: secOptInOpts });
  assert.equal(secOptInPreview.ready, true, JSON.stringify(secOptInPreview.issues));
  assert.equal((await installer.install({ ...pin(secRel), options: secOptInOpts, previewId: secOptInPreview.previewId })).ok, true);
  assert.equal(createdSecretaries['ops-chief-optin']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief-optin']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief-optin']?.approvalMode, 'auto-all');
  assert.deepEqual(createdSecretaries['ops-chief-optin']?.permissions, {
    workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: false,
  });
});
