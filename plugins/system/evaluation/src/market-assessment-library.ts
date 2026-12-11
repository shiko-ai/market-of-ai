import { z } from '@vortex-of-ai/ai-tide-core';
import { fullCommit, packageDigest, version } from '@shiko-ai/system-shared';

const assessmentId = (kind: string) => z.string().regex(new RegExp('^' + kind + '/[a-z0-9][a-z0-9-]*$'));
export const contentDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const evaluationJudgePin = z.strictObject({
  id: assessmentId('judges'), version, commit: fullCommit, contentSha256: contentDigest.optional(),
});
const scenarioIdentity = { id: assessmentId('scenarios'), version };
export const evaluationScenarioPin = z.strictObject({
  ...scenarioIdentity, commit: fullCommit, contentSha256: contentDigest.optional(),
});
export const privateScenarioPin = z.strictObject({
  ...scenarioIdentity, privateScenarioId: z.uuid(), contentSha256: contentDigest,
});
export const scenarioLock = z.union([evaluationScenarioPin, privateScenarioPin]);
export type ScenarioLock = z.infer<typeof scenarioLock>;

export const privateScenarioRef = z.strictObject({
  private_scenario_id: z.uuid(), version, content_sha256: contentDigest,
});
export const publicScenarioRef = z.object({
  item_id: scenarioIdentity.id, version, commit_sha: fullCommit, content_sha256: contentDigest.optional(),
});
export const scenarioRef = z.union([privateScenarioRef, publicScenarioRef]);

export const assessmentProfile = z.object({
  primary_subject: z.enum(['identity', 'secretary', 'team']), track: z.string().min(1),
  focus_tags: z.array(z.string().min(1)), environments: z.array(z.string().min(1)),
  focus_tag_checks: z.record(z.string(), z.array(z.string())).optional(),
  effort: z.string().min(1), recommended_equipment: z.array(z.string().min(1)),
});
const scenarioSpec = z.object({
  subject_types: z.array(z.string()), assessment_profile: assessmentProfile,
  deliverables: z.array(z.string()), rubric_file: z.string().optional(),
});
export const judgeOption = z.object({
  item_id: assessmentId('judges'), name: z.string(), version, commit_sha: fullCommit, content_sha256: contentDigest.optional(),
});
const scenarioSummary = z.object({ ...scenarioIdentity, name: z.string(), scenario_spec: scenarioSpec.nullish() });
export const publicScenarioOption = scenarioSummary.extend({
  commit_sha: fullCommit, source: z.enum(['official', 'community']).optional(), content_sha256: contentDigest.optional(),
});
const privateJudge = judgeOption.omit({ name: true }).required({ content_sha256: true });
export const privateScenarioOption = scenarioSummary.extend({
  ...privateScenarioRef.shape, commit_sha: z.null(), scenario_source: z.literal('custom'),
  scenario_spec: scenarioSpec, judge: privateJudge,
});
export const namedText = z.object({ name: z.string().min(1).max(256), text: z.string() });
export const privateScenarioPackage = privateScenarioOption.extend({
  files: z.array(namedText).min(1), source_files: z.array(namedText).min(1).optional(), rubric: namedText.optional(), rubric_file: z.string().optional(),
});
export type ScenarioOption = z.infer<typeof publicScenarioOption> | z.infer<typeof privateScenarioOption>;
export type JudgeOption = z.infer<typeof judgeOption>;

export function matchesScenario(option: ScenarioOption, pin: ScenarioLock) {
  if (option.id !== pin.id || option.version !== pin.version) return false;
  if ('privateScenarioId' in pin) {
    return 'private_scenario_id' in option && option.private_scenario_id === pin.privateScenarioId &&
      option.content_sha256 === pin.contentSha256;
  }
  return option.commit_sha === pin.commit && (!pin.contentSha256 || option.content_sha256 === pin.contentSha256);
}

export function scenarioSnapshot(pin: ScenarioLock): z.infer<typeof scenarioRef> {
  if ('privateScenarioId' in pin) {
    return { private_scenario_id: pin.privateScenarioId, version: pin.version, content_sha256: pin.contentSha256 };
  }
  return { item_id: pin.id, version: pin.version, commit_sha: pin.commit,
    ...(pin.contentSha256 && { content_sha256: pin.contentSha256 }) };
}

export function privateScenarioDigest(files: z.infer<typeof namedText>[], rubric?: z.infer<typeof namedText>) {
  const originals = rubric ? [...files, rubric] : files;
  if (new Set(originals.map(file => file.name)).size !== originals.length) return;
  return packageDigest(originals.map(file => ({ path: file.name, mode: '100644', bytes: Buffer.from(file.text) })), []);
}
