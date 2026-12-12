import { z } from '@vortex-of-ai/ai-tide-core';

export const evaluationResult = z.looseObject({
  score_scale: z.literal(100),
  scores: z.object({ attitude: z.number().nullable(), capability: z.number().nullable(),
    initiative: z.number().nullable(), independence: z.number().nullable() }),
  hire_verdict: z.enum(['strong_hire', 'hire', 'unclear', 'no_hire', 'strong_no_hire']),
  summary_text: z.string().refine(value => value.trim().length > 0),
});

type JudgeResult = z.infer<typeof evaluationResult>;

export function evaluationJudgePayload(result: JudgeResult): JudgeResult {
  if (Array.isArray(result.unobserved_dimensions) && result.unobserved_dimensions.length === 0 &&
      Object.values(result.scores).every(score => typeof score === 'number')) {
    return { ...result, unobserved_dimensions: {} };
  }
  const notes = z.record(z.string(), z.unknown()).safeParse(result.unobserved_dimensions);
  if (!notes.success) return result;
  const scores: Record<string, number | null> = result.scores;
  const unobserved = Object.fromEntries(Object.entries(notes.data).filter(([key, note]) =>
    !(typeof scores[key] === 'number' && typeof note === 'string' && note.trim() === '')));
  return { ...result, unobserved_dimensions: unobserved };
}
