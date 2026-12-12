import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { exportableMcpChange, mcpDifferences } from './market-mcp-diff.js';

test('MCP contributions expose public configuration and exclude credentials and local destinations', () => {
  const slug = 'docs-search';
  const base = { headers: { 'X-Locale': 'zh', Authorization: { $secret: 'mcp/docs-search/Authorization' } } };
  const local = { headers: { 'X-Locale': 'en', Authorization: 'private value' } };
  const changes = mcpDifferences(base, local);
  assert.deepEqual(changes.filter(change => exportableMcpChange(change, slug)), [
    { path: ['headers', 'X-Locale'], before: 'zh', after: 'en' },
  ]);
  for (const [address, expected] of [
    ['https://mcp.example.com/v2', true], ['https://127.0.0.1/v2', false],
    ['https://mcp.example.com/v2?token=fixture', false],
  ] as const) {
    const [change] = mcpDifferences({ url: 'https://mcp.example.com/v1' }, { url: address });
    assert.equal(exportableMcpChange(change, slug), expected);
  }
});
