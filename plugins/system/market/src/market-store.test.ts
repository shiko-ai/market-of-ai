import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCallerAllowed } from '@vortex-of-ai/ai-tide-core/plugin';
import type { MarketCatalogItem, MarketUpdateStatus } from '@vortex-of-ai/ai-law-contracts';
import type { CatalogIndex, VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { UnifiedMarketStore, MARKET_STORE_METHODS } from './market-store.js';
import { fixtureRelease } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';

test('UnifiedMarketStore handles base tracking, 3-way merge preview, and public packaging', async (t) => {
  const home = await temporaryHome(t);
  const store = new UnifiedMarketStore(home, async <T>() => ({} as T));
  const methods = store.rpcMethods();
  assert.deepEqual(Object.keys(methods).sort(), [...MARKET_STORE_METHODS].sort());

  const prepared = await methods['market.publish.prepare'].handler(
    {
      kind: 'identity-template',
      id: 'reviewer',
      version: '1.0.0',
      categories: ['研发'],
      payload: { specVersion: '1', name: 'Reviewer', model: 'gpt-5', systemPrompt: 'Review code.' },
    },
    { callerKind: 'host', callerId: 'host' },
  ) as { fingerprint: string; payload: Record<string, unknown> };
  assert.ok(prepared.fingerprint);

  const key = { kind: 'identity-template' as const, localId: 'my-reviewer' };
  const record = {
    specVersion: '1' as const,
    provenance: {
      marketId: 'official',
      resourceKind: 'identity-template' as const,
      upstreamId: 'reviewer',
      upstreamPath: 'identity-templates/reviewer.json',
      baseVersion: '1.0.0',
      baseFingerprint: prepared.fingerprint,
      forkedAt: '2026-12-11T00:00:00.000Z',
    },
    basePayload: prepared.payload,
  };
  await methods['market.base.save'].handler({ ...key, record }, { callerKind: 'host', callerId: 'host' });
  const loaded = await methods['market.base.get'].handler(key, { callerKind: 'host', callerId: 'host' }) as { specVersion: string };
  assert.equal(loaded.specVersion, '1');

  const plan = await methods['market.merge.preview'].handler(
    {
      ...key,
      localPayload: { ...prepared.payload, model: 'gpt-5-mini' },
      upstreamPayload: { ...prepared.payload, systemPrompt: 'Review code thoroughly.' },
    },
    { callerKind: 'host', callerId: 'host' },
  ) as { conflicts: unknown[]; merged: Record<string, unknown> };
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.merged.model, 'gpt-5-mini');
  assert.equal(plan.merged.systemPrompt, 'Review code thoroughly.');

  await methods['market.base.remove'].handler(key, { callerKind: 'host', callerId: 'host' });
  assert.equal(await methods['market.base.get'].handler(key, { callerKind: 'host', callerId: 'host' }), null);

  // S3: community / unprivileged plugins must be rejected from market.* RPCs,
  // and evaluation holds read-only access (no base writes or publish prep).
  const readOnlyMethods = new Set(['market.catalog.list', 'market.catalog.get', 'market.updates.check', 'market.base.get']);
  const ctx = { pluginId: 'shiko.market' } as Parameters<typeof isCallerAllowed>[2];
  for (const name of MARKET_STORE_METHODS) {
    const access = methods[name].access;
    assert.equal(isCallerAllowed(access, { callerKind: 'host', callerId: 'host' }, ctx), true);
    assert.equal(isCallerAllowed(access, { callerKind: 'plugin', callerId: 'shiko.path-of-ai', callerPrivileges: ['identity-auth'] }, ctx), true);
    assert.equal(
      isCallerAllowed(access, { callerKind: 'plugin', callerId: 'shiko.evaluation', callerPrivileges: ['evaluation'] }, ctx),
      readOnlyMethods.has(name),
    );
    assert.equal(isCallerAllowed(access, { callerKind: 'plugin', callerId: 'shiko.as-ai-has-written', callerPrivileges: ['groups'] }, ctx), true);
    assert.equal(isCallerAllowed(access, { callerKind: 'plugin', callerId: 'community.rogue' }, ctx), false);
    assert.equal(isCallerAllowed(access, { callerKind: 'plugin', callerId: 'community.rogue', callerPrivileges: [] }, ctx), false);
  }
});

