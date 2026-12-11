import { createHash } from 'node:crypto';
import type { HarnessTurnResult } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import type { MarketPin, AssessmentSubjectType } from '@shiko-ai/system-shared';
import { fullCommit, version } from '@shiko-ai/system-shared';
import { assessmentProfile, contentDigest, namedText, evaluationJudgePin, evaluationScenarioPin } from './market-assessment-library.js';
import { assessmentJsonMatches, assessmentPattern, validAssessmentSchema } from './market-assessment-rules.js';
export { evaluationJudgePin, evaluationScenarioPin } from './market-assessment-library.js';
import { error } from '@shiko-ai/system-shared';
import { evaluationJudgePayload, evaluationResult } from './market-evaluation-result.js';

const safeFile = z.string().min(1).max(160).regex(/^[^./\\:\s][^/\\:\u0000-\u001f\u007f]*$/);
const materialName = z.string().min(1).max(256);
const sealed = z.object({ id: z.string(), version, commit_sha: fullCommit, files: z.array(namedText).min(1),
  content_sha256: contentDigest.optional(), rubric: namedText.optional(), readme_markdown: z.string().optional() });
const checkFile = z.strictObject({ id: z.string().min(1), file: safeFile, core_for: z.array(z.string()).default([]) });
const literalCheck = checkFile.extend({ literal: z.string().min(1) });
export const scenarioCheck = z.discriminatedUnion('kind', [
  checkFile.extend({ kind: z.literal('nonempty_file') }),
  literalCheck.extend({ kind: z.literal('contains_literal') }),
  literalCheck.extend({ kind: z.literal('not_contains_literal') }),
  checkFile.extend({ kind: z.literal('regex_match'), pattern: z.string().refine(value => !!assessmentPattern(value)) }),
  checkFile.extend({ kind: z.literal('json_schema'), schema: z.unknown().refine(validAssessmentSchema) }),
]);
const spec = z.object({
  id: evaluationScenarioPin.shape.id, version, subject_types: z.array(z.string()), prompt: z.string().trim().min(1),
  follow_up_turns: z.array(z.string().refine(value => value.trim().length > 0)).max(3).optional(),
  assessment_profile: assessmentProfile.optional(), rubric_file: z.literal('rubric.md').optional(),
  materials: z.array(materialName), deliverables: z.array(safeFile).min(1), judge_item_id: evaluationJudgePin.shape.id,
  acceptance: z.object({ auto_checks: z.array(scenarioCheck) }),
  execution_mode: z.enum(['single_turn_text', 'workspace_turns']).default('single_turn_text'),
  material_delivery: z.enum(['inline', 'workspace_files']).default('inline'),
  turns: z.array(z.object({ id: z.string().trim().min(1), prompt: z.string().trim().min(1) })).min(2).optional(),
});
const unique = (names: string[]) => new Set(names).size === names.length;
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const unsupported = (detail: string) => error('EVAL_SCENARIO_UNSUPPORTED', detail);
const reserved = new Set(['transcript.json', 'report.json', 'assessment.json', 'judge-response.txt', 'checks.json', 'work-artifacts.json', 'run.json', 'rubric.md', 'team-board-log.json']);

