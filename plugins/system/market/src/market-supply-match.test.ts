import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessCapabilities } from '@vortex-of-ai/ai-law-contracts';
import { fingerprint } from '@shiko-ai/system-shared';
import type { GatewayChoiceSource } from '@shiko-ai/system-shared';
import { evaluateIdentitySupply, evaluateModelGroupSupport, supplyDecision, supplyModel, supplyReady } from './market-supply-match.js';
import type { SupplyEvaluationInput } from './market-supply-match.js';
import { gatewaySourceKey, harnessSourceKey } from './market-supply-refresh.js';
import type { SupplyCatalog, SupplyInventory } from './market-supply-refresh.js';

const gateway = (id: string, extra: Partial<GatewayChoiceSource> = {}): GatewayChoiceSource => ({
  id, name: id, protocol: 'openai-responses', document: {}, configConfirmed: true, authMode: 'none', diskDigest: 'digest', ...extra,
});
const group = (extra: Partial<GatewayChoiceSource>) => gateway('group', { entryKind: 'group', ...extra });
const caps = { modelOverride: true, supportedModelProtocols: ['openai-responses'] } as HarnessCapabilities;
function inventory(gateways: GatewayChoiceSource[], models: Record<string, string[]>): SupplyInventory {
  const catalogs = new Map<string, SupplyCatalog>();
  for (const [id, entries] of Object.entries(models)) {
    const kind = id === 'cli' ? 'harness' : 'gateway';
    const sourceKey = kind === 'harness' ? harnessSourceKey(id) : gatewaySourceKey(id, 'openai-responses');
    catalogs.set(sourceKey, { catalogKind: 'authoritative', models: entries.map(model => ({ id: model })),
      state: { sourceKey, id, name: id, kind, freshness: 'live', latencyMs: 12, modelCount: entries.length } });
  }
  return {
    harnesses: { harnesses: [{ id: 'cli', name: 'CLI', targetId: 'codex', available: true }], adapters: [{ targetId: 'codex', capabilities: caps }] },
    accounts: [], gateways, catalogs,
    summary: { refreshedAt: '2026-01-01', totalProbed: catalogs.size, liveCount: catalogs.size, cachedCount: 0, passthroughCount: 0,
      failedCount: 0, sources: [...catalogs.values()].map(row => row.state) },
  };
}

test('model group G1–G7 checks executable routes and their underlying catalogs', () => {
  const dynamic = { gatewayId: 'direct' }, old = { gatewayId: 'older', model: '6.2' };
  const providers = [gateway('direct'), gateway('older')];
  const inv = inventory(providers, { direct: ['6.3'], older: ['6.2'] });
  const support = (shape: Partial<GatewayChoiceSource>, supply = inv) => evaluateModelGroupSupport(group(shape), '6.3', supply);
  const virtualModels = [{ id: '6.2', routes: [old] }, { id: '6.3', exposed: false, routes: [dynamic] }];
  assert.equal(support({ virtualModels }).guardCode, 'MODEL_GROUP_VIRTUAL_MISMATCH'); // G1
  const virtual = (route: typeof dynamic) => ({ virtualModels: [{ id: '6.3', routes: [route] }] });
  const pinnedVirtual = support(virtual(old)); // G2
  assert.deepEqual([pinnedVirtual.verdict, pinnedVirtual.guardCode], ['passthrough-unverified', 'MODEL_GROUP_ROUTE_PINNED_DIFF']);
  assert.equal(support(virtual(dynamic)).verdict, 'supported-live'); // G3
  assert.equal(support({ routes: [old] }).guardCode, 'MODEL_GROUP_ROUTE_PINNED_MISMATCH'); // G4
  const mixed = support({ routes: [old, dynamic] }); // G5
  assert.deepEqual([mixed.verdict, mixed.guardCode], ['passthrough-unverified', 'MODEL_GROUP_MIXED_PINNED_ROUTES']);
  assert.equal(support({ routes: [dynamic, { ...old, enabled: false }] }).verdict, 'supported-live'); // G6
  assert.equal(support({ routes: [dynamic] }, inventory(providers, { direct: ['6.2'] })).guardCode, 'MODEL_GROUP_NO_MODEL_ROUTE');
  const closed = support({ routes: [dynamic] }, inventory([gateway('direct', { models: [{ id: '6.2' }] })], { direct: ['6.3'] }));
  assert.equal(closed.guardCode, 'MODEL_GROUP_NO_MODEL_ROUTE');
  const unready = support({ routes: [{ gatewayId: 'unknown' }] }); // G7
  assert.equal(unready.verdict, 'unsupported');
  assert.equal(unready.guardDetail?.code, 'MODEL_GROUP_NO_READY_ROUTE');
  assert.equal(support(virtual(dynamic), inventory([gateway('direct', { defaultModel: '6.2' })], { direct: ['6.2', '6.3'] })).guardCode,
    'MODEL_GROUP_ROUTE_PINNED_DIFF');
});

