import { randomUUID } from 'node:crypto';
import { isVortexError } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import { MarketInstallError } from '@shiko-ai/system-shared';
import { publicPurposeTemplate, purposePrompt, SYSTEM_INSTRUCTION } from './market-purpose-prompt.js';
import { templatePurpose } from '@shiko-ai/system-shared';

export const summarizePurposeInput = z.strictObject({
  operationId: z.uuid(), requestId: z.number().int().positive(), publicTemplate: publicPurposeTemplate,
});
export const cancelPurposeInput = z.strictObject({ operationId: z.uuid() });
type SummarizeInput = z.infer<typeof summarizePurposeInput>;
type Core = (method: string, input: Record<string, unknown>) => Promise<unknown>;
type Pending = { hostRequest: string; started: boolean; cancelled: boolean; closing?: Promise<{ closed: boolean }> };

const unavailable = () => new MarketInstallError('TOOL_FREE_SUMMARIZER_UNAVAILABLE',
  '当前本机未配置受限纯文本总结能力，请直接手动填写用途说明。');
const cancelled = () => new MarketInstallError('PUBLICATION_PURPOSE_CANCELLED', '已取消起草。');
const failed = () => new MarketInstallError('PUBLICATION_PURPOSE_FAILED', '起草未完成，手稿已保留。');

export class MarketPurposeSummarizer {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly core: Core) {}

  async status(): Promise<{ available: boolean }> {
    const status = await this.core('host.text.status', {}).catch(() => undefined);
    return { available: (status as { available?: unknown } | undefined)?.available === true };
  }

  async summarize(input: SummarizeInput) {
    if (this.pending.has(input.operationId)) throw failed();
    const prompt = purposePrompt(input.publicTemplate);
    const request: Pending = { hostRequest: randomUUID(), started: false, cancelled: false };
    this.pending.set(input.operationId, request);
    try {
      const { available } = await this.status();
      if (request.cancelled) throw cancelled();
      if (!available) throw unavailable();
      request.started = true;
      let output: unknown;
      try {
        output = await this.core('host.text.complete', { requestId: request.hostRequest, systemPrompt: SYSTEM_INSTRUCTION, prompt });
      } catch (error) {
        if (request.cancelled) throw cancelled();
        if (isVortexError(error) && error.details?.code === 'TOOL_FREE_SUMMARIZER_UNAVAILABLE') throw unavailable();
        throw failed();
      }
      if (request.cancelled) throw cancelled();
      if (typeof output !== 'string') throw failed();
      const { text, valid } = templatePurpose(output);
      if (!valid) throw failed();
      return { requestId: input.requestId, text };
    } finally {
      this.pending.delete(input.operationId);
    }
  }

  async cancel(operationId: string): Promise<{ closed: boolean }> {
    const request = this.pending.get(operationId);
    if (!request) return { closed: false };
    request.cancelled = true;
    if (!request.started) return { closed: true };
    request.closing ??= this.core('host.text.cancel', { requestId: request.hostRequest }).then(
      receipt => ({ closed: (receipt as { closed?: unknown } | undefined)?.closed === true }),
      () => ({ closed: false }),
    );
    return request.closing;
  }
}