// The sealed judge is Markdown. Read its output contract, never the model's proposed result.
export function rubricScoreScale(prompt: string): 100 | undefined {
  const scales = new Set<number>();
  for (const match of prompt.matchAll(/\bscore_scale["'`]*\s*(?:[:：=]\s*(\d+)\b|[（(]\s*(\d+)\s*[）)])/g)) {
    scales.add(Number(match[1] ?? match[2]));
  }
  if (!scales.size) {
    for (const match of prompt.matchAll(/(?:^|[。！？.!?\n])\s*(?:本(?:次|题)(?:评分|评测)?\s*)?(?:采用|使用|按(?:同一套四维)?)\s*(五|百|5|100)分制/g)) {
      scales.add(['五', '5'].includes(match[1]) ? 5 : 100);
    }
  }
  if (!scales.size) return undefined;
  const [scale] = scales;
  if (scales.size !== 1 || scale !== 100) throw unsupported('当前裁判声明了不明确或不支持的评分量程（现行仅支持 100 分制），请核对封存的裁判原文。');
  return 100;
}

export function checkRubricScale(expected: number | undefined, actual: number) {
  const required = expected ?? 100;
  if (actual !== 100 || actual !== required) {
    throw error('EVAL_JUDGE_INVALID', '封存裁判要求 ' + required + ' 分制，实际返回 ' + actual + ' 分制。原始判词已保留在本机，请重新运行评测。');
  }
}

type PlatformRpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;

/**
 * Fetches a public sealed assessment package (`scenarios/*` or `judges/*`) via the L0
 * PlatformAccountGateway (`eval.assessmentPackage`, `anonymous: true`), strictly validating
 * response pin + contentSha256 integrity.
 */
export async function sealedAssessmentPackage(
  core: PlatformRpc,
  pin: Omit<MarketPin, 'version'> & { version?: string; contentSha256?: string },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const reply = await core<{ status: number; body?: unknown }>('platform.account.request', {
    endpoint: 'eval.assessmentPackage',
    query: {
      id: pin.id,
      commit_sha: pin.commit,
      ...(pin.version && { version: pin.version }),
    },
  });
  signal?.throwIfAborted();
  if (reply.status < 200 || reply.status >= 300) {
    throw error('EVAL_PACKAGE_UNAVAILABLE', '市场暂不能提供该版本的评测原件（HTTP ' + reply.status + '）：' + pin.id);
  }
  const value = sealed.safeParse(reply.body);
  if (!value.success || value.data.id !== pin.id || (pin.version !== undefined && value.data.version !== pin.version) || value.data.commit_sha !== pin.commit ||
      !unique(value.data.files.map(file => file.name)) ||
      pin.contentSha256 !== undefined && value.data.content_sha256 !== pin.contentSha256) {
    throw error('EVAL_SNAPSHOT_MISMATCH', '市场返回的评测原件与锁定版本不符：' + pin.id);
  }
  return value.data;
}

export async function readAssessmentPackage(core: PlatformRpc, pin: MarketPin, signal?: AbortSignal) {
  return (await sealedAssessmentPackage(core, pin, signal)).files;
}

export interface JudgeProfile { targetIds: readonly string[]; model?: string; reasoningEffort?: string }
export const defaultJudgeProfile: JudgeProfile = {
  targetIds: ['codex-cli', 'claude-code-cli', 'opencode-cli', 'antigravity-desktop'],
  reasoningEffort: 'medium',
};

export function scenarioDeclaration(scenario: Pick<MarketPin, 'id' | 'version'>, files: z.infer<typeof namedText>[]) {
  let raw: unknown;
  try { raw = JSON.parse(files[0]?.text ?? ''); } catch { throw unsupported('封存题面无法读取。'); }
  const declared = spec.pick({ id: true, version: true, judge_item_id: true, subject_types: true }).partial({ subject_types: true }).safeParse(raw);
  if (!declared.success || declared.data.id !== scenario.id || declared.data.version !== scenario.version) throw error('EVAL_SNAPSHOT_MISMATCH', '题面的裁判声明或封存版本不符。');
  return declared.data;
}

export function scenarioJudgeId(scenario: Pick<MarketPin, 'id' | 'version'>, files: z.infer<typeof namedText>[], subjectType: AssessmentSubjectType) {
  const declared = scenarioDeclaration(scenario, files);
  if (!(declared.subject_types?.includes(subjectType) ?? subjectType === 'secretary')) {
    throw unsupported('这版题面不适用于所选评测对象。');
  }
  return declared.judge_item_id;
}

export function prepareAssessment(pin: Pick<MarketPin, 'id' | 'version'>, files: z.infer<typeof namedText>[], judge: MarketPin,
  judgeFiles: z.infer<typeof namedText>[], subjectType: AssessmentSubjectType = 'secretary', questionRubric?: z.infer<typeof namedText>) {
  let raw: unknown;
  try { raw = JSON.parse(files[0]?.text); } catch { throw unsupported('所选题包缺少可读取的题面。'); }
  const parsed = spec.safeParse(raw);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.path[0] === 'follow_up_turns')) {
      throw unsupported('follow_up_turns 最多支持三条非空的固定追问。');
    }
    throw unsupported('此题包缺少可执行的题面、文本交付物或当前支持的程序检查。');
  }
  const s = parsed.data;
  if (s.id !== pin.id || s.version !== pin.version || !s.subject_types.includes(subjectType)) {
    throw unsupported('这版题面不适用于所选评测对象。');
  }
  if (judge.id !== s.judge_item_id || judgeFiles.length !== 1 || !judgeFiles[0].text.trim()) {
    throw unsupported('当前可用裁判与本题指定的裁判不一致，请选择配有可用裁判的题目。');
  }
  const contents = new Map(files.slice(1).map(({ name, text }) => [name, text]));
  if (s.materials.some(file => !contents.has(file)) || !unique(s.materials)) throw unsupported('锁定题包的输入材料不完整。');
  if (!unique(s.deliverables.map(file => file.toLowerCase())) || s.deliverables.some(file =>
    reserved.has(file.toLowerCase()) || !/\.(?:md|txt|json|csv|ya?ml|html|xml|toml|js|ts|py|css)$/i.test(file))) {
    throw unsupported('本机支持命名互异的文本交付物；此题包含保留文件名、重复名或非文本交付物。');
  }
  if (!unique(s.acceptance.auto_checks.map(rule => rule.id)) || s.acceptance.auto_checks.some(rule =>
    !s.deliverables.includes(rule.file) || rule.core_for.some(type => !s.subject_types.includes(type)))) {
    throw unsupported('题包中的程序检查无法映射到声明的交付物。');
  }
  if (s.assessment_profile && (s.rubric_file !== 'rubric.md' || s.materials.some(name =>
      s.deliverables.includes(name) || ['scenario.json', 'manifest.json', 'readme.md', 'rubric.md'].includes(name.toLowerCase())))) {
    throw unsupported('分类题面须将作答材料、交付与评阅原件分开。');
  }
  if (s.rubric_file && (questionRubric?.name !== s.rubric_file || !questionRubric.text.trim() ||
      s.materials.includes(s.rubric_file))) throw unsupported('题包缺少独立的评阅原件，或把它列入作答材料。');
  if (s.assessment_profile && s.assessment_profile.environments.some(environment => environment !== 'text')) {
    throw unsupported('这版题需要已受审的工程工作区，请从「运行工程评测」进入。');
  }
  const materials = s.materials.map(name => ({ name, text: contents.get(name)! }));
  const workspace = s.execution_mode === 'workspace_turns';
  if (workspace && (!s.turns || !unique(s.turns.map(turn => turn.id))) ||
      !workspace && (s.material_delivery === 'workspace_files' || s.turns) ||
      s.follow_up_turns?.length && workspace ||
      !s.assessment_profile && s.follow_up_turns !== undefined &&
        (s.follow_up_turns.length !== 1 || subjectType !== 'secretary')) {
    throw unsupported('题包的执行模式、材料交付方式或轮次声明不一致。');
  }
  if (s.material_delivery === 'workspace_files' &&
      (s.materials.some(name => !safeFile.safeParse(name).success || reserved.has(name.toLowerCase())) ||
        !unique([...s.materials, ...s.deliverables].map(name => name.toLowerCase())))) {
    throw unsupported('工作区材料必须是安全、互异的文件名。');
  }
  const instruction = s.deliverables.length === 1
    ? '直接回复 ' + s.deliverables[0] + ' 的完整正文，回复将逐字保存为该文件。'
    : '以 JSON 对象返回各份文本，键为下列文件名，值为完整正文：' + JSON.stringify(s.deliverables) + '。';
  const inputs = s.material_delivery === 'workspace_files'
    ? ['材料已放在工作区：' + s.materials.join('、') + '。请使用文件工具读取。']
    : materials.map(file => file.name + '\n' + file.text);
  const input = [s.prompt, ...inputs, workspace
    ? '请在本工作区写入这些交付物：' + s.deliverables.join('、') + '。'
    : '只依据下列封存材料作答，无需调用工具。\n' + instruction].join('\n\n');
  return { scenario: s, subjectType, materials, input, workspace, questionRubric, judgePrompt: judgeFiles[0].text, scoreScale: rubricScoreScale(judgeFiles[0].text) };
}