test('install and upgrade share matching, current compatible supply sorts first, and degraded supply requires a stable confirmation', () => {
  const direct = gateway('direct', { authMode: 'api-key', apiKeyConfigured: true });
  const old = gateway('old');
  const inv = inventory([direct, old], { direct: ['vendor/6.3'], old: ['6.2'], cli: ['6.3'] });
  const base: SupplyEvaluationInput = { subjectId: 'unit', mode: 'install', targetCommit: 'target', targetModel: '6.3', recommendedTargetId: 'codex' };
  const evaluate = (options: Partial<SupplyEvaluationInput>, supply = inv) => evaluateIdentitySupply({ ...base, ...options }, supply, fingerprint);
  assert.equal(evaluate({}).status, 'green-reuse');
  const currentBinding = { harnessId: 'cli', gatewayId: 'direct' };
  const valid = evaluate({ mode: 'upgrade', currentBinding });
  assert.equal(valid.status, 'green-reuse');
  assert.equal(valid.candidates[0].gatewayId, 'direct');
  const change = { mode: 'upgrade' as const, currentBinding: { harnessId: 'cli', gatewayId: 'old' },
    userChoice: { gatewayId: 'direct' }, recommendedAuthMode: 'subscription' as const };
  const degraded = evaluate(change);
  assert.equal(degraded.status, 'confirm-degraded');
  assert.equal(supplyReady(degraded), false);
  const token = degraded.candidates.find(candidate => candidate.id === degraded.selectedCandidateId)!.confirmationId!;
  const confirmed = evaluate({ ...change, confirmations: [token] });
  assert.equal(supplyReady(confirmed), true);
  inv.summary.refreshedAt = '2026-02-01';
  for (const source of inv.summary.sources) {
    source.latencyMs = 199;
    source.cachedAt = '2026-01-31';
  }
  assert.deepEqual(supplyDecision(evaluate(change), inv), supplyDecision(degraded, inv));
  assert.equal(evaluate(change).candidates.find(candidate => candidate.id === degraded.selectedCandidateId)!.confirmationId, token);
  const before = fingerprint(supplyDecision(degraded, inv));
  direct.diskDigest = 'other';
  assert.notEqual(fingerprint(supplyDecision(evaluate(change), inv)), before);
  assert.equal(supplyReady(evaluate({ ...change, confirmations: [token] })), false);
  const noSupply = inventory([old], { old: ['6.2'], cli: ['6.2'] });
  assert.equal(evaluate({ mode: 'upgrade', currentBinding: change.currentBinding }, noSupply).status, 'no-supply');
  const keep = evaluate({ mode: 'upgrade', currentBinding: change.currentBinding, userChoice: { keepLocalModel: true } }, noSupply);
  assert.equal(supplyReady(keep), true);
  assert.equal(keep.keepLocalModelAllowed, true);
});

test('virtual aliases use the exact exposed ID in the persisted binding', () => {
  const vm = group({ virtualModels: [{ id: 'vendor/6.3', routes: [{ gatewayId: 'direct', model: '6.3' }] }] });
  const inv = inventory([gateway('direct'), vm], { direct: ['6.3'], cli: ['6.2'] });
  const plan = evaluateIdentitySupply({ mode: 'upgrade', subjectId: 'local', targetCommit: 'target', targetModel: '6.3',
    currentBinding: { harnessId: 'cli', gatewayId: vm.id } }, inv, fingerprint);
  assert.equal(plan.status, 'green-reuse');
  assert.equal(supplyModel(plan), 'vendor/6.3');
});

