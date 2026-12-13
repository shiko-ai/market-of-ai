import { strict as assert } from 'node:assert';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { writeResource, type Document } from '@vortex-of-ai/ai-scroll-spec';
import { lockedPin, templateReceiptKey, type MarketInstallOptions, type MarketProtocol } from '@shiko-ai/system-shared';
import { MarketInstaller } from './market-install.js';
import { marketCallerAccess } from './market-scope.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';

import { identityOptions, ownerRpc } from './testing/owners.js';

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

async function setupIdentityGroupFixture(t: TestContext) {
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
    leadMemberId: 'lead', members: [{ id: 'lead', name: 'Lead', role: 'lead', identity: 'chief-secretary' }],
  };
  const groupRel = fixtureRelease(commit, {
    id: 'group-templates/dispatch-lead-delivery-team', version: '1.0.0', type: 'group_template', market_group: 'teams',
    name: '纯调度分权协作组', summary: 'Dispatch team',
    entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify(groupDoc) });
  groupRel.manifest.dependencies.identity_templates = [identityRel.id];
  groupRel.dependency_lock = [lockedPin(identityRel)];

  const savedGroups: Record<string, Document> = {};
  const identityListRequests: unknown[] = [];
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'identities.list') {
        identityListRequests.push(params);
        return { identities: [] } as T;
      }
      if (method === 'market.templates.apply') {
        const input = params as { id: string; document: Document };
        savedGroups[input.id] = input.document;
      }
      return await ownerRpc(home, method, params) as T;
    },
  };
  const catalog = fixtureCatalog(5, [identityRel], [identityRel, groupRel]);
  const installer = new MarketInstaller(home, catalog, host);
  const identity = { ...pin(identityRel), options: identityOptions(identityRel.id) };
  const group = { ...pin(groupRel), options: {
    ...identity.options, identityBindings: { [identityRel.id]: { mode: 'install-new' as const } },
  } };
  return { home, identityRel, installer, savedGroups, identity, group, identityListRequests };
}

