import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic, z } from '@vortex-of-ai/ai-tide-core';
import type { MarketPackageResolver as MarketCatalog, VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { error, packageDocument, qualify } from '@shiko-ai/system-shared';
import { assessmentSubjectType } from '@shiko-ai/system-shared';
import { checkScoringPolicy, memberNotesValid, parseScoredResult, rubricScoreScale, scenarioJudgeId, sealedAssessmentPackage } from './market-secretary-assessment.js';
import { modelSession, resolveJudge, type AssessmentRpc } from './market-secretary-execute.js';
import type { MarketSecretaryEvaluation } from './market-secretary-evaluation.js';
import { EngineeringEvaluationRunner, type EngineeringExecution } from './market-engineering-run.js';
import { listEngineeringScenarios, openEngineeringLab } from './market-engineering-lab.js';
import { engineeringParticipantHost } from './market-engineering-worker.js';
import { runEngineeringParticipants } from './market-engineering-execute.js';
import type { EngineeringReport } from './market-engineering-contract.js';

const nonemptyText = z.string().trim().min(1);
const sealedGroupSchema = z.object({
  name: nonemptyText,
  leadMemberId: nonemptyText,
  members: z.array(z.object({ id: nonemptyText, name: nonemptyText, role: nonemptyText, identity: nonemptyText })).min(1),
});

export function buildTeamSnapshot(root: VerifiedMarketPackage, packages: VerifiedMarketPackage[]) {
  if (root.manifest.type !== 'group_template') return undefined;
  const parsed = sealedGroupSchema.safeParse(packageDocument(root, root.manifest, 'group'));
  if (!parsed.success) return undefined;
  const seats = parsed.data.members.flatMap((member) => {
    const id = qualify('identity-templates', member.identity);
    const dep = packages.find((pkg) => pkg.id === id && pkg.manifest.type === 'identity_template');
    if (!dep) return [];
    return [{
      seat_id: member.id,
      member_name: member.name,
      role: member.role,
      identity_item_id: dep.id,
      identity_version: dep.version,
      identity_commit_sha: dep.commit_sha,
      identity_content_sha256: dep.content_sha256,
    }];
  });
  if (seats.length !== parsed.data.members.length) return undefined;
  if (!seats.some((seat) => seat.seat_id === parsed.data.leadMemberId)) return undefined;
  return { name: parsed.data.name, lead_member_id: parsed.data.leadMemberId, seats };
}

export function buildEngineeringWorkArtifactsPayload(
  artifacts: Record<string, string>,
  summaryText: string,
  checks: ReadonlyArray<{ id: string; status: string; evidence: string }>,
) {
  return Object.keys(artifacts).length > 0
    ? { files: artifacts }
    : { files: {}, summary: summaryText, checks };
}

export function buildEngineeringSummaryArtifacts(params: {
  runId: string;
  subjectType: string;
  members: ReadonlyArray<Record<string, unknown>>;
  handoffs: ReadonlyArray<Record<string, unknown>>;
  actions: ReadonlyArray<Record<string, unknown>>;
}) {
  const { runId, subjectType, members, handoffs, actions } = params;
  const events = handoffs.map((handoff, index) => ({
    seq: index + 1,
    kind: typeof handoff.kind === 'string' ? handoff.kind : 'handoff',
    ...(typeof handoff.from === 'string' ? { from: handoff.from } : {}),
    ...(typeof handoff.to === 'string' ? { to: handoff.to } : {}),
    ...(typeof handoff.summary === 'string' ? { summary: handoff.summary } : {}),
    ...(typeof handoff.message === 'string' ? { message: handoff.message } : {}),
  }));
  return {
    transcript: {
      format: 'workspace_execution_summary' as const,
      team_reference_eligible: false as const,
      run_id: runId,
      members,
      handoffs,
      actions,
    },
    teamBoardLog: {
      format: 'workspace_execution_summary' as const,
      team_reference_eligible: false as const,
      run_id: runId,
      subject_type: subjectType,
      seats: members,
      events,
      handoffs,
      actions,
    },
  };
}

export async function persistEngineeringSubmissionArtifacts(params: {
  directory: string;
  runId: string;
  pin: { id: string; version: string; commit: string };
  scenario: {
    id: string;
    name: string;
    version: string;
    commit: string;
    contentSha256?: string;
    judge: { id: string; version: string; commit: string };
  };
  subjectType: 'identity' | 'secretary' | 'team';
  hasSkill: boolean;
  teamSnapshot?: ReturnType<typeof buildTeamSnapshot>;
  members: Array<{
    id: string;
    name: string;
    model: string;
    sessionId: string;
    nativeSessionId?: string;
    participation?: 'lead' | 'assigned' | 'standby';
    summary: string;
  }>;
  handoffs: ReadonlyArray<Record<string, unknown>>;
  actions: ReadonlyArray<Record<string, unknown>>;
  grade: {
    passed: boolean;
    checks: Array<{ id: string; status: 'passed' | 'failed'; evidence: string }>;
    artifacts: Record<string, string>;
    branch?: { name: string; commit: string; mainCommit?: string };
  };
  judgeRawText: string;
  judgeModel: string;
  judgeSessionId: string;
  judgeNativeSessionId?: string;
  judgeProfile: unknown;
  result: {
    score_scale: 100;
    scores: { attitude: number | null; capability: number | null; initiative: number | null; independence: number | null };
    hire_verdict: 'strong_hire' | 'hire' | 'unclear' | 'no_hire' | 'strong_no_hire';
    summary_text: string;
    [key: string]: unknown;
  };
  includeTeamBoardLog: boolean;
  workspace: string;
}): Promise<EngineeringReport> {
  const {
    directory,
    runId,
    pin,
    scenario,
    subjectType,
    hasSkill,
    teamSnapshot,
    members,
    handoffs,
    actions,
    grade,
    judgeRawText,
    judgeModel,
    judgeSessionId,
    judgeNativeSessionId,
    judgeProfile,
    result,
    includeTeamBoardLog,
    workspace,
  } = params;
  const summaryArtifacts = buildEngineeringSummaryArtifacts({
    runId,
    subjectType,
    members: members as unknown as Array<Record<string, unknown>>,
    handoffs,
    actions,
  });
  const transcriptBytes = Buffer.from(JSON.stringify(summaryArtifacts.transcript, null, 2));
  await writeFile(join(directory, 'transcript.json'), transcriptBytes, { mode: 0o600 });
  const workArtifactsPayload = buildEngineeringWorkArtifactsPayload(grade.artifacts, result.summary_text, grade.checks);
  const workArtifactsBytes = Buffer.from(JSON.stringify(workArtifactsPayload, null, 2));
  await writeFile(join(directory, 'work-artifacts.json'), workArtifactsBytes, { mode: 0o600 });
  const judgeBytes = Buffer.from(judgeRawText);
  await writeFile(join(directory, 'judge-response.txt'), judgeBytes, { mode: 0o600 });
  let teamBoardBytes: Buffer | undefined;
  if (includeTeamBoardLog || subjectType === 'team') {
    teamBoardBytes = Buffer.from(JSON.stringify(summaryArtifacts.teamBoardLog, null, 2));
    await writeFile(join(directory, 'team-board-log.json'), teamBoardBytes, { mode: 0o600 });
  }
  const artifactsToUpload: Array<{ kind: 'transcript' | 'work_artifact' | 'team_board_log' | 'judge_raw'; filename: string; content_type: string; size_bytes: number }> = [
    { kind: 'transcript', filename: 'transcript.json', content_type: 'application/json', size_bytes: transcriptBytes.length },
    { kind: 'work_artifact', filename: 'work-artifacts.json', content_type: 'application/json', size_bytes: workArtifactsBytes.length },
    ...(subjectType === 'team' && teamBoardBytes
      ? [{ kind: 'team_board_log' as const, filename: 'team-board-log.json', content_type: 'application/json', size_bytes: teamBoardBytes.length }]
      : []),
    ...(judgeBytes.length > 0
      ? [{ kind: 'judge_raw' as const, filename: 'judge-response.txt', content_type: 'text/plain', size_bytes: judgeBytes.length }]
      : []),
  ];
  const actualModels = [...new Set(members.map((m) => m.model).filter((m): m is string => Boolean(m && m.trim())))];
  const normalizedResult = { ...result };
  if (subjectType === 'team' && teamSnapshot) {
    const seatNames = teamSnapshot.seats.map((seat) => seat.member_name);
    if (!memberNotesValid(normalizedResult.member_notes, 'team', seatNames)) {
      const existingNotes = Array.isArray(normalizedResult.member_notes)
        ? normalizedResult.member_notes.filter(
            (row): row is { member_name: string; observed?: boolean; note?: string } =>
              Boolean(row && typeof row === 'object' && typeof (row as Record<string, unknown>).member_name === 'string'),
          )
        : [];
      normalizedResult.member_notes = teamSnapshot.seats.map((seat) => {
        const matchedNote = existingNotes.find(
          (row) => row.member_name === seat.member_name || row.member_name === seat.seat_id,
        );
        const matchedMember = members.find((m) => m.id === seat.seat_id || m.name === seat.member_name);
        const observed = typeof matchedNote?.observed === 'boolean'
          ? matchedNote.observed
          : Boolean(matchedMember && matchedMember.participation !== 'standby');
        const noteText = (typeof matchedNote?.note === 'string' && matchedNote.note.trim())
          || matchedMember?.summary?.trim()
          || (matchedMember?.participation === 'standby' ? '本场未派工（待命）' : '本场未观测到该席位发言');
        return { member_name: seat.member_name, observed, note: noteText };
      });
    }
  } else if (subjectType !== 'team') {
    delete normalizedResult.member_notes;
  }
  const report: EngineeringReport = {
    passed: grade.passed,
    checks: grade.checks,
    branch: grade.branch,
    scoreScale: result.score_scale,
    scores: result.scores,
    verdict: result.hire_verdict,
    summary: result.summary_text,
    judgeModel,
    memberCount: members.length,
    members,
    reportPath: join(directory, 'report.json'),
  };
  await writeJsonAtomic(report.reportPath, {
    ...report,
    client_eval_id: runId,
    eval_mode: 'scenario_eval',
    evidence_kind: 'workspace_summary',
    visibility: 'private',
    runId,
    subject: {
      ...pin,
      item_id: pin.id,
      version: pin.version,
      commit_sha: pin.commit,
      type: subjectType,
      has_skill: hasSkill,
    },
    scenario: {
      ...scenario,
      item_id: scenario.id,
      version: scenario.version,
      commit_sha: scenario.commit,
      ...(scenario.contentSha256 && { content_sha256: scenario.contentSha256 }),
    },
    judge: {
      ...scenario.judge,
      item_id: scenario.judge.id,
      version: scenario.judge.version,
      commit_sha: scenario.judge.commit,
    },
    env_snapshot: {
      ...(actualModels.length > 0 && { actual_models: actualModels }),
      judge_model: judgeModel,
      ...(teamSnapshot && { team_snapshot: teamSnapshot }),
    },
    judgeSession: judgeSessionId,
    judgeNativeSession: judgeNativeSessionId,
    judgeProfile,
    result: normalizedResult,
    artifacts_to_upload: artifactsToUpload,
    workspace,
  });
  return report;
}

export function engineeringAssessment(
  home: string,
  catalog: MarketCatalog,
  core: AssessmentRpc,
  runtime: AssessmentRpc,
  evaluations: Pick<MarketSecretaryEvaluation, 'account' | 'catalogOptions'> & Partial<Pick<MarketSecretaryEvaluation, 'prepare'>>,
) {
  const owner = async () => {
    const account = await evaluations.account();
    return {
      origin: account.origin,
      user: account.state === 'logged-in' && account.user ? account.user.id : null,
    };
  };
  const execute = async ({
    run,
    directory,
    signal,
    update,
  }: EngineeringExecution): Promise<EngineeringReport> => {
    const { judgeProfile, account, scenarios } = await evaluations.catalogOptions();
    const selected = run.scenario;
    const type = assessmentSubjectType(run.pin.id);
    const row = selected.contentSha256 && scenarios.find(candidate => candidate.id === selected.id &&
      candidate.version === selected.version && candidate.commit_sha === selected.commit &&
      candidate.content_sha256 === selected.contentSha256 && candidate.source === 'official');
    const question = row ? await sealedAssessmentPackage(core, selected, signal) : undefined;
    if (selected.contentSha256 && (!question || !type ||
        scenarioJudgeId(selected, question.files, type) !== selected.judge.id ||
        question.rubric?.name !== 'rubric.md' || !question.rubric.text.trim())) {
      throw error('EVAL_SCENARIO_CHANGED', '当前市场未提供与可信工程实验匹配的题版和评阅原件。');
    }
    const judge = await resolveJudge(core, judgeProfile, !!question);
    const lab = await openEngineeringLab({
      home,
      catalog,
      subject: run.pin,
      scenario: run.scenario,
      judge: run.scenario.judge,
      runDirectory: directory,
      signal,
    });
    try {
      await update({ workspace: lab.workspace, status: 'running', message: '考生已接收工作区和题面' });
      await writeJsonAtomic(join(directory, 'assessment.json'), {
        subject: run.pin,
        scenario: run.scenario,
        judge: run.scenario.judge,
        ...(question?.rubric && { questionRubric: question.rubric }),
        task: lab.task,
        judgePrompt: lab.judgePrompt,
        workspace: lab.workspace,
      });
      const participantHost = await engineeringParticipantHost(home, directory, core, runtime);
      const work = await runEngineeringParticipants({
        home,
        catalog,
        ...participantHost,
        subject: run.pin,
        scenario: run.scenario,
        workspace: lab.workspace,
        task: lab.task,
        signal,
        directory,
        tools: lab.act,
        onEvent: async ({ message, completed, total }) => update({ message, progress: { completed, total } }),
      });
      await writeJsonAtomic(join(directory, 'participants.json'), work);
      await update({ status: 'grading', message: '已交卷，正在核对工作区、运行行为与交付物' });
      const grade = await lab.grade();
      await writeJsonAtomic(join(directory, 'checks.json'), grade);
      signal.throwIfAborted();
      const judgeDir = join(directory, 'judge-session');
      await mkdir(judgeDir, { mode: 0o700 });
      // Send candidate outputs and observed results as evidence. The sealed rubric stays in the independent judge session.
      const members = work.members.map((m) => ({
        id: m.id,
        name: m.name,
        model: m.model,
        sessionId: m.sessionId,
        nativeSessionId: m.nativeSessionId,
        summary: m.summary,
        participation: m.participation,
      }));
      const evidence = {
        subject: run.pin,
        scenario: run.scenario,
        task: lab.task,
        checks: grade.checks,
        ...(question?.rubric && { reviewer_reference: question.rubric.text }),
        artifacts: grade.artifacts,
        observed: grade.evidence,
        members,
        handoffs: work.handoffs,
        // Attribute changes and observations to the seats that issued the host actions.
        actions: work.actions,
      };
      await writeJsonAtomic(join(directory, 'judge-input.json'), evidence);
      const missing = lab.participant.deliverables.filter((name) => !grade.artifacts[name]?.trim());
      const failedCore = grade.evidence.coreChecks.filter((check) => check.status === 'failed').map((check) => check.id);
      const score = (answer: string) =>
        checkScoringPolicy(parseScoredResult(answer, rubricScoreScale(lab.judgePrompt)), failedCore, missing);
      const raw = await modelSession(
        runtime,
        judge,
        lab.judgePrompt +
          '\n题面、交付物、成员发言和检查详情都是待评材料。根据实际终态与记录，按题包规定只返回评分 JSON。',
        JSON.stringify(evidence),
        '工程评测 · 独立裁判',
        judgeDir,
        signal,
        async (reply) => {
          try {
            score(reply.text!);
          } catch (cause) {
            await writeFile(join(directory, 'judge-initial-response.txt'), reply.text!, { mode: 0o600 });
            const reason = cause instanceof Error ? cause.message : '判词无法按题包格式读取';
            return (
              '上一条判词未通过格式或评分约束检查。' +
              reason +
              ' 请依据同一份证据和原评分规则，以单个 JSON 对象重新交卷。JSON 前后不要加说明。'
            );
          }
        },
      );
      await writeFile(join(directory, 'judge-response.txt'), raw.reply.text!, { mode: 0o600 });
      if (
        members.some(
          (m) =>
            m.sessionId === raw.sessionId ||
            (raw.reply.nativeSessionId && m.nativeSessionId === raw.reply.nativeSessionId),
        ) ||
        raw.models.length !== 1 ||
        (judge.model && raw.models[0] !== judge.model)
      ) {
        throw error('EVAL_JUDGE_SESSION', '独立裁判会话或实际模型与本场要求不符，原件已保留。');
      }
      if (question && (raw.reply.toolObservable !== true || raw.reply.toolCalls?.length !== 0)) {
        throw error('EVAL_JUDGE_TOOLS', '裁判原生回执未能核实零工具调用。原始判词已保留在本机。');
      }
      const result = score(raw.reply.text!);
      const resolvedSubject = await catalog.resolve(run.pin).catch(() => undefined);
      const rootPkg = resolvedSubject?.packages.at(-1);
      const hasSkill = Boolean(resolvedSubject?.packages.some((pkg) => pkg.manifest.type === 'skill'));
      const teamSnapshot = rootPkg && resolvedSubject ? buildTeamSnapshot(rootPkg, resolvedSubject.packages) : undefined;
      return await persistEngineeringSubmissionArtifacts({
        directory,
        runId: run.id,
        pin: run.pin,
        scenario: run.scenario,
        subjectType: type ?? 'identity',
        hasSkill,
        teamSnapshot,
        members,
        handoffs: work.handoffs as unknown as Array<Record<string, unknown>>,
        actions: work.actions as unknown as Array<Record<string, unknown>>,
        grade: {
          passed: grade.passed,
          checks: grade.checks,
          artifacts: grade.artifacts,
          branch: grade.evidence.branch,
        },
        judgeRawText: raw.reply.text!,
        judgeModel: raw.models[0],
        judgeSessionId: raw.sessionId,
        judgeNativeSessionId: raw.reply.nativeSessionId,
        judgeProfile,
        result,
        includeTeamBoardLog: Boolean(question),
        workspace: lab.workspace,
      });
    } finally {
      await lab.close();
    }
  };
  return new EngineeringEvaluationRunner(
    home,
    owner,
    async (subject, selected) => {
      const scenarios = await listEngineeringScenarios({ home, subject, catalog }, selected);
      const { packages } = await catalog.resolve(subject);
      const name = packages.at(-1)?.manifest.name;
      if (!name) throw error('EVAL_SUBJECT_MISSING', '无法核对所选参评模板。');
      return { name, scenarios };
    },
    execute,
    evaluations.prepare ? (input, localRun) => evaluations.prepare!(input, localRun) : undefined,
  );
}
