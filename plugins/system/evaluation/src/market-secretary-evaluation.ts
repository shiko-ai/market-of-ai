import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from '@vortex-of-ai/ai-tide-core';
import { scenarioDeclaration, scenarioJudgeId, defaultJudgeProfile, checkRubricScale, memberNotesValid, rubricScoreScale, sealedAssessmentPackage, type JudgeProfile } from './market-secretary-assessment.js';
import { evaluationResult, evaluationJudgePayload } from './market-evaluation-result.js';
import { pinSchema } from '@shiko-ai/system-shared';
import { MarketInstallError } from '@shiko-ai/system-shared';
import { assessmentSubjectType, assessmentSubjectTypes, type MarketPin, type AssessmentSubjectType } from '@shiko-ai/system-shared';
import { assessmentCost, assessmentEnvironment, assessmentMetrics, assessmentUsedItem, equipmentReceipt } from './market-assessment-telemetry.js';
import type { PlatformEndpointId } from '@vortex-of-ai/ai-law-contracts';
import type { PublicationAccount } from '@shiko-ai/system-shared';
import { contentDigest, judgeOption, matchesScenario, privateScenarioDigest, privateScenarioOption, privateScenarioPackage,
  publicScenarioOption, scenarioRef, privateScenarioRef, type ScenarioLock, type ScenarioOption } from './market-assessment-library.js';

export { evaluationResult, evaluationJudgePayload } from './market-evaluation-result.js';

const commit = z.string().regex(/^[a-f0-9]{40}$/);
const version = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const visibility = z.enum(['private', 'public']);
const snapshot = z.object({ item_id: z.string().min(1), version, commit_sha: commit });
const judge = judgeOption.omit({ name: true }).partial({ version: true });
const declarationKey = (origin: string, row: z.infer<typeof publicScenarioOption>) =>
  JSON.stringify([origin, row.id, row.version, row.commit_sha, row.content_sha256]);
const judgeProfileOption = z.object({
  target_ids: z.array(z.string().min(1)).nonempty().optional(),
  model: z.string().min(1).optional(),
  reasoning_effort: z.string().min(1).optional(),
});
export function selectJudge(id: string, judges: z.infer<typeof judgeOption>[]) {
  const matches = judges.filter(row => row.item_id === id);
  if (matches.length !== 1) throw issue('EVAL_JUDGE_UNAVAILABLE', '题面指定的裁判缺少唯一可用的官方版本：' + id);
  return matches[0];
}
const evidenceKinds = z.enum(['transcript', 'work_artifact', 'team_board_log', 'judge_raw']);
const maxArtifact = 100 * 1024 * 1024;
const maxMetadata = 4 * 1024 * 1024;
const artifact = z.object({
  kind: evidenceKinds, filename: z.string().min(1).max(180).regex(/^[^/\\\u0000-\u001f\u007f]+$/),
  content_type: z.string().regex(/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/).default('application/octet-stream'),
  size_bytes: z.number().int().positive().max(maxArtifact).optional(),
});
const reportSchema = z.object({
  subject: snapshot.extend({ type: z.enum(assessmentSubjectTypes), has_skill: z.boolean() }),
  scenario: scenarioRef,
  judge,
  evidence_kind: z.enum(['standard', 'workspace_summary']).optional(),
  used_items: z.array(assessmentUsedItem).max(256).optional(),
  equipment_receipts: z.array(equipmentReceipt).max(16).optional(), cost_evidence: assessmentCost.optional(),
  metrics: assessmentMetrics.optional(),
  env_snapshot: assessmentEnvironment.optional(),
  result: evaluationResult,
  artifacts_to_upload: z.array(artifact).min(2).max(4),
});
const upload = z.object({ artifact_id: z.uuid(), kind: evidenceKinds, filename: z.string(), upload_url: z.url(), same_origin_upload_url: z.url().optional() });
const created = z.object({ evaluation_id: z.uuid(), status: z.enum(['uploading', 'ready']), uploads: z.array(upload) });
const readback = z.object({
  id: z.uuid(), status: z.enum(['uploading', 'ready']), visibility, evidence_eligible: z.boolean(),
  subject_item_id: z.string(), subject_version: version, subject_commit_sha: commit,
  scenario_item_id: z.string(), scenario_version: version, scenario_commit_sha: z.union([commit, z.literal('')]).nullish(),
  private_scenario_id: z.uuid().nullish(), scenario_content_sha256: contentDigest.nullish(),
  judge_item_id: z.string(), judge_commit_sha: commit,
  artifacts: z.array(z.object({ id: z.uuid(), kind: evidenceKinds, filename: z.string(),
    sha256: z.string(), size_bytes: z.number(), uploaded: z.boolean() })),
});
const directory = z.strictObject({ path: z.string(), dev: z.string().min(1), ino: z.string().min(1),
  parentDev: z.string().min(1), parentIno: z.string().min(1) });
