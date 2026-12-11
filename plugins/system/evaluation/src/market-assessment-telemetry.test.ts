import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { HarnessTurnResult } from '@vortex-of-ai/ai-law-contracts';
import { assessmentTelemetry } from './market-assessment-telemetry.js';

const turn: HarnessTurnResult = { messageId: 'one', nativeSessionId: 'session', complete: true, accepted: true,
  metrics: { contextUsedTokens: 900 } };

test('uses reported zero and omits a counter when any completed turn lacks evidence', () => {
  const first: HarnessTurnResult = { ...turn, toolObservable: true, toolCalls: [],
    turnUsage: { source: 'native', inputTokens: 11, outputTokens: 3, totalTokens: 14, cachedInputTokens: 0 } };
  assert.deepEqual(assessmentTelemetry([first], 0), {
    metrics: { duration_sec: 0, token_usage: { input_tokens: 11, output_tokens: 3, total_tokens: 14, cached_input_tokens: 0 } },
    environment: { turn_count: 1, tool_call_count: 0, usage_scope: 'subject_turns_only', usage_source: 'native' },
  });
  const partial: HarnessTurnResult = { ...turn, toolObservable: false, turnUsage: { source: 'native', inputTokens: 4, outputTokens: 2 } };
  assert.deepEqual(assessmentTelemetry([first, partial], 2), {
    metrics: { duration_sec: 2, token_usage: { input_tokens: 15, output_tokens: 5 } },
    environment: { turn_count: 2, usage_scope: 'subject_turns_only', usage_source: 'native' },
  });
  assert.deepEqual(assessmentTelemetry([first, turn], 1), { metrics: { duration_sec: 1 }, environment: { turn_count: 2 } });
});