test('UnifiedMarketStore reads accepted MarketCatalog for catalog.list, catalog.get, and install->checkUpdates', async (t) => {
  const home = await temporaryHome(t);
  const commitV1 = '1'.repeat(40);
  const commitV2 = '2'.repeat(40);

  let currentVersion: '1.0.0' | '1.1.0' = '1.0.0';
  const buildPackages = (): VerifiedMarketPackage[] => {
    const commit = currentVersion === '1.0.0' ? commitV1 : commitV2;
    const skillText = currentVersion === '1.0.0'
      ? '---\nname: demo-skill\ndescription: v1 skill\n---\n# Body v1\n'
      : '---\nname: demo-skill\ndescription: v2 skill\n---\n# Body v2\n';
    const mcpDoc = {
      specVersion: '1', name: 'Demo MCP', transport: 'stdio',
      command: 'npx', args: currentVersion === '1.0.0' ? ['@demo/mcp@1'] : ['@demo/mcp@2'],
    };
    const presetDoc = {
      specVersion: '1', name: 'Demo Gateway',
      supportedProtocols: ['openai-responses'], defaultAuthMode: 'api-key',
      defaultUpstreamUrl: currentVersion === '1.0.0' ? 'https://api.v1.example/v1' : 'https://api.v2.example/v1',
    };
    return [
      fixtureRelease(commit, {
        id: 'skills/demo-skill', type: 'skill', market_group: 'tools', name: 'Demo Skill', version: currentVersion,
        categories: ['研发'], entrypoints: { skill: 'payload/SKILL.md' },
      }, { 'payload/SKILL.md': skillText, 'readme.md': '# Demo Skill\n' }),
      fixtureRelease(commit, {
        id: 'mcps/demo-mcp', type: 'mcp', market_group: 'tools', name: 'Demo MCP', version: currentVersion,
        categories: ['研发'], entrypoints: { mcp: 'mcp.json' },
      }, { 'mcp.json': JSON.stringify(mcpDoc) }),
      fixtureRelease(commit, {
        id: 'provider-presets/demo-gw', type: 'provider_preset', market_group: 'providers', name: 'Demo Gateway', version: currentVersion,
        categories: ['模型网关'], entrypoints: { preset: 'preset.json' },
      }, { 'preset.json': JSON.stringify(presetDoc) }),
    ];
  };

  const toCatalogItem = (pkg: VerifiedMarketPackage): CatalogIndex['items'][number] => ({
    id: pkg.id, type: pkg.manifest.type, name: pkg.manifest.name, version: pkg.version,
    summary: pkg.manifest.summary, owner_github: pkg.manifest.owner_github, source: pkg.source ?? 'official',
    market_group: pkg.id.split('/')[0], path: pkg.path, dependency_lock: pkg.dependency_lock,
    categories: pkg.manifest.categories, tags: pkg.manifest.tags,
    dependencies: pkg.manifest.dependencies, compat: pkg.manifest.compat, entrypoints: pkg.manifest.entrypoints,
    commit_sha: pkg.commit_sha, content_sha256: pkg.content_sha256,
  });

  const acceptedCatalog = {
    acceptedIndex: async (): Promise<CatalogIndex> => ({
      items: buildPackages().map(toCatalogItem),
      releases: [],
      rollbacks: [],
    } as unknown as CatalogIndex),
    acceptedPackage: async (id: string) => {
      const pkg = buildPackages().find(p => p.id === id);
      return pkg ? { item: toCatalogItem(pkg), pkg } : null;
    },
  };

  const store = new UnifiedMarketStore(
    home,
    async <T>() => ({} as T),
    async () => { throw new Error('Should not fetch legacy catalog/index.json when acceptedCatalog is active'); },
    acceptedCatalog,
  );
  const methods = store.rpcMethods();
  const host = { callerKind: 'host' as const, callerId: 'host' };

  // 1) Browse list & get from accepted catalog (covers hand-of-ai skill/mcp + gate-of-ai provider-preset)
  const listed = await methods['market.catalog.list'].handler({}, host) as { items: MarketCatalogItem[] };
  assert.deepEqual(listed.items.map(i => `${i.resourceKind}:${i.id}@${i.version}`).sort(), [
    'mcp:demo-mcp@1.0.0',
    'provider-preset:demo-gw@1.0.0',
    'skill:demo-skill@1.0.0',
  ]);

  const installedSkill = await methods['market.catalog.get'].handler({ resourceKind: 'skill', id: 'demo-skill' }, host) as { item: MarketCatalogItem; payload: Record<string, unknown> };
  const installedMcp = await methods['market.catalog.get'].handler({ resourceKind: 'mcp', id: 'demo-mcp' }, host) as { item: MarketCatalogItem; payload: Record<string, unknown> };
  const installedGw = await methods['market.catalog.get'].handler({ resourceKind: 'provider-preset', id: 'demo-gw' }, host) as { item: MarketCatalogItem; payload: Record<string, unknown> };
  assert.equal(installedSkill.item.fingerprint, listed.items.find(i => i.id === 'demo-skill')?.fingerprint);

  // 2) Immediately after install: checkUpdates reports no updates
  const tracked = [
    { localId: 'demo-skill', resourceKind: 'skill' as const, marketId: 'official', upstreamId: 'demo-skill', baseVersion: installedSkill.item.version, baseFingerprint: installedSkill.item.fingerprint },
    { localId: 'demo-mcp', resourceKind: 'mcp' as const, marketId: 'official', upstreamId: 'demo-mcp', baseVersion: installedMcp.item.version, baseFingerprint: installedMcp.item.fingerprint },
    { localId: 'demo-gw', resourceKind: 'provider-preset' as const, marketId: 'official', upstreamId: 'demo-gw', baseVersion: installedGw.item.version, baseFingerprint: installedGw.item.fingerprint },
  ];
  const check1 = await methods['market.updates.check'].handler({ items: tracked }, host) as { items: MarketUpdateStatus[] };
  assert.equal(check1.items.every(r => r.hasUpdate === false && !r.missingUpstream), true);

  // 3) Advance accepted catalog to v1.1.0: checkUpdates detects updates and fingerprints match catalog.get
  currentVersion = '1.1.0';
  const check2 = await methods['market.updates.check'].handler({ items: tracked }, host) as { items: MarketUpdateStatus[] };
  assert.equal(check2.items.every(r => r.hasUpdate === true && r.upstreamVersion === '1.1.0'), true);
  const updatedGw = await methods['market.catalog.get'].handler({ resourceKind: 'provider-preset', id: 'demo-gw' }, host) as { item: MarketCatalogItem };
  assert.equal(updatedGw.item.fingerprint, check2.items.find(r => r.localId === 'demo-gw')?.upstreamFingerprint);
});
