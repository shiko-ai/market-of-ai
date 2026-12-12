import { z } from '@vortex-of-ai/ai-tide-core';
import { fullCommit, judgeId, pinSchema } from '@shiko-ai/system-shared';
import type { MarketPin } from '@shiko-ai/system-shared';

const subjectPin = pinSchema.refine((pin) => /^(identity|group)-templates\//.test(pin.id));
export const engineeringInspect = z.strictObject({ pin: subjectPin });
export const engineeringStart = engineeringInspect.extend({
  scenarioId: z.enum(['scenarios/review-branch', 'scenarios/update-reminder', 'scenarios/release-acceptance']),
  scenarioCommit: fullCommit,
  judge: pinSchema.extend({ id: judgeId }),
  requestId: z.uuid(),
});
export const engineeringLookup = engineeringInspect.extend({ id: z.uuid() });

export interface EngineeringScenario extends MarketPin {
  name: string;
  judge: MarketPin;
  contentSha256?: string;
  packageContentSha256?: string;
}
export interface EngineeringCheck {
  id: string;
  status: 'passed' | 'failed';
  evidence: string;
}
export interface EngineeringReport {
  passed: boolean;
  checks: EngineeringCheck[];
  branch?: { name: string; commit: string; mainCommit?: string };
  scoreScale: 100;
  scores: Record<string, number | null>;
  verdict: string;
  summary: string;
  judgeModel: string;
  memberCount: number;
  members?: Array<{
    id: string;
    name: string;
    model: string;
    sessionId: string;
    nativeSessionId?: string;
    participation?: 'lead' | 'assigned' | 'standby';
    summary: string;
  }>;
  reportPath: string;
}
export interface EngineeringRun {
  id: string;
  pin: MarketPin;
  subjectName: string;
  scenarioId: string;
  scenario: EngineeringScenario;
  status: 'preparing' | 'running' | 'grading' | 'completed' | 'failed' | 'cancelled';
  message: string;
  startedAt: string;
  updatedAt: string;
  progress?: { completed: number; total: number };
  workspace?: string;
  report?: EngineeringReport;
}
export interface EngineeringOptions {
  scenarios: EngineeringScenario[];
  latest: EngineeringRun | null;
}