for (const profile of ['empty', 'populated', 'unsafe']) {
  test(`preserves the ${profile} browser profile and assigns a fresh identity ID`, async t => {
    const { home, identityRel, installer, savedGroups, group, identityListRequests } = await setupIdentityGroupFixture(t);
    const browser = join(home, 'browsers', 'chief-secretary');
    await mkdir(browser + '-2', { recursive: true });
    if (profile === 'unsafe') await writeFile(browser, 'unsafe entry');
    else {
      await mkdir(browser);
      if (profile === 'populated') await writeFile(join(browser, 'Cookies'), 'browser data');
    }

    const explicit = { ...group, options: { ...group.options, localIds: { [identityRel.id]: 'chief-secretary' } } };
    const blocked = await installer.preview(explicit);
    const { code, field, packageId, suggestedLocalId } = blocked.issues[0];
    assert.deepEqual([blocked.ready, code, field, packageId, suggestedLocalId],
      [false, 'LOCAL_ID_BROWSER_PROFILE_EXISTS', 'localId', identityRel.id, 'chief-secretary-3']);
    const rejected = await installer.install({ ...explicit, previewId: blocked.previewId });
    assert.equal(!rejected.ok && rejected.error.code, code);
    await assert.rejects(readFile(join(home, 'market', 'installations.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(home, 'identities', 'chief-secretary.json')), { code: 'ENOENT' });

    const preview = await installer.preview(group);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.deepEqual(identityListRequests.at(-1), { includeDefault: false });
    assert.deepEqual(preview.packages.find(pkg => pkg.id === identityRel.id)?.browserProfile,
      { localId: 'chief-secretary-3', status: 'auto-isolated', collidedLocalId: 'chief-secretary' });
    assert.equal((await installer.install({ ...group, previewId: preview.previewId })).ok, true);
    const members = savedGroups['dispatch-lead-delivery-team']?.members as Array<{ identity?: string }>;
    assert.equal(members[0].identity, 'chief-secretary-3');
    if (profile === 'unsafe') assert.equal(await readFile(browser, 'utf8'), 'unsafe entry');
    else if (profile === 'populated') assert.equal(await readFile(join(browser, 'Cookies'), 'utf8'), 'browser data');
    else assert.deepEqual(await readdir(browser), []);
  });
}

test('keepExisting retains a custom identity, omits its tool subtree and advances the parent', async t => {
  const { home, identityRel: identityV1, installer: installerV1, identity } = await setupIdentityGroupFixture(t);
  const v1Preview = await installerV1.preview(identity);
  assert.equal(v1Preview.ready, true, JSON.stringify(v1Preview.issues));
  assert.equal((await installerV1.install({ ...identity, previewId: v1Preview.previewId })).ok, true);
  await writeResource(home, 'identity', 'my-chief', { name: 'My Chief', harness: 'codex-cli' });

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
  const skill = fixtureRelease(commitV2, { id: 'skills/notes', name: 'Notes', type: 'skill', market_group: 'tooling',
    entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': '---\nname: notes\ndescription: Take notes.\n---\n' });
  identityV2.manifest.dependencies.skills = [skill.id];
  identityV2.dependency_lock = [lockedPin(skill)];
  const groupDocV2: Document = {
    name: '纯调度分权协作组 v2', description: 'Dispatch team v2',
    leadMemberId: 'lead', members: [{ id: 'lead', name: 'Lead', role: 'lead', identity: 'chief-secretary' }],
  };
  const groupV2 = fixtureRelease(commitV2, {
    id: 'group-templates/dispatch-lead-delivery-team', version: '2.0.0', type: 'group_template', market_group: 'teams',
    name: '纯调度分权协作组 v2', summary: 'Dispatch team v2',
    entrypoints: { group: 'group.json' },
  }, { 'group.json': JSON.stringify(groupDocV2) });
  groupV2.manifest.dependencies.identity_templates = [identityV2.id];
  groupV2.dependency_lock = [lockedPin(identityV2), lockedPin(skill)];

  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      return await ownerRpc(home, method, params) as T;
    },
  };
  const installerV2 = new MarketInstaller(home, fixtureCatalog(6, [identityV1], [skill, identityV2, groupV2]), host);

  const keepOpts: MarketInstallOptions = { identityBindings: { [identityV2.id]: { mode: 'install-new' } },
    localIds: { [identityV2.id]: 'my-chief' }, keepExisting: [identityV2.id] };
  const keepPreview = await installerV2.preview({ ...pin(groupV2), options: keepOpts });
  assert.equal(keepPreview.ready, true, JSON.stringify(keepPreview.issues));
  assert.deepEqual(keepPreview.packages.map(pkg => pkg.id), [identityV2.id, groupV2.id]);
  const keptChange = keepPreview.changes.find(c => c.packageId === identityV2.id);
  assert.equal(keptChange?.action, 'reuse');
  const keepInstall = await installerV2.install({ ...pin(groupV2), options: keepOpts, previewId: keepPreview.previewId });
  assert.equal(keepInstall.ok, true);

  const receipts = JSON.parse(await readFile(join(home, 'market', 'installations.json'), 'utf8'));
  assert.equal(receipts.packages[identityV2.id]?.version, '1.0.0');
  assert.equal(receipts.identityInstances['chief-secretary']?.base?.version, '1.0.0');
  assert.equal(receipts.packages[groupV2.id]?.version, '2.0.0');
  assert.equal(receipts.identityInstances['my-chief'], undefined);
  assert.equal(receipts.templateInstances[templateReceiptKey('group_template', 'dispatch-lead-delivery-team')]?.bindings[identityV2.id], 'my-chief');
  await assert.rejects(readFile(join(home, 'skills', 'notes', 'SKILL.md')), { code: 'ENOENT' });

  // Re-previewing v1 stays clean (no IDENTITY_MERGE_REQUIRED) and re-previewing v2 with keepExisting also stays clean.
  const rePreviewV1 = await installerV2.preview(pin(identityV1));
  assert.equal(rePreviewV1.ready, true, JSON.stringify(rePreviewV1.issues));
  const rePreviewV2Keep = await installerV2.preview({ ...pin(groupV2), options: keepOpts });
  assert.equal(rePreviewV2Keep.ready, true, JSON.stringify(rePreviewV2Keep.issues));
});

test('model compatibility probes each shared protocol and distinguishes empty and unknown intersections', async t => {
  const home = await temporaryHome(t);
  const identity = fixtureRelease(commit, { id: 'identity-templates/lead', type: 'identity_template', name: 'Lead',
    market_group: 'people', compat: { target_id: 'codex-cli' }, entrypoints: { identity: 'identity.json' } },
  { 'identity.json': JSON.stringify({ name: 'Lead', harness: 'codex-cli' }) });
  const gateway = { id: 'multi', name: 'Multi', protocol: 'openai-chat', authMode: 'none', configConfirmed: true,
    endpoints: { 'openai-responses': { upstreamUrl: 'https://fixture.invalid' } } };
  const calls: string[] = [];
  let supportedModelProtocols: MarketProtocol[] | undefined = ['openai-chat', 'openai-responses'];
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', name: 'Codex', targetId: 'codex-cli', available: true }],
      adapters: [{ targetId: 'codex-cli', capabilities: { supportedModelProtocols } }] };
    if (method === 'gateways.list') return { gateways: [gateway] };
    if (method === 'harnessAccounts.list') return { accounts: [] };
    if (method === 'market.identities.export') return ownerRpc(home, method, params);
    assert.equal(method, 'gateways.canRunModel');
    const { protocol } = params as { protocol: string };
    calls.push(protocol);
    return { status: protocol === 'openai-responses' ? 'supported' : 'unsupported', reasonCode: 'FIXTURE' };
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [identity]), host);
  const options = identityOptions(identity.id);
  options.identities![identity.id] = { supply: { mode: 'gateway', gatewayId: gateway.id }, modelChoice: { mode: 'explicit', model: 'test-model' } };
  const preview = () => installer.preview({ ...pin(identity), options });
  assert.equal((await preview()).upgrades?.[0]?.compatibility?.model?.status, 'supported');
  assert.deepEqual(calls, ['openai-chat', 'openai-responses']);
  calls.length = 0;
  supportedModelProtocols = ['anthropic-messages'];
  const blocked = await preview();
  assert.deepEqual([blocked.ready, blocked.upgrades?.[0]?.compatibility?.model?.reasonCode,
    blocked.upgrades?.[0]?.compatibility?.model?.retainedOldValue], [false, 'GATEWAY_PROTOCOL_MISMATCH', false]);
  supportedModelProtocols = undefined;
  assert.equal((await preview()).upgrades?.[0]?.compatibility?.model?.status, 'unknown');
  assert.deepEqual(calls, []);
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
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'platform.account.status') return { state: 'logged-out', origin: 'https://hikoohq.com' } as T;
      return await ownerRpc(home, method, params) as T;
    },
  };

  const installer = new MarketInstaller(home, fixtureCatalog(1, [identityRel]), host, mockFetch);
  const identity = { ...pin(identityRel), options: identityOptions(identityRel.id) };
  const firstPreview = await installer.preview(identity);
  assert.equal(firstPreview.ready, true, JSON.stringify(firstPreview.issues));
  const firstInstall = await installer.install({ ...identity, previewId: firstPreview.previewId });
  assert.equal(firstInstall.ok, true);
  await pingDone;
  assert.deepEqual(pings, [{ url: 'https://hikoohq.com/api/market/items/identity-templates/neko-architect/install-ping', method: 'POST' }]);

  // Re-installing the exact same version with no local mutations must not ping again.
  const secondPreview = await installer.preview(identity);
  assert.equal(secondPreview.ready, true, JSON.stringify(secondPreview.issues));
  const secondInstall = await installer.install({ ...identity, previewId: secondPreview.previewId });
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
      fallbackIdentities: ['saintess', 'whale-max'],
      fallbackIdentityHints: { saintess: { name: 'Saintess' }, 'whale-max': { name: 'Whale Max' } },
      recommendedGovernance: {
        approvalMode: 'auto-all',
        permissions: { workspaceAndRepos: true, groupOperations: true, channelsAndPlugins: false },
      },
      soul: 'Coordinate calmly.', memory: '',
    }),
  });
  secRel.manifest.dependencies.identity_templates = [readOnlyRel.id];
  secRel.dependency_lock = [lockedPin(readOnlyRel)];

  const createdSecretaries: Record<string, Document> = {};
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, params?: unknown) {
      if (method === 'harnesses.list') {
        return { harnesses: [{ id: 'codex-cli', name: 'Codex CLI', targetId: 'codex-cli', available: true }] } as T;
      }
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'market.secretaries.apply') {
        const input = params as { id: string; document: Document; initialLocalOptions?: Document };
        createdSecretaries[input.id] = { ...input.document, ...input.initialLocalOptions };
      }
      return await ownerRpc(home, method, params) as T;
    },
  };
  const installer = new MarketInstaller(home, fixtureCatalog(7, [readOnlyRel], [elevatedRel], [readOnlyRel, secRel]), host);

  // 1. read-only identity auto-applies without opt-in.
  const readOnly = { ...pin(readOnlyRel), options: identityOptions(readOnlyRel.id) };
  const elevated = { ...pin(elevatedRel), options: identityOptions(elevatedRel.id) };
  const roPreview = await installer.preview(readOnly);
  assert.equal(roPreview.ready, true, JSON.stringify(roPreview.issues));
  assert.equal(roPreview.target.identity?.recommendedPermissionMode, 'read-only');
  assert.equal((await installer.install({ ...readOnly, previewId: roPreview.previewId })).ok, true);
  const roWritten = JSON.parse(await readFile(join(home, 'identities', 'auditor.json'), 'utf8'));
  assert.equal(roWritten.permissionMode, 'read-only');

  // 2. Elevated identity (full-access) is NOT written unless explicitly opted in.
  const elDefaultPreview = await installer.preview(elevated);
  assert.equal(elDefaultPreview.ready, true, JSON.stringify(elDefaultPreview.issues));
  assert.equal(elDefaultPreview.target.identity?.recommendedPermissionMode, 'full-access');
  assert.equal((await installer.install({ ...elevated, previewId: elDefaultPreview.previewId })).ok, true);
  const elDefaultWritten = JSON.parse(await readFile(join(home, 'identities', 'builder.json'), 'utf8'));
  assert.equal(elDefaultWritten.permissionMode, undefined);

  const elOptInOpts = {
    ...elevated.options, localIds: { [elevatedRel.id]: 'builder-optin' },
    identities: { [elevatedRel.id]: { ...elevated.options.identities?.[elevatedRel.id], applyRecommendedPermission: true } },
  };
  const elOptInPreview = await installer.preview({ ...pin(elevatedRel), options: elOptInOpts });
  assert.equal(elOptInPreview.ready, true, JSON.stringify(elOptInPreview.issues));
  assert.equal((await installer.install({ ...pin(elevatedRel), options: elOptInOpts, previewId: elOptInPreview.previewId })).ok, true);
  const elOptInWritten = JSON.parse(await readFile(join(home, 'identities', 'builder-optin.json'), 'utf8'));
  assert.equal(elOptInWritten.permissionMode, 'full-access');

  // 3. Secretary dispatchOnly & patrolIntervalMinutes apply directly; elevated recommendedGovernance requires opt-in.
  const sec = { ...pin(secRel), options: { identityBindings: { [readOnlyRel.id]: { mode: 'use-existing' as const, localId: 'auditor' } } } };
  const missing = await installer.preview(pin(secRel));
  assert.ok(!missing.ready && missing.issues.some(issue => issue.code === 'EXPLICIT_SELECTION_REQUIRED'));
  const secDefaultPreview = await installer.preview(sec);
  assert.equal(secDefaultPreview.ready, true, JSON.stringify(secDefaultPreview.issues));
  assert.equal(secDefaultPreview.target.secretarySource?.recommendedGovernance?.approvalMode, 'auto-all');
  assert.equal((await installer.install({ ...sec, previewId: secDefaultPreview.previewId })).ok, true);
  assert.deepEqual(createdSecretaries['ops-chief']?.fallbackIdentities, ['saintess', 'whale-max']);
  assert.deepEqual(Object.keys(createdSecretaries['ops-chief']?.fallbackIdentityHints as Document), ['saintess', 'whale-max']);
  assert.equal(createdSecretaries['ops-chief']?.dispatchOnly, true);
  assert.equal(createdSecretaries['ops-chief']?.patrolIntervalMinutes, 15);
  assert.equal(createdSecretaries['ops-chief']?.approvalMode, undefined);
  assert.equal(createdSecretaries['ops-chief']?.permissions, undefined);

  const secOptInOpts = {
    ...sec.options, localIds: { [secRel.id]: 'ops-chief-optin' },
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
