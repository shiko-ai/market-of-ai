import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessmentCheckResult, scenarioCheck } from '../dist/market-secretary-assessment.js';

const cases = JSON.parse(await readFile(new URL('fixtures/assessment-check-vectors.json', import.meta.url), 'utf8'));

test('the common assessment vectors preserve missing, UTF-8 and exact contents', () => {
  for (const { id, rule, text, bytes_hex, expected } of cases.cases) {
    const value = scenarioCheck.parse({ file: 'result.txt', id, ...rule });
    const bytes = bytes_hex ? Buffer.from(bytes_hex, 'hex') : text === undefined ? undefined : Buffer.from(text);
    assert.equal(assessmentCheckResult(value, bytes).status, expected, id);
  }
  for (const rule of cases.invalid_rules) {
    assert.equal(scenarioCheck.safeParse({ file: 'result.txt', id: 'invalid', ...rule }).success, false, JSON.stringify(rule));
  }
});

const { assessmentCostSide, assessmentCostSummary, turnCost } = await import('../dist/market-assessment-telemetry.js');
const a = (amount, responseIds, nativeSessionId = 'seat-native') => ({
  nativeSessionId, turnUsage: { source: 'opencode_assistant_messages', responseIds,
    estimatedCost: { amount, currency: 'USD', source: 'opencode_assistant_message_cost', responseIds } },
});

test('optional costs retain reported zero, isolate sessions and mark repeated or missing responses', () => {
  const observed = assessmentCostSummary([a(0, ['response']), a(0.02, ['response'], 'other-seat'),
    a(0.02, ['response', 'extra']), { nativeSessionId: 'seat-native' }]);
  assert.deepEqual(observed, { amount: 0.02, observed_turns: 2, total_turns: 4,
    sources: ['opencode_assistant_message_cost'], response_ids: ['response'] });
  assert.deepEqual(assessmentCostSide(observed), { amount: 0.02, currency: 'USD', basis: 'adapter_estimated',
    source: 'opencode_assistant_message_cost', response_ids: ['response'], covered_turns: 2, total_turns: 4 });
  assert.equal(assessmentCostSummary([a(0, ['explicit-zero'])]).amount, 0);
  assert.deepEqual(assessmentCostSummary([{ nativeSessionId: 'seat-native' }]),
    { observed_turns: 0, total_turns: 1, sources: [], response_ids: [] });
  const wrong = a(1, ['id']);
  wrong.turnUsage.responseIds = ['other'];
  assert.equal(turnCost(wrong.turnUsage), undefined);
});
