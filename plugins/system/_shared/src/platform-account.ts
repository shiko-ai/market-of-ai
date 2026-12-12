import { failedPrecondition } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';

export interface PublicationAccount {
  origin: string;
  user?: { id: string; display_name?: string; github_login?: string };
  state: 'logged-out' | 'logging-in' | 'logged-in' | 'expired';
}

const problem = z.object({ path: z.string(), message: z.string() });

export function intakeResponseError(status: number, value: unknown) {
  const parsed = z.object({ code: z.string(), message: z.string(), issues: z.array(problem).optional() }).safeParse(value);
  return failedPrecondition(parsed.success ? parsed.data.message : `平台服务返回错误（HTTP ${status}），请重试。`, {
    status,
    ...(parsed.success && { code: parsed.data.code, issues: parsed.data.issues }),
  });
}