export const secretaryEvaluationPin = pinSchema.refine(pin => assessmentSubjectType(pin.id) !== undefined);
export const secretaryEvaluationPrepare = z.strictObject({ pin: secretaryEvaluationPin, directory });
export const secretaryEvaluationSubmit = z.strictObject({ id: z.uuid(), visibility, publicConsent: z.boolean() });
export type SecretaryEvaluationVisibility = z.infer<typeof visibility>;

type Directory = z.infer<typeof directory>;
type Report = z.infer<typeof reportSchema>;
type Owner = { origin: string; accountId: string };
type Core = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
type FileReceipt = z.infer<typeof artifact> & { size_bytes: number; sha256: string };
type Draft = {
  id: string; pin: MarketPin; directory: Directory; owner: Owner;
  report: Report; reportSha256: string; files: FileReceipt[]; visibility?: SecretaryEvaluationVisibility;
};
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const issue = (code: string, message: string) => new MarketInstallError(code, message);
const invalidFiles = () => issue('EVAL_EVIDENCE_INVALID', '请选择完整评测目录，内含 report.json、原始对话和工作产物。文件须为非空常规文件。');
const changedFiles = () => issue('EVAL_EVIDENCE_CHANGED', '评测目录或文件已变化，请重新选择材料。');

function parseReport(bytes: Buffer): Report {
  try {
    const report = reportSchema.parse(JSON.parse(bytes.toString('utf8')));
    const team = report.env_snapshot?.team_snapshot;
    if (assessmentSubjectType(report.subject.item_id) !== report.subject.type ||
        !memberNotesValid(report.result.member_notes, report.subject.type, team?.seats.map(seat => seat.member_name)) ||
        (report.subject.type === 'team') !== !!team) throw invalidFiles();
    return report;
  }
  catch { throw invalidFiles(); }
}

async function verifyDirectory(selected: Directory) {
  if (!isAbsolute(selected.path) || await realpath(selected.path) !== selected.path) throw changedFiles();
  const [root, parent] = await Promise.all([stat(selected.path, { bigint: true }), stat(join(selected.path, '..'), { bigint: true })]);
  if (!root.isDirectory() || root.dev.toString() !== selected.dev || root.ino.toString() !== selected.ino ||
      parent.dev.toString() !== selected.parentDev || parent.ino.toString() !== selected.parentIno) throw changedFiles();
}

async function readEvidence(selected: Directory, filename: string, limit: number) {
  try {
    await verifyDirectory(selected);
    const handle = await open(join(selected.path, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size === 0 || before.size > limit) throw invalidFiles();
      const chunks: Buffer[] = [];
      for await (const chunk of handle.createReadStream({ end: before.size - 1, autoClose: false })) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const after = await handle.stat();
      await verifyDirectory(selected);
      if (bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs) throw changedFiles();
      return bytes;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof MarketInstallError) throw error;
    throw invalidFiles();
  }
}

function selectedOwner(account: PublicationAccount): Owner {
  if (account.state !== 'logged-in' || !account.user) {
    throw issue('EVAL_LOGIN_REQUIRED', '请登录市场账号后再提交情景评测。');
  }
  return { origin: account.origin, accountId: account.user.id };
}

