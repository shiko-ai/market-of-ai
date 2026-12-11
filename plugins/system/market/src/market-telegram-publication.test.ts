import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { MarketTelegramPublication } from './market-telegram-publication.js';
import { marketPlugin as aiPathPlugin } from './plugin.js';
test('Telegram trial access comes from the server and its RPCs exclude confirmation', async () => {
  const prefix = 'market.publish.telegram.';
  const methods = aiPathPlugin.manifest.capabilities?.find(cap => cap.name === 'market')?.methods;
  assert.deepEqual(methods?.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)).sort(),
    ['access', 'load', 'preview', 'review', 'saveFiles', 'select']);
  let user: { id: string } | undefined;
  const host = { async callCapability(capability: string, method: string, request: Record<string, unknown>) {
    if (method === 'platform.account.status') return { origin: 'https://market.example', state: user ? 'logged-in' : 'logged-out', user };
    assert.deepEqual([capability, method, request.endpoint, request.body],
      ['shiko.core', 'platform.account.request', 'market.submissions.inspect', { type: 'channel_plugin' }]);
    return { status: 200, body: { can_submit: false } };
  } } as unknown as PluginHostBridge;
  const publication = new MarketTelegramPublication('/unused', host);
  await assert.rejects(publication.access(), { details: { code: 'MARKET_LOGIN_REQUIRED' } });
  user = { id: '73' };
  assert.deepEqual(await publication.access(), { can_submit: false });
});