test('provider matching uses the endpoint that the selected model will actually run on', () => {
  const multi = gateway('multi', { protocol: 'openai-chat', endpoints: {
    'openai-responses': { upstreamUrl: 'https://example.test/native', models: [{ id: 'vendor/6.3', requestModel: '6.3' }] },
  } });
  const inv = inventory([multi], { multi: ['6.3'] });
  inv.harnesses.adapters![0] = { targetId: 'codex', capabilities: { ...caps, supportedModelProtocols: ['openai-chat', 'openai-responses'] } };
  const input: SupplyEvaluationInput = { mode: 'upgrade', subjectId: 'local', targetCommit: 'target', targetModel: '6.3',
    currentBinding: { harnessId: 'cli', gatewayId: multi.id }, requiredProtocol: 'openai-responses' };
  const plan = evaluateIdentitySupply(input, inv, fingerprint);
  assert.equal(plan.status, 'green-reuse');
  assert.equal(plan.candidates[0].protocol, 'openai-responses');
  assert.equal(supplyModel(plan), 'vendor/6.3');
});

test('ordinary groups distinguish the requested alias from the model sent to the provider', () => {
  const provider = gateway('direct', { models: [{ id: '6.3', requestModel: '6.2' }] });
  const grouped = group({ routes: [{ gatewayId: provider.id }] });
  const inv = inventory([provider, grouped], { direct: ['6.2'] });
  const input: SupplyEvaluationInput = { mode: 'upgrade', subjectId: 'local', targetCommit: 'target', targetModel: '6.3',
    currentBinding: { harnessId: 'cli', gatewayId: grouped.id }, userChoice: { gatewayId: grouped.id } };
  const plan = evaluateIdentitySupply(input, inv, fingerprint);
  assert.equal(plan.status, 'confirm-degraded');
  assert.equal(supplyReady(plan), false);
  const selected = plan.candidates.find(row => row.id === plan.selectedCandidateId)!;
  assert.equal(selected.guardDetail?.code, 'MODEL_GROUP_MODEL_ALIAS');
  assert.equal(selected.guardDetail.params?.upstreamModel, '6.2');
  assert.equal(supplyModel(plan), '6.3');
  assert.equal(supplyReady(evaluateIdentitySupply({ ...input, confirmations: [selected.confirmationId!] }, inv, fingerprint)), true);
});

test('ordinary groups write the full model ID from the live directory for a dynamic route', () => {
  const provider = gateway('direct');
  const grouped = group({ routes: [{ gatewayId: provider.id }] });
  const inv = inventory([provider, grouped], { direct: ['vendor/6.3'] });
  const plan = evaluateIdentitySupply({ mode: 'upgrade', subjectId: 'local', targetCommit: 'target', targetModel: '6.3',
    currentBinding: { harnessId: 'cli', gatewayId: grouped.id } }, inv, fingerprint);
  assert.equal(plan.status, 'green-reuse');
  assert.equal(supplyModel(plan), 'vendor/6.3');
});

test('an incompatible recommended group leaves live direct supply selectable', () => {
  const provider = gateway('direct', { authMode: 'api-key', apiKeyConfigured: true });
  const grouped = group({ routes: [{ gatewayId: provider.id, model: '6.2' }] });
  const inv = inventory([provider, grouped], { direct: ['6.3'] });
  const plan = evaluateIdentitySupply({ mode: 'install', subjectId: 'new', targetCommit: 'target', targetModel: '6.3',
    recommendedGatewayId: grouped.id }, inv, fingerprint);
  assert.equal(plan.status, 'green-reuse');
  assert.equal(plan.candidates.find(row => row.id === plan.selectedCandidateId)?.gatewayId, provider.id);
});

test('an available native harness with no verified directory requires confirmation for the default model', () => {
  const input: SupplyEvaluationInput = { mode: 'install', subjectId: 'new', targetCommit: 'target' };
  const unverified = inventory([], {});
  const plan = evaluateIdentitySupply(input, unverified, fingerprint);
  assert.equal(plan.status, 'confirm-degraded');
  assert.equal(plan.candidates[0].guardDetail?.code, 'SUPPLY_LOGIN_UNVERIFIED');
  assert.equal(supplyReady(plan), false);
  assert.equal(supplyReady(evaluateIdentitySupply({ ...input, confirmations: [plan.candidates[0].confirmationId!] }, unverified, fingerprint)), true);
  assert.equal(evaluateIdentitySupply(input, inventory([], { cli: ['6.3'] }), fingerprint).status, 'green-reuse');
});