export class MarketSecretaryEvaluation {
  private draft?: Draft;
  private selection = 0;
  private busy = false;
  // Only immutable declarations are cached. Every new run still reads the pinned original.
  private readonly declarations = new Map<string, Promise<ReturnType<typeof scenarioDeclaration> & { readme_markdown?: string }>>();

  constructor(private readonly core: Core, private readonly verifyPin: (pin: MarketPin) => Promise<void>,
    private readonly send: typeof fetch = fetch,
    private readonly equipment = async (): Promise<import('./market-assessment-subject.js').EquipmentOption[]> => []) {}

  account() { return this.core<PublicationAccount>('platform.account.status', {}); }

  private async request(
    endpoint: PlatformEndpointId,
    options?: {
      pathParams?: Record<string, string>;
      query?: Record<string, string>;
      owner?: Owner;
      body?: unknown;
    },
  ) {
    const reply = await this.core<{ status: number; body: unknown }>('platform.account.request', {
      endpoint,
      ...(options?.pathParams ? { pathParams: options.pathParams } : {}),
      ...(options?.query ? { query: options.query } : {}),
      ...(options?.owner ? { expectedUserId: options.owner.accountId } : {}),
      ...(options?.body !== undefined ? { body: options.body } : {}),
    });
    return reply;
  }

  async catalogOptions() {
    const [reply, account] = await Promise.all([this.request('eval.scenarios.list'), this.account()]);
    const scenarios = z.object({
      scenarios: z.array(z.unknown()),
      judges: z.array(z.unknown()),
      judge_profile: judgeProfileOption.optional(),
    }).safeParse(reply.body);
    if (reply.status !== 200 || !scenarios.success) throw issue('EVAL_CATALOG_UNAVAILABLE', '情景题包暂时无法核对，请重试。');
    const p = scenarios.data.judge_profile;
    const judgeProfile: JudgeProfile = p ? { targetIds: p.target_ids ?? defaultJudgeProfile.targetIds, ...(p.model && { model: p.model }),
      reasoningEffort: p.reasoning_effort ?? defaultJudgeProfile.reasoningEffort } : defaultJudgeProfile;
    const rows = scenarios.data.scenarios.flatMap(raw => {
      const row = publicScenarioOption.safeParse(raw);
      return row.success ? [row.data] : [];
    });
    const judges = scenarios.data.judges.flatMap(raw => {
      const row = judgeOption.safeParse(raw);
      return row.success ? [row.data] : [];
    });
    return {
      scenarios: rows,
      judges,
      judgeProfile,
      account,
      unavailableScenarioCount: scenarios.data.scenarios.length - rows.length,
    };
  }

  private declaration(origin: string, row: z.infer<typeof publicScenarioOption>) {
    const key = declarationKey(origin, row);
    const cached = this.declarations.get(key);
    if (cached) return cached;
    const pin = { id: row.id, version: row.version, commit: row.commit_sha, contentSha256: row.content_sha256 };
    const request = sealedAssessmentPackage(this.core, pin)
      .then(pkg => ({
        ...scenarioDeclaration(pin, pkg.files),
        ...(pkg.readme_markdown?.trim() ? { readme_markdown: pkg.readme_markdown.trim() } : {}),
      }))
      .catch(error => {
        if (this.declarations.get(key) === request) this.declarations.delete(key);
        throw error;
      });
    this.declarations.set(key, request);
    return request;
  }

  private async privateOptions(account: PublicationAccount) {
    if (account.state !== 'logged-in' || !account.user) return { rows: [], unavailable: false };
    try {
      const reply = await this.request('eval.privateScenarios.list', { owner: selectedOwner(account) });
      const parsed = z.object({ scenarios: z.array(privateScenarioOption) }).safeParse(reply.body);
      return reply.status === 200 && parsed.success
        ? { rows: parsed.data.scenarios, unavailable: false }
        : { rows: [], unavailable: reply.status !== 404 };
    } catch { return { rows: [], unavailable: true }; }
  }

