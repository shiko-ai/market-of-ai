import type { HarnessTurnResult, HarnessTurnUsage } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import { fullCommit } from '@shiko-ai/system-shared';

const count = z.number().int().nonnegative();
const counts = {
  input_tokens: count.optional(), output_tokens: count.optional(), total_tokens: count.optional(),
  cached_input_tokens: count.optional(), cache_write_input_tokens: count.optional(), reasoning_output_tokens: count.optional(),
};
const counters = {
  input_tokens: 'inputTokens', output_tokens: 'outputTokens', total_tokens: 'totalTokens',
  cached_input_tokens: 'cachedInputTokens', cache_write_input_tokens: 'cacheWriteInputTokens',
  reasoning_output_tokens: 'reasoningOutputTokens',
} as const;
const entries = Object.entries(counters) as Array<[keyof typeof counters, (typeof counters)[keyof typeof counters]]>;
const nonempty = z.string().trim().min(1);

export const assessmentMetrics = z.object({ duration_sec: count.max(2147483647).optional(),
  token_usage: z.object(counts).optional(), cost_amount: z.number().nonnegative().max(99999999.9999).optional(),
  cost_currency: z.string().max(3).optional() });

export const assessmentUsedItem = z.object({ item_id: nonempty, commit_sha: fullCommit,
  type: z.enum(['identity_template', 'skill', 'mcp']), role: z.enum(['identity_template', 'member_identity', 'skill', 'mcp']) });

