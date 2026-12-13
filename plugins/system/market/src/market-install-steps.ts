import type { MarketExecutionStepResult } from '@shiko-ai/system-shared';

export interface MarketInstallStep {
  result: Omit<MarketExecutionStepResult, 'status'>;
  run?: () => Promise<string | undefined>;
}

export async function executeMarketSteps(steps: readonly MarketInstallStep[]) {
  const succeeded: MarketExecutionStepResult[] = [], skipped: MarketExecutionStepResult[] = [];
  for (const [index, step] of steps.entries()) {
    if (!step.run) {
      skipped.push({ ...step.result, status: 'skipped' });
      continue;
    }
    try {
      const reason = await step.run();
      succeeded.push({ ...step.result, status: 'succeeded', ...(reason ? { reason } : {}) });
    } catch (cause) {
      for (const pending of steps.slice(index + 1)) skipped.push({
        ...pending.result, status: 'skipped', reason: pending.result.reason ?? '前序资源写入失败。',
      });
      return { ok: false as const, succeeded, skipped, failed: step.result, cause };
    }
  }
  return { ok: true as const, succeeded, skipped };
}