  async inspect(subject?: MarketPin, explicitType?: AssessmentSubjectType) {
    const type = explicitType ?? (subject ? assessmentSubjectType(subject.id) : 'secretary');
    const options = await this.catalogOptions();
    const keys = new Set(options.scenarios.filter(row => !row.scenario_spec).map(row => declarationKey(options.account.origin, row)));
    for (const key of this.declarations.keys()) {
      if (!keys.has(key)) this.declarations.delete(key);
    }
    const [headers, privateOptions, equipment] = await Promise.all([
      Promise.allSettled(options.scenarios.map(row => row.scenario_spec ?? this.declaration(options.account.origin, row))),
      this.privateOptions(options.account), this.equipment(),
    ]);
    let unavailableScenarioCount = options.unavailableScenarioCount;
    const scenarios: ScenarioOption[] = options.scenarios.filter((_, i) => {
      const header = headers[i];
      if (header.status === 'rejected' || !header.value.subject_types) {
        unavailableScenarioCount++;
        return false;
      }
      return !!type && header.value.subject_types.includes(type);
    });
    scenarios.push(...privateOptions.rows.filter(row => !!type && row.scenario_spec.subject_types.includes(type)));
    return { ...options, scenarios, unavailableScenarioCount, privateCatalogUnavailable: privateOptions.unavailable, equipment };
  }