const fileDigest = z.object({ path: nonempty, size_bytes: count, sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const skillTurn = z.object({
  turn_index: z.number().int().positive(), seat_id: nonempty, session_id: nonempty,
  native_session_id: nonempty, native_turn_id: nonempty.optional(),
  provided_files: z.array(fileDigest.extend({ input_byte_offset: count })),
  tool_call_count: count.optional(),
  native_reads: z.array(z.object({ path: nonempty, call_id: nonempty, source_line: z.number().int().positive(),
    output_line: z.number().int().positive() })).optional(),
  native_reads_complete: z.boolean().optional(),
}).refine(turn => turn.native_reads_complete !== false || !!turn.native_reads?.length);
export const skillDelivery = z.object({ local_id: nonempty, target_id: nonempty,
  available_files: z.array(fileDigest), turns: z.array(skillTurn) });
export type SkillTurn = z.infer<typeof skillTurn>;
const receiptFields = z.object({
  item_id: nonempty, item_type: z.enum(['skill', 'mcp']), version: nonempty, commit_sha: fullCommit,
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/), installed: z.literal(true), evidence_ref: nonempty,
});
export const equipmentReceipt = receiptFields.extend({ invoked: z.boolean().optional(), invocation_count: count.optional(),
  skill_delivery: skillDelivery.optional() }).refine(row =>
  (!row.skill_delivery || row.item_type === 'skill') && (row.invocation_count === undefined
    ? !!row.skill_delivery && (row.invoked === undefined ||
      row.invoked === true && row.skill_delivery.turns.some(turn => turn.native_reads?.length))
    : row.invoked === (row.invocation_count > 0) && !row.skill_delivery?.turns.some(turn => turn.native_reads_complete === false)));
export type EquipmentReceipt = z.infer<typeof equipmentReceipt>;
const money = z.number().nonnegative().max(99999999.9999);
const estimatedCost = z.object({ amount: money, currency: z.literal('USD'), source: nonempty,
  responseIds: z.array(nonempty).nonempty() });
const coverage = z.object({ observed_turns: count, total_turns: count });
const sideCost = z.object({
  amount: money.optional(), currency: z.string().length(3).optional(),
  basis: z.enum(['reported', 'adapter_estimated', 'adapter_estimate', 'missing']).optional(), source: nonempty.optional(),
  covered_turns: count.optional(), total_turns: count.optional(), response_ids: z.array(nonempty).optional(),
});
export const assessmentCost = z.object({
  source: nonempty.optional(), pricing_basis: nonempty.optional(), evidence_ref: nonempty.optional(),
  missing_fields: z.array(nonempty), currency: z.string().length(3).optional(),
  subject_token_usage: z.object(counts).optional(), judge_token_usage: z.object(counts).optional(),
  subject_cost_amount: money.optional(), judge_cost_amount: money.optional(), total_cost_amount: money.optional(),
  subject_cost: sideCost.optional(), judge_cost: sideCost.optional(),
});
export type AssessmentCost = z.infer<typeof assessmentCost>;

export function turnCost(usage: (HarnessTurnUsage & { estimatedCost?: unknown }) | undefined) {
  const parsed = estimatedCost.safeParse(usage?.estimatedCost);
  if (!parsed.success) return;
  const { amount, currency, source, responseIds } = parsed.data;
  const ids = new Set(responseIds);
  if (ids.size !== responseIds.length || usage?.responseIds &&
      (usage.responseIds.length !== ids.size || usage.responseIds.some(id => !ids.has(id)))) return;
  return { amount, currency, source, response_ids: responseIds };
}

export function assessmentCostSummary(replies: HarnessTurnResult[]) {
  const seen = new Set<string>();
  const sources = new Set<string>();
  const responseIds = new Set<string>();
  let units = 0, observed = 0;
  for (const reply of replies) {
    const cost = turnCost(reply.turnUsage);
    if (!cost || !reply.nativeSessionId) continue;
    const keys = cost.response_ids.map(id => JSON.stringify([reply.nativeSessionId, id]));
    if (keys.some(key => seen.has(key))) continue;
    keys.forEach(key => seen.add(key));
    units += cost.amount;
    sources.add(cost.source);
    cost.response_ids.forEach(id => responseIds.add(id));
    observed++;
  }
  return {
    ...(observed && money.safeParse(units).success && { amount: units }),
    observed_turns: observed, total_turns: replies.length, sources: [...sources], response_ids: [...responseIds],
  };
}

export function assessmentCostSide(summary: ReturnType<typeof assessmentCostSummary>): z.infer<typeof sideCost> {
  return {
    ...(summary.amount !== undefined ? { amount: summary.amount, currency: 'USD', basis: 'adapter_estimated',
      source: summary.sources.join(', '), response_ids: summary.response_ids } : { basis: 'missing' }),
    covered_turns: summary.observed_turns, total_turns: summary.total_turns,
  };
}

const lockedSeat = z.object({
  seat_id: nonempty, member_name: nonempty, role: nonempty, identity_item_id: nonempty,
  identity_version: nonempty, identity_commit_sha: fullCommit, identity_content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const assessmentEnvironment = z.object({
  ai_tool: nonempty.optional(), ai_tool_version: nonempty.optional(), actual_models: z.array(nonempty).optional(),
  judge_model: nonempty.optional(), turn_count: count.optional(), tool_call_count: count.optional(),
  usage_scope: z.literal('subject_turns_only').optional(), usage_source: nonempty.optional(),
  cost_coverage: z.object({ subject: coverage, judge: coverage }).optional(),
  team_snapshot: z.object({ name: nonempty, lead_member_id: nonempty, seats: z.array(lockedSeat).nonempty() }).optional(),
});
export type AssessmentUsedItem = z.infer<typeof assessmentUsedItem>;

export function turnCounts(usage: HarnessTurnUsage | undefined) {
  const counts: Partial<Record<keyof typeof counters, number>> = {};
  for (const [name, field] of entries) {
    const value = count.safeParse(usage?.[field]);
    if (value.success) counts[name] = value.data;
  }
  if (usage && Object.keys(counts).length) {
    return { source: usage.source, ...(usage.responseIds?.length && { response_ids: usage.responseIds }), ...counts };
  }
}

export function assessmentTelemetry(replies: HarnessTurnResult[], durationSec: number) {
  const collected = replies.map(reply => turnCounts(reply.turnUsage));
  const tokens: Partial<Record<keyof typeof counters, number>> = {};
  for (const [name] of entries) {
    const values = collected.map(turn => turn?.[name]);
    if (values.every((value): value is number => value !== undefined)) {
      const total = values.reduce((sum, value) => sum + value, 0);
      if (Number.isSafeInteger(total)) tokens[name] = total;
    }
  }
  const usage = replies.length > 0 && Object.keys(tokens).length > 0;
  const observable = replies.every(reply => reply.toolObservable === true && Array.isArray(reply.toolCalls) &&
    new Set(reply.toolCalls.map(call => call.callId)).size === reply.toolCalls.length);
  return {
    metrics: { duration_sec: durationSec, ...(usage && { token_usage: tokens }) },
    environment: { turn_count: replies.length,
      ...(observable && { tool_call_count: replies.reduce((sum, reply) => sum + reply.toolCalls!.length, 0) }),
      ...(usage && { usage_scope: 'subject_turns_only' as const,
        usage_source: [...new Set(collected.flatMap(turn => turn?.source ? [turn.source] : []))].join(', ') }),
    },
  };
}
