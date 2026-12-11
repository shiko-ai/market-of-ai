import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { notFound } from '@vortex-of-ai/ai-law-contracts';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import type { GatewayChoiceSource } from '@shiko-ai/system-shared';
import { MarketSupplyRefresher, gatewaySourceKey, harnessSourceKey } from './market-supply-refresh.js';

const provider = (id: string, patch: Partial<GatewayChoiceSource> = {}): GatewayChoiceSource => ({
  id, name: id, diskDigest: 'digest', protocol: 'openai-chat', entryKind: 'provider', authMode: 'none', configConfirmed: true, document: {}, ...patch,
});
const live = { ok: true, models: [{ id: '6.3' }], latencyMs: 20 };
const host = (fn: (method: string, input: { id?: string; timeoutMs?: number }) => unknown): PluginHostBridge => ({
  listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
  async callCapability<T>(_capability: string, method: string, params: unknown) {
    return await fn(method, params as { id?: string; timeoutMs?: number }) as T;
  },
});
const flush = async () => { await new Promise<void>(resolve => setImmediate(resolve)); };
const sourceKey = (id: string) => gatewaySourceKey(id, 'openai-chat');

test('refresh probes authorized providers concurrently and keeps catalog coverage explicit', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const gateways = [
    provider('hang'), provider('fast'), provider('empty'), provider('short'), provider('legacy'),
    provider('sub', { authMode: 'subscription', subscriptionAuthorized: true, defaultModel: '6.3' }),
    provider('group', { entryKind: 'group', routes: [{ gatewayId: 'fast' }] }),
    provider('unauthorized', { configConfirmed: false }),
  ];
  const calls: string[] = [];
  const refresher = new MarketSupplyRefresher(host((method, { id, timeoutMs }) => {
    if (method === 'gateways.list') return { gateways };
    if (method === 'gateways.get') return { diskDigest: 'digest', cachedModels: { fetchedAt: 'earlier', models: [{ id: '6.2' }] } };
    if (method !== 'market.gateways.listModels') return {};
    calls.push(id!);
    assert.equal(timeoutMs, 4_000);
    if (id === 'hang') return new Promise(resolve => setTimeout(() => resolve(live), 5_000));
    if (id === 'empty') return { ...live, models: [] };
    if (id === 'short') return { ...live, truncated: true };
    if (id === 'legacy') throw notFound('Method not found');
    return live;
  }));
  let settled = false;
  const work = refresher.refreshInventory().then(value => { settled = true; return value; });
  await flush();
  assert.deepEqual(calls.sort(), ['empty', 'fast', 'hang', 'legacy', 'short']);
  t.mock.timers.tick(3999);
  await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  const { catalogs, summary } = await work;
  const read = (id: string) => catalogs.get(sourceKey(id))!;
  assert.deepEqual([read('fast').state.freshness, read('fast').catalogKind], ['live', 'authoritative']);
  assert.deepEqual([read('hang').state.reason, read('hang').state.freshness, read('hang').models[0].id], ['timeout', 'cached-fallback', '6.2']);
  assert.deepEqual([read('legacy').state.reason, read('legacy').models[0].id], ['unsupported', '6.2']);
  assert.deepEqual([read('sub').state.freshness, read('sub').models[0].id], ['unsupported', '6.3']);
  assert.equal(read('empty').catalogKind, 'passthrough');
  assert.deepEqual([read('short').state.freshness, read('short').state.reason, read('short').catalogKind], ['live', 'truncated', 'cached']);
  assert.equal(summary.liveCount, 3);
  t.mock.timers.tick(1_000);
});

test('a queue of slow sources respects the six-second budget and does not launch expired probes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const gateways = Array.from({ length: 14 }, (_, i) => provider(`provider-${i}`));
  const calls: Array<number | undefined> = [];
  const refresher = new MarketSupplyRefresher(host((method, { timeoutMs }) => {
    if (method === 'gateways.list') return { gateways };
    if (method !== 'market.gateways.listModels') return {};
    calls.push(timeoutMs);
    return new Promise(() => {});
  }));
  const work = refresher.refreshInventory();
  await flush();
  assert.deepEqual(calls, Array(6).fill(4_000));
  t.mock.timers.tick(4_000);
  await flush();
  assert.deepEqual(calls.slice(6), Array(6).fill(2_000));
  t.mock.timers.tick(2_000);
  assert.equal((await work).summary.failedCount, gateways.length);
  assert.equal(calls.length, 12);
});

test('memo coalesces in-flight refreshes, expires after 20s, and respects force and disk changes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const gate = provider('only');
  let count = 0;
  let release!: (value: typeof live) => void;
  const refresher = new MarketSupplyRefresher(host(method => {
    if (method === 'gateways.list') return { gateways: [gate] };
    if (method !== 'market.gateways.listModels') return {};
    if (++count === 1) return new Promise<typeof live>(resolve => { release = resolve; });
    return live;
  }));
  const existing = Promise.all([refresher.refreshInventory(), refresher.refreshInventory()]);
  await flush();
  assert.equal(count, 1);
  release(live);
  await existing;
  t.mock.timers.tick(19_999);
  await refresher.refreshInventory();
  assert.equal(count, 1);
  t.mock.timers.tick(1);
  await refresher.refreshInventory();
  assert.equal(count, 2);
  await refresher.refreshInventory({ forceRefresh: true });
  assert.equal(count, 3);
  gate.diskDigest = 'changed';
  await refresher.refreshInventory();
  assert.equal(count, 4);
});

test('a model read from local Harness configuration does not establish a live catalog', async () => {
  const refresher = new MarketSupplyRefresher(host(method => {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'cli', name: 'CLI', targetId: 'codex', available: true }] };
    if (method === 'harnesses.listModels') return { models: [{ id: 'configured' }], source: 'config' };
    return {};
  }));
  const result = await refresher.refreshInventory();
  const catalog = result.catalogs.get(harnessSourceKey('cli'));
  assert.equal(catalog?.catalogKind, 'cached');
  assert.equal(catalog?.state.freshness, 'cached-fallback');
  assert.equal(result.summary.liveCount, 0);
});