  private async privatePackage(lock: z.infer<typeof privateScenarioRef>, account: PublicationAccount) {
    const owner = selectedOwner(account);
    const reply = await this.request('eval.privateScenarios.get', {
      pathParams: { scenarioId: lock.private_scenario_id },
      query: { version: lock.version, content_sha256: lock.content_sha256 },
      owner,
    });
    const parsed = privateScenarioPackage.safeParse(reply.body);
    if (reply.status !== 200 || !parsed.success) throw issue('EVAL_SCENARIO_UNAVAILABLE', '找不到当前账号下的这版私题。');
    const pkg = parsed.data;
    const sourceFiles = pkg.source_files ?? [...pkg.files, ...(pkg.rubric ? [pkg.rubric] : [])];
    const originals = new Map(sourceFiles.map(file => [file.name, file.text]));
    const inputs = [...pkg.files, ...(pkg.rubric ? [pkg.rubric] : [])];
    if (pkg.private_scenario_id !== lock.private_scenario_id || pkg.version !== lock.version ||
        pkg.content_sha256 !== lock.content_sha256 || pkg.judge.item_id !== 'judges/scenario-standard' ||
        privateScenarioDigest(sourceFiles) !== lock.content_sha256 ||
        new Set(inputs.map(file => file.name)).size !== inputs.length ||
        inputs.some(file => originals.get(file.name) !== file.text)) {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '私题原件或裁判与封存记录不符。');
    }
    return pkg;
  }

  async readScenario(pin: ScenarioLock, account: PublicationAccount, signal?: AbortSignal) {
    if ('privateScenarioId' in pin) {
      const pkg = await this.privatePackage({ private_scenario_id: pin.privateScenarioId, version: pin.version,
        content_sha256: pin.contentSha256 }, account);
      if (pkg.id !== pin.id) throw issue('EVAL_SNAPSHOT_MISMATCH', '私题 ID 与封存记录不符。');
      return { files: pkg.files, rubric: pkg.rubric, lockedJudge: pkg.judge };
    }
    const pkg = await sealedAssessmentPackage(this.core, pin, signal);
    const inlineRubric = pkg.files.find(file => file.name === 'rubric.md');
    if (inlineRubric && pkg.rubric && (pkg.rubric.name !== inlineRubric.name || pkg.rubric.text !== inlineRubric.text)) {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '题包的评阅原件不一致。');
    }
    return { files: pkg.files.filter(file => file !== inlineRubric), rubric: pkg.rubric ?? inlineRubric };
  }

  async selectedJudge(pin: ScenarioLock, type: AssessmentSubjectType,
    options: Awaited<ReturnType<MarketSecretaryEvaluation['catalogOptions']>>, signal?: AbortSignal) {
    const publicRow = 'privateScenarioId' in pin ? undefined : options.scenarios.find(row => matchesScenario(row, pin));
    if (!publicRow && !('privateScenarioId' in pin)) throw issue('EVAL_SCENARIO_UNAVAILABLE', '题包版本已变化，请刷新目录。');
    const frozenPin = { ...pin, contentSha256: pin.contentSha256 ?? publicRow?.content_sha256 } as ScenarioLock;
    const source = await this.readScenario(frozenPin, options.account, signal);
    const id = scenarioJudgeId(pin, source.files, type);
    if ((publicRow?.source === 'community' || source.lockedJudge) && id !== 'judges/scenario-standard') {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '这版题使用的裁判与受审目录不符。');
    }
    const judge = source.lockedJudge ? { ...source.lockedJudge,
      name: options.judges.find(row => row.item_id === id && row.commit_sha === source.lockedJudge.commit_sha)?.name ?? id,
    } : selectJudge(id, options.judges);
    return { ...source, judge, contentSha256: pin.contentSha256 ?? publicRow?.content_sha256 };
  }

  async scenarioJudge(pin: ScenarioLock, subject?: MarketPin): Promise<ReturnType<typeof selectJudge> & { scenario_readme_markdown?: string }> {
    const type = subject ? assessmentSubjectType(subject.id) : 'secretary';
    if (!type) throw issue('EVAL_SCENARIO_UNSUPPORTED', '这版题面不适用于所选评测对象。');
    const options = await this.catalogOptions();
    if ('privateScenarioId' in pin) return (await this.selectedJudge(pin, type, options)).judge;
    const row = options.scenarios.find(candidate => matchesScenario(candidate, pin));
    if (!row) throw issue('EVAL_SCENARIO_UNAVAILABLE', '题包版本已变化，请刷新目录。');
    const header = await this.declaration(options.account.origin, row);
    if (!(header.subject_types?.includes(type) ?? type === 'secretary')) {
      throw issue('EVAL_SCENARIO_UNSUPPORTED', '这版题面不适用于所选评测对象。');
    }
    if (row.source === 'community' && header.judge_item_id !== 'judges/scenario-standard') {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '这版题使用的裁判与受审目录不符。');
    }
    const selected = selectJudge(header.judge_item_id, options.judges);
    return header.readme_markdown ? { ...selected, scenario_readme_markdown: header.readme_markdown } : selected;
  }

  async scenarioReadme(pin: ScenarioLock): Promise<{ readme_markdown?: string }> {
    const options = await this.catalogOptions();
    if ('privateScenarioId' in pin) {
      const pkg = await this.privatePackage(
        { private_scenario_id: pin.privateScenarioId, version: pin.version, content_sha256: pin.contentSha256 },
        options.account,
      );
      const readme = pkg.source_files?.find(file => file.name === 'readme.md')?.text.trim();
      return readme ? { readme_markdown: readme } : {};
    }
    const row = options.scenarios.find(candidate => matchesScenario(candidate, pin));
    if (!row) return {};
    const header = await this.declaration(options.account.origin, row);
    return header.readme_markdown ? { readme_markdown: header.readme_markdown } : {};
  }

  private async matchOptions(report: Report, { judges, account }: Awaited<ReturnType<MarketSecretaryEvaluation['catalogOptions']>>) {
    const scenario = report.scenario;
    const privatePackage = 'private_scenario_id' in scenario ? await this.privatePackage(scenario, account) : undefined;
    const scenarioPin = 'item_id' in scenario
      ? { id: scenario.item_id, version: scenario.version, commit: scenario.commit_sha, contentSha256: scenario.content_sha256 }
      : { id: privatePackage!.id, version: scenario.version };
    const current = judges.find(row => row.item_id === report.judge.item_id && row.commit_sha === report.judge.commit_sha);
    const locked = privatePackage?.judge;
    if (locked && (report.judge.item_id !== locked.item_id || report.judge.commit_sha !== locked.commit_sha ||
        report.judge.version !== locked.version || report.judge.content_sha256 !== locked.content_sha256)) {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '报告引用的裁判与私题封存记录不符。');
    }
    const judgePin = { id: report.judge.item_id, version: report.judge.version, commit: report.judge.commit_sha,
      contentSha256: locked?.content_sha256 ?? report.judge.content_sha256 };
    const [sources, rubric] = await Promise.all([
      privatePackage ? privatePackage.files : sealedAssessmentPackage(this.core,
        { ...scenarioPin, commit: 'commit_sha' in scenario ? scenario.commit_sha : '' }).then(pkg => pkg.files),
      sealedAssessmentPackage(this.core, judgePin)]);
    if (scenarioJudgeId(scenarioPin, sources, report.subject.type) !== rubric.id) {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '报告引用的裁判与这版题面的指定裁判不符。');
    }
    if (rubric.files.length !== 1 || !rubric.files[0].text.trim()) {
      throw issue('EVAL_PACKAGE_UNAVAILABLE', '无法核对这个版本的裁判原文，评测材料仍保存在本机。');
    }
    checkRubricScale(rubricScoreScale(rubric.files[0].text), report.result.score_scale);
    return { item_id: rubric.id, version: rubric.version, commit_sha: rubric.commit_sha, name: current?.name ?? rubric.id };
  }

  async prepare({ pin, directory }: z.infer<typeof secretaryEvaluationPrepare>, localRun?: { id: string; origin: string; owner: string | null }) {
    if (this.busy) throw issue('EVAL_SUBMITTING', '已有评测正在提交。');
    const selection = ++this.selection;
    this.draft = undefined;
    await this.verifyPin(pin);
    const options = await this.catalogOptions();
    const owner = selectedOwner(options.account);
    if (localRun && (localRun.origin !== owner.origin || localRun.owner !== null && localRun.owner !== owner.accountId)) {
      throw issue('EVAL_ACCOUNT_CHANGED', '账号或市场已变化，请回到创建本次评测的账号。');
    }
    const bytes = await readEvidence(directory, 'report.json', maxMetadata);
    const report = parseReport(bytes);
    if (report.subject.item_id !== pin.id || report.subject.version !== pin.version || report.subject.commit_sha !== pin.commit) {
      throw issue('EVAL_SNAPSHOT_MISMATCH', '报告与当前评测对象的公开版本及提交不符。');
    }
    const verifiedJudge = await this.matchOptions(report, options);
    const names = new Set(report.artifacts_to_upload.map(value => value.filename.toLowerCase()));
    const kinds = new Set(report.artifacts_to_upload.map(value => value.kind));
    if (names.size !== report.artifacts_to_upload.length || names.has('report.json') || names.has('.') || names.has('..') ||
        kinds.size !== names.size || !kinds.has('transcript') || !kinds.has('work_artifact')) throw invalidFiles();
    const files: FileReceipt[] = [];
    let isWorkspaceSummary = report.evidence_kind === 'workspace_summary';
    for (const declaration of report.artifacts_to_upload) {
      const evidence = await readEvidence(directory, declaration.filename, maxArtifact);
      if (declaration.size_bytes !== undefined && declaration.size_bytes !== evidence.length) throw changedFiles();
      if (!isWorkspaceSummary && declaration.kind === 'transcript') {
        try {
          const parsedTranscript = JSON.parse(evidence.toString('utf8')) as Record<string, unknown>;
          if (parsedTranscript?.format === 'workspace_execution_summary' || parsedTranscript?.team_reference_eligible === false) {
            isWorkspaceSummary = true;
          }
        } catch {
          // Non-JSON or unreadable transcript defaults to standard labeling.
        }
      }
      files.push({ ...declaration, size_bytes: evidence.length, sha256: hash(evidence) });
    }
    const executionMode: 'standard' | 'workspace_summary' = isWorkspaceSummary ? 'workspace_summary' : 'standard';
    const draft = { id: localRun?.id ?? randomUUID(), pin, directory, owner, report, reportSha256: hash(bytes), files };
    if (this.busy) throw issue('EVAL_SUBMITTING', '已有评测正在提交。');
    if (selection !== this.selection) throw issue('EVAL_DRAFT_STALE', '已选择另一份评测材料。');
    this.draft = draft;
    return { id: draft.id, files, scenario: report.scenario, judge: verifiedJudge, metrics: report.metrics,
      cost: report.cost_evidence, costCoverage: report.env_snapshot?.cost_coverage, executionMode };
  }

  private async assertOwner(draft: Draft) {
    const owner = selectedOwner(await this.account());
    if (owner.origin !== draft.owner.origin || owner.accountId !== draft.owner.accountId) {
      throw issue('EVAL_ACCOUNT_CHANGED', '市场来源或账号已变化，请重新核对材料。');
    }
  }

  private async loadRun(id: string, draft: Draft) {
    const reply = await this.request('eval.runs.get', { pathParams: { runId: id }, owner: draft.owner });
    const run = readback.safeParse(reply.body);
    if (reply.status !== 200 || !run.success) throw issue('EVAL_READBACK_FAILED', '暂时未能核对评测回执。');
    const { subject, scenario, judge } = draft.report;
    const row = run.data;
    const questionMatches = 'private_scenario_id' in scenario
      ? row.private_scenario_id === scenario.private_scenario_id && row.scenario_content_sha256 === scenario.content_sha256 &&
        !row.scenario_commit_sha
      : !row.private_scenario_id && row.scenario_item_id === scenario.item_id && row.scenario_commit_sha === scenario.commit_sha &&
        (!scenario.content_sha256 || row.scenario_content_sha256 === scenario.content_sha256);
    if (row.id !== id || row.visibility !== draft.visibility || row.subject_item_id !== subject.item_id ||
        row.subject_version !== subject.version || row.subject_commit_sha !== subject.commit_sha ||
        !questionMatches || row.scenario_version !== scenario.version || row.judge_item_id !== judge.item_id ||
        row.judge_commit_sha !== judge.commit_sha ||
        row.artifacts.length !== draft.files.length) {
      throw issue('EVAL_READBACK_MISMATCH', '服务器回执的可见性、版本或材料与本次选择不一致。');
    }
    return row;
  }

  async confirmPreview(input: z.infer<typeof secretaryEvaluationSubmit>) {
    try {
      const receipt = await this.submit(input);
      return { status: 'submitted' as const, receipt };
    } catch (error) {
      if (error instanceof MarketInstallError && this.draft?.id !== input.id) {
        return { status: 'reselect' as const, message: error.message };
      }
      throw error;
    }
  }

  async submit(input: z.infer<typeof secretaryEvaluationSubmit>) {
    const draft = this.draft;
    if (this.busy || draft?.id !== input.id) throw issue('EVAL_DRAFT_STALE', '请重新核对要提交的评测材料。');
    if (input.visibility === 'public' && 'private_scenario_id' in draft.report.scenario) {
      throw issue('EVAL_PRIVATE_SCENARIO', '私题的原始运行仅本人可见。');
    }
    if (input.visibility === 'public' && !input.publicConsent) {
      throw issue('EVAL_PUBLIC_CONSENT_REQUIRED', '请先确认访客可以查看和下载核验后的材料。');
    }
    if (draft.visibility && draft.visibility !== input.visibility) {
      throw issue('EVAL_VISIBILITY_CHANGED', '这次提交已有可见性记录。若要开始另一份，请重新选择材料。');
    }
    this.busy = true;
    try {
      await this.assertOwner(draft);
      await this.verifyPin(draft.pin);
      const options = await this.catalogOptions();
      const reportBytes = await readEvidence(draft.directory, 'report.json', maxMetadata);
      if (hash(reportBytes) !== draft.reportSha256) {
        this.draft = undefined;
        let message = '预览后 report.json 已变化，请重新选择评测目录。';
        try { await this.matchOptions(parseReport(reportBytes), options); }
        catch (error) {
          if (error instanceof MarketInstallError) message += ' ' + error.message;
        }
        throw issue('EVAL_EVIDENCE_CHANGED', message);
      }
      await this.matchOptions(draft.report, options);
      const files = [];
      for (const file of draft.files) {
        const bytes = await readEvidence(draft.directory, file.filename, maxArtifact);
        if (bytes.length !== file.size_bytes || hash(bytes) !== file.sha256) throw changedFiles();
        files.push({ ...file, bytes });
      }
      await this.assertOwner(draft);
      draft.visibility = input.visibility;
      const receipt = await this.request('eval.runs.create', {
        owner: draft.owner,
        body: {
          client_eval_id: draft.id, eval_mode: 'scenario_eval', visibility: input.visibility,
          subject: draft.report.subject, scenario: draft.report.scenario, judge: draft.report.judge,
          ...(input.visibility === 'public' && { sanitization_consent: input.publicConsent, public_process_artifacts: true }),
          ...(draft.report.env_snapshot ? { env_snapshot: draft.report.env_snapshot } : {}),
          ...(draft.report.metrics ? { metrics: draft.report.metrics } : {}),
          ...(draft.report.used_items ? { used_items: draft.report.used_items } : {}),
          ...(draft.report.equipment_receipts && { equipment_receipts: draft.report.equipment_receipts }),
          ...(draft.report.cost_evidence && { cost_evidence: draft.report.cost_evidence }),
          result: evaluationJudgePayload(draft.report.result), artifacts_to_upload: draft.files.map(({ sha256: _, ...file }) => file),
        },
      });
      const parsed = created.safeParse(receipt.body);
      if ((receipt.status !== 201 && receipt.status !== 200) || !parsed.success) {
        throw issue('EVAL_CREATE_REJECTED', '服务端未接受评测建档。请核对账号权限、版本和材料后重试。');
      }
      const id = parsed.data.evaluation_id;
      let remote = await this.loadRun(id, draft);
      const uploads = new Map(parsed.data.uploads.map(item => [item.artifact_id, item]));
      const matched = files.map(file => {
        const row = remote.artifacts.find(item => item.filename === file.filename && item.kind === file.kind &&
          item.size_bytes === file.size_bytes);
        if (!row || row.uploaded && row.sha256 !== file.sha256) throw changedFiles();
        const slot = row.uploaded ? undefined : uploads.get(row.id);
        if (!row.uploaded && (!slot || slot.filename !== file.filename || slot.kind !== file.kind)) throw changedFiles();
        const url = slot && new URL(slot.same_origin_upload_url ?? slot.upload_url);
        if (url && (url.origin !== draft.owner.origin || url.username || url.password || url.hash ||
            !/^\/api\/storage\/upload\/[^/]+$/.test(url.pathname))) {
          throw issue('EVAL_UPLOAD_TARGET', '上传地址与当前市场服务不符，材料保留在本机。');
        }
        return { file, row, url };
      });
      for (const { file, url } of matched) {
        if (!url) continue;
        await this.assertOwner(draft);
        const result = await this.send(url, { method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(60_000),
          headers: { 'Content-Type': file.content_type }, body: new Uint8Array(file.bytes) });
        if (!result.ok) throw issue('EVAL_UPLOAD_FAILED', '材料上传未完成，原件仍保存在本机。');
      }
      if (remote.status !== 'ready') {
        await this.assertOwner(draft);
        const completed = await this.request('eval.runs.complete', {
          pathParams: { runId: id },
          owner: draft.owner,
          body: {
            artifacts: matched.map(({ file, row }) => ({ artifact_id: row.id, size_bytes: file.size_bytes, sha256: file.sha256 })),
          },
        });
        if (completed.status !== 200) throw issue('EVAL_COMPLETE_FAILED', '服务端未确认材料与评测核验通过，原件仍保存在本机。');
        remote = await this.loadRun(id, draft);
      }
      if (remote.status !== 'ready' || !remote.evidence_eligible ||
          !files.every(file => remote.artifacts.some(item => item.filename === file.filename && item.kind === file.kind &&
            item.uploaded && item.sha256 === file.sha256 && item.size_bytes === file.size_bytes))) {
        throw issue('EVAL_READBACK_FAILED', '回执尚未确认所有材料均通过核验。');
      }
      return { id, visibility: remote.visibility, reportUrl: new URL('/eval/runs/' + id, draft.owner.origin).href };
    } catch (error) {
      if (error instanceof MarketInstallError && ['EVAL_EVIDENCE_CHANGED', 'EVAL_EVIDENCE_INVALID'].includes(error.code)) {
        this.draft = undefined;
      }
      throw error;
    } finally { this.busy = false; }
  }
}