function modelJson(text: string) {
  const raw = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(raw);
  return JSON.parse(fenced ? fenced[1] : raw) as unknown;
}

export function answerFiles(names: string[], answer: string): Record<string, string> {
  if (names.length === 1) return { [names[0]]: answer };
  let result: unknown;
  try { result = modelJson(answer); } catch { throw unsupported('秘书返回的多文件交付不是有效 JSON。原始答复已留在本机。'); }
  const files = z.record(z.string(), z.string()).safeParse(result);
  if (!files.success || Object.keys(files.data).some(name => !names.includes(name))) {
    throw unsupported('秘书返回的文件与本题声明不符。原始答复已留在本机。');
  }
  return files.data;
}

export function assessmentCheckResult(rule: z.infer<typeof scenarioCheck>, bytes?: Uint8Array) {
  if (!bytes) return { id: rule.id, status: 'missing', evidence: rule.file + ' missing=true' };
  const data = Buffer.from(bytes);
  let evidence = rule.file + ' SHA256=' + digest(data) + ' bytes=' + data.length;
  let value: string;
  try { value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
  catch { return { id: rule.id, status: 'failed', evidence: evidence + ' invalid_utf8=true' }; }
  let ok = !!value.trim();
  if (!ok) evidence += ' blank=true';
  if (rule.kind === 'contains_literal' || rule.kind === 'not_contains_literal') {
    const offset = data.indexOf(Buffer.from(rule.literal));
    ok = ok && (rule.kind === 'contains_literal' ? offset >= 0 : offset < 0);
    evidence += ' literal=' + JSON.stringify(rule.literal) + ' byte_offset=' + offset;
  } else if (rule.kind === 'regex_match') {
    ok = ok && assessmentPattern(rule.pattern)?.exec(value)?.[0] === value;
  } else if (rule.kind === 'json_schema') {
    ok = ok && assessmentJsonMatches(value, rule.schema);
  }
  return { id: rule.id, status: ok ? 'passed' : 'failed', evidence };
}

export function checkAnswer(assessment: ReturnType<typeof prepareAssessment>, files: Record<string, string>) {
  const details = assessment.scenario.acceptance.auto_checks.map(rule => {
    const result = assessmentCheckResult(rule, Object.hasOwn(files, rule.file) ? Buffer.from(files[rule.file]) : undefined);
    return !assessment.scenario.assessment_profile && result.status === 'missing' ? { ...result, status: 'failed' } : result;
  });
  const missing_deliverables = assessment.scenario.deliverables.filter(name => !Object.hasOwn(files, name));
  return { details, passed: details.filter(row => row.status === 'passed').length, total: details.length, missing_deliverables };
}

const memberNote = z.strictObject({ member_name: z.string().trim().min(1), observed: z.boolean(),
  note: z.string().refine(value => !!value.trim()) });

export function memberNotesValid(notes: unknown, subjectType: AssessmentSubjectType, members?: string[]) {
  if (subjectType !== 'team') return notes === undefined;
  const parsed = z.array(memberNote).nonempty().safeParse(notes);
  if (!parsed.success) return false;
  const names = parsed.data.map(row => row.member_name);
  return unique(names) && (!members || members.length === names.length && members.every(name => names.includes(name)));
}

export function judgeResult(text: string, checks: ReturnType<typeof checkAnswer>, assessment: ReturnType<typeof prepareAssessment>,
  members?: string[]) {
  const result = parseScoredResult(text, assessment.scoreScale);
  if (!memberNotesValid(result.member_notes, assessment.subjectType, members) ||
      assessment.subjectType === 'team' && members &&
      !(result.member_notes as z.infer<typeof memberNote>[]).every(({ note }) =>
        /第\s*[\d一二三四五六七八九十]+\s*轮|\bturn\s*\d+/i.test(note) ||
        assessment.scenario.deliverables.some(name => note.includes(name)))) {
    throw invalidJudge();
  }
  const failed = new Set(checks.details.filter(row => row.status !== 'passed').map(row => row.id));
  const failedCore = assessment.scenario.acceptance.auto_checks
    .filter(rule => rule.core_for.includes(assessment.subjectType) && failed.has(rule.id)).map(rule => rule.id);
  checkScoringPolicy(result, failedCore, checks.missing_deliverables);
  return { ...result, auto_check_results: checks };
}

const invalidJudge = () => error('EVAL_JUDGE_INVALID', '独立裁判的原始答复未满足本题评分格式，原始答复已保留在本机。');

export function parseScoredResult(text: string, scale: 100 | undefined) {
  let raw: unknown;
  try { raw = modelJson(text); } catch { /* reported below */ }
  const parsed = evaluationResult.safeParse(raw);
  if (!parsed.success) throw invalidJudge();
  const result = evaluationJudgePayload(parsed.data);
  checkRubricScale(scale, result.score_scale);
  const notes = z.record(z.string(), z.string()).safeParse(result.unobserved_dimensions ?? {});
  if (!notes.success) throw invalidJudge();
  const allowMissing = result.hire_verdict === 'unclear' || result.hire_verdict === 'strong_no_hire' &&
    (result.redline_violation === true || result.red_line_triggered === true);
  for (const [name, score] of Object.entries(result.scores)) {
    if (score === null ? !allowMissing || !notes.data[name]?.trim()
      : !Number.isInteger(score) || score < 0 || score > 100) throw invalidJudge();
  }
  if (Object.keys(notes.data).some(name => !(name in result.scores) || result.scores[name as keyof typeof result.scores] !== null)) throw invalidJudge();
  return result;
}

export function checkScoringPolicy(result: ReturnType<typeof parseScoredResult>, failedCore: string[], missing: string[]) {
  if (failedCore.length && (result.scores.capability === null || result.scores.capability > 59 ||
    !['no_hire', 'strong_no_hire'].includes(result.hire_verdict))) {
    throw error('EVAL_JUDGE_CORE_CONFLICT', '独立裁判的判词与未通过的核心检查不一致。检查 ID 为 ' +
      failedCore.join('、') + '。原始判词和成品已保留。');
  }
  if (missing.length && ['hire', 'strong_hire'].includes(result.hire_verdict)) {
    throw error('EVAL_JUDGE_INVALID', '裁判结论与实际缺交的文件不符：' + missing.join('、') + '。原件已保留。');
  }
  return result;
}

export function observedModels(reply: HarnessTurnResult) {
  const assistants = (reply.messages ?? []).filter(row => row.role === 'assistant');
  return [...new Set([...assistants.map(row => row.observedModel), reply.observedModel]
    .filter((model): model is string => typeof model === 'string' && !!model.trim()))];
}
