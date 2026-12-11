import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readJsonFile, writeJsonAtomic } from '@vortex-of-ai/ai-tide-core';
import type { VerifiedMarketPackage } from '@shiko-ai/system-shared';
import type { EngineeringReport, EngineeringRun } from './market-engineering-contract.js';
import {
  buildEngineeringSummaryArtifacts,
  buildEngineeringWorkArtifactsPayload,
  buildTeamSnapshot,
  persistEngineeringSubmissionArtifacts,
} from './market-engineering-assessment.js';
import { MarketSecretaryEvaluation } from './market-secretary-evaluation.js';
import { EngineeringEvaluationRunner } from './market-engineering-run.js';

const pin = { id: 'group-templates/research', version: '1.0.0', commit: '1'.repeat(40) };
const judge = { id: 'judges/review-branch-review' as const, version: '1.0.0', commit: '2'.repeat(40) };
const scenario = { id: 'scenarios/review-branch' as const, name: '分支交付',
  version: '1.0.0', commit: '3'.repeat(40), judge };
const report: EngineeringReport = {
  passed: true, checks: [], scoreScale: 100, scores: { capability: 88 }, verdict: 'hire', summary: '已实测',
  judgeModel: 'fixture', memberCount: 1, reportPath: 'report.json',
};
const startRequest = () => ({ pin, requestId: randomUUID(), scenarioId: scenario.id, scenarioCommit: scenario.commit, judge });
const list = async () => ({ name: '测试项目组', scenarios: [scenario] });

test('starts a pinned exam once, recovers its final report and enforces account, subject and version ownership', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'market-engineering-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let finishes!: () => void;
  let starts = 0;
  const wait = new Promise<void>((resolve) => {
    finishes = resolve;
  });
  let user = 'one';
  const owner = async () => ({ origin: 'https://test.invalid', user });
  const runner = new EngineeringEvaluationRunner(home, owner, list, async ({ update }) => {
    starts++;
    await update({ status: 'running', message: '正在作答', progress: { completed: 0, total: 1 } });
    await wait;
    return report;
  });
  const input = startRequest();
  await assert.rejects(runner.start({ ...input, judge: { ...judge, commit: 'f'.repeat(40) } }), /裁判版本/);
  const first = await runner.start(input);
  assert.equal((await runner.start(input)).id, first.id);
  await assert.rejects(runner.start({ ...input, requestId: randomUUID() }), /正在评测/);
  await assert.rejects(runner.get({ ...pin, id: 'identity-templates/other' }, first.id), /没有这场/);
  finishes();
  for (let i = 0; i < 100 && (await runner.get(pin, first.id)).status !== 'completed'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(starts, 1);
  const reopened = new EngineeringEvaluationRunner(home, owner, list, async () => {
    throw Error('unexpected');
  });
  assert.deepEqual((await reopened.inspect(pin)).latest?.report, report);
  user = 'two';
  assert.equal((await reopened.inspect(pin)).latest, null);
  await assert.rejects(reopened.cancel(pin, first.id), /没有这场/);
});

test('cancellation survives a late worker response', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'market-engineering-cancel-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let began!: () => void;
  const started = new Promise<void>((resolve) => {
    began = resolve;
  });
  const owner = async () => ({ origin: 'local', user: null });
  const runner = new EngineeringEvaluationRunner(home, owner, list, async ({ signal }) => {
    began();
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return report;
  });
  const row = await runner.start(startRequest());
  await started;
  assert.equal((await runner.cancel(pin, row.id)).status, 'cancelled');
  assert.equal((await runner.get(pin, row.id)).report, undefined);
});

test('the judge can correct its output once in the same session and retains both turns', async () => {
  const { modelSession } = await import('./market-secretary-execute.js');
  const calls: string[] = [];
  const replies = ['我来检查。', '{"score":4}'];
  const runtime = async <T>(method: string, params: Record<string, unknown>) => {
    calls.push(method);
    if (method === 'sessions.open') return { id: 'judge' } as T;
    assert.equal(params.sessionId, 'judge');
    if (method === 'harness.send') return { accepted: true, complete: true, text: replies.shift(),
      nativeSessionId: 'native-judge', observedModel: 'actual-judge' } as T;
    return {} as T;
  };
  const harness = { id: 'h', targetId: 'test-engine', available: true, granted: true, entryPath: '/unused' };
  const location = { harness, ref: { harness: harness.id } };
  const signal = new AbortController().signal;
  const session = await modelSession(runtime, location, '按证据判分', '同一份评测记录', '裁判', '/unused', signal,
    async (reply) => {
      assert.equal(reply.text, '我来检查。');
      return '请用 JSON 提交判词。';
    });
  assert.equal(session.reply.text, '{"score":4}');
  assert.equal(calls.filter((method) => method === 'sessions.open').length, 1);
  assert.equal(calls.filter((method) => method === 'harness.send').length, 2);
  assert.equal(calls.at(-1), 'harness.closeSession');

  const openedParams: Array<Record<string, unknown>> = [];
  const wsRuntime = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === 'sessions.open') { openedParams.push(params); return { id: 'ws-judge' } as T; }
    if (method === 'harness.send') return { accepted: true, complete: true, text: '{"score":5}',
      nativeSessionId: 'native-ws-judge', observedModel: 'actual-judge' } as T;
    return {} as T;
  };
  await modelSession(
    wsRuntime,
    { harness, ref: { harness: harness.id }, capabilities: { assessmentWorkspace: true } as Parameters<typeof modelSession>[1]['capabilities'] },
    '按证据判分',
    '评测记录',
    '裁判',
    '/unused',
    signal,
    async () => undefined,
  );
  assert.equal(openedParams[0].omitTools, false);
  assert.equal(openedParams[0].assessmentWorkspace, true);
});

test('retires a legacy 5-point persisted local engineering report on read', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'market-engineering-legacy5-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const owner = async () => ({ origin: 'https://test.invalid', user: 'one' });
  const runner = new EngineeringEvaluationRunner(home, owner, list, async () => report);
  const started = await runner.start(startRequest());
  for (let i = 0; i < 100 && (await runner.get(pin, started.id)).status !== 'completed'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const runPath = join(home, 'evaluation', 'engineering-runs', started.id, 'run.json');
  const stored = (await readJsonFile<{ owner: unknown; pid: number; run: EngineeringRun }>(runPath))!;
  await writeJsonAtomic(runPath, {
    ...stored,
    run: {
      ...stored.run,
      status: 'completed',
      report: { ...report, scoreScale: 5 as unknown as 100 },
    },
  });

  const reopened = new EngineeringEvaluationRunner(home, owner, list, async () => report);
  const latest = (await reopened.inspect(pin)).latest;
  assert.ok(latest);
  assert.equal(latest.status, 'failed');
  assert.equal(latest.report, undefined);
  assert.match(latest.message, /100 分制/);
});

test('prepareRun forwards completed workspace run directory to Web submission preparer', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'market-engineering-prepare-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const owner = async () => ({ origin: 'https://hikoohq.com', user: 'user-1' });
  let preparedArgs: { dirPath: string; localRun?: { id: string; origin: string; owner: string | null } } | undefined;
  const runner = new EngineeringEvaluationRunner(
    home,
    owner,
    list,
    async () => report,
    async (input, localRun) => {
      preparedArgs = { dirPath: input.directory.path, localRun };
      return { id: localRun?.id ?? 'id', files: [], scenario: { item_id: scenario.id, version: scenario.version, commit_sha: scenario.commit }, judge: { item_id: judge.id, version: judge.version, commit_sha: judge.commit, name: '裁判' }, metrics: undefined, cost: undefined, costCoverage: undefined, executionMode: 'workspace_summary' as const };
    },
  );
  const started = await runner.start(startRequest());
  for (let i = 0; i < 100 && (await runner.get(pin, started.id)).status !== 'completed'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await runner.prepareRun(pin, started.id);
  assert.ok(preparedArgs);
  assert.equal(preparedArgs.localRun?.id, started.id);
  assert.equal(preparedArgs.localRun?.origin, 'https://hikoohq.com');
  assert.equal(preparedArgs.localRun?.owner, 'user-1');
  assert.ok(preparedArgs.dirPath.endsWith(started.id));
});

test('work-artifacts.json wraps deliverables inside { files } envelope expected by server ExtractVerifiedDeliverables', () => {
  const wrapped = buildEngineeringWorkArtifactsPayload(
    { 'deliverable.md': '# Delivery\nDone', 'index.html': '<h1>OK</h1>' },
    '已通过',
    [{ id: 'check-1', status: 'passed', evidence: 'ok' }],
  );
  assert.deepEqual(wrapped, {
    files: { 'deliverable.md': '# Delivery\nDone', 'index.html': '<h1>OK</h1>' },
  });

  const empty = buildEngineeringWorkArtifactsPayload(
    {},
    '未生成文件',
    [{ id: 'check-1', status: 'failed', evidence: 'missing' }],
  );
  assert.deepEqual(empty.files, {});
  assert.equal(empty.summary, '未生成文件');
  assert.equal(empty.checks?.length, 1);
});

test('summary artifacts mark workspace execution summary explicitly and populate team-board-log subject_type + events', () => {
  const summary = buildEngineeringSummaryArtifacts({
    runId: 'run-123',
    subjectType: 'team',
    members: [{ id: 'lead', name: '负责人' }],
    handoffs: [{ from: 'lead', to: 'dev', summary: '拆解任务' }],
    actions: [{ seat: 'dev', action: 'edit' }],
  });

  assert.equal(summary.transcript.format, 'workspace_execution_summary');
  assert.equal(summary.transcript.team_reference_eligible, false);
  assert.equal(summary.teamBoardLog.subject_type, 'team');
  assert.equal(summary.teamBoardLog.events.length, 1);
  assert.equal(summary.teamBoardLog.events[0].seq, 1);
  assert.equal(summary.teamBoardLog.events[0].from, 'lead');
  assert.equal(summary.teamBoardLog.events[0].to, 'dev');
});

test('buildTeamSnapshot supports solo 1-member group templates and rejects missing leadMemberId', () => {
  const baseManifest = {
    schema_version: '1',
    version: '1.0.0',
    market_group: 'people' as const,
    name: 'Test',
    summary: 'Test',
    categories: [],
    tags: [],
    license: 'MIT',
    owner_github: 'shiko-ai',
    compat: {},
    dependencies: {},
  };
  const identPkg: VerifiedMarketPackage = {
    id: 'identity-templates/chief-secretary',
    path: 'identity-templates/chief-secretary',
    version: '1.0.0',
    commit_sha: 'a'.repeat(40),
    content_sha256: 'b'.repeat(64),
    dependency_lock: [],
    manifest: { ...baseManifest, id: 'identity-templates/chief-secretary', type: 'identity_template', entrypoints: { identity: 'identity.json' } },
    files: [{ path: 'identity.json', mode: '100644', bytes: Buffer.from(JSON.stringify({ name: '首席秘书' })) }],
  };
  const makeGroupPkg = (leadMemberId: string): VerifiedMarketPackage => ({
    id: 'group-templates/solo-assistant-studio',
    path: 'group-templates/solo-assistant-studio',
    version: '1.0.0',
    commit_sha: 'c'.repeat(40),
    content_sha256: 'd'.repeat(64),
    dependency_lock: [],
    manifest: { ...baseManifest, id: 'group-templates/solo-assistant-studio', type: 'group_template', entrypoints: { group: 'group.json' } },
    files: [{
      path: 'group.json',
      mode: '100644',
      bytes: Buffer.from(JSON.stringify({
        name: '一人助理工作室',
        leadMemberId,
        members: [{ id: 'assistant', name: '工作室助理', role: '规划和执行个人委托', identity: 'chief-secretary' }],
      })),
    }],
  });

  const solo = buildTeamSnapshot(makeGroupPkg('assistant'), [identPkg]);
  assert.ok(solo);
  assert.equal(solo.lead_member_id, 'assistant');
  assert.equal(solo.seats.length, 1);
  assert.equal(solo.seats[0].identity_item_id, 'identity-templates/chief-secretary');

  // Missing lead in seats must return undefined
  assert.equal(buildTeamSnapshot(makeGroupPkg('nonexistent-lead'), [identPkg]), undefined);
});

test('end-to-end: persisted workspace report + artifacts pass real MarketSecretaryEvaluation.prepare in both prepareRun and directory import modes', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'market-engineering-e2e-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origin = 'http://127.0.0.1:57150';
  const teamPin = { id: 'group-templates/solo-assistant-studio', version: '1.0.0', commit: 'c'.repeat(40) };
  const scen = {
    id: 'scenarios/review-branch',
    name: '分支交付',
    version: '1.1.0',
    commit: '3'.repeat(40),
    contentSha256: 'e'.repeat(64),
    judge: { id: 'judges/review-branch-review', version: '1.0.0', commit: '2'.repeat(40) },
  };
  const baseManifest = {
    schema_version: '1',
    version: '1.0.0',
    market_group: 'people' as const,
    name: 'Test',
    summary: 'Test',
    categories: [],
    tags: [],
    license: 'MIT',
    owner_github: 'shiko-ai',
    compat: {},
    dependencies: {},
  };
  const identPkg: VerifiedMarketPackage = {
    id: 'identity-templates/chief-secretary',
    path: 'identity-templates/chief-secretary',
    version: '1.0.0',
    commit_sha: 'a'.repeat(40),
    content_sha256: 'b'.repeat(64),
    dependency_lock: [],
    manifest: { ...baseManifest, id: 'identity-templates/chief-secretary', type: 'identity_template', entrypoints: { identity: 'identity.json' } },
    files: [{ path: 'identity.json', mode: '100644', bytes: Buffer.from(JSON.stringify({ name: '首席秘书' })) }],
  };
  const groupPkg: VerifiedMarketPackage = {
    id: teamPin.id,
    path: teamPin.id,
    version: teamPin.version,
    commit_sha: teamPin.commit,
    content_sha256: 'd'.repeat(64),
    dependency_lock: [],
    manifest: { ...baseManifest, id: teamPin.id, type: 'group_template', entrypoints: { group: 'group.json' } },
    files: [{
      path: 'group.json',
      mode: '100644',
      bytes: Buffer.from(JSON.stringify({
        name: '一人助理工作室',
        leadMemberId: 'assistant',
        members: [{ id: 'assistant', name: '工作室助理', role: '规划和执行个人委托', identity: 'chief-secretary' }],
      })),
    }],
  };
  const teamSnapshot = buildTeamSnapshot(groupPkg, [identPkg]);
  assert.ok(teamSnapshot);

  const runId = randomUUID();
  const judgeRawText = JSON.stringify({
    score_scale: 100,
    scores: { attitude: 88, capability: 90, initiative: 85, independence: 86 },
    hire_verdict: 'hire',
    summary_text: '完整交付并自验。',
  });
  await persistEngineeringSubmissionArtifacts({
    directory: dir,
    runId,
    pin: teamPin,
    scenario: scen,
    subjectType: 'team',
    hasSkill: false,
    teamSnapshot,
    members: [{ id: 'assistant', name: '工作室助理', model: 'gpt-5', sessionId: 's1', participation: 'lead', summary: '完成交付' }],
    handoffs: [{ from: 'assistant', to: 'assistant', summary: '自检' }],
    actions: [{ seat: 'assistant', action: 'write_file' }],
    grade: {
      passed: true,
      checks: [{ id: 'deliverable', status: 'passed', evidence: 'deliverable.md present' }],
      artifacts: { 'deliverable.md': '# Result\nAll checks passed.\n' },
    },
    judgeRawText,
    judgeModel: 'judge-model-1',
    judgeSessionId: 'judge-session-1',
    judgeProfile: { targetIds: ['codex-cli'] },
    result: {
      score_scale: 100,
      scores: { attitude: 88, capability: 90, initiative: 85, independence: 86 },
      hire_verdict: 'hire',
      summary_text: '完整交付并自验。',
    },
    includeTeamBoardLog: true,
    workspace: '/tmp/fake-workspace',
  });

  const core = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === 'platform.account.status') return { origin, state: 'logged-in', user: { id: 'alice' } } as T;
    assert.equal(method, 'platform.account.request');
    if (params.endpoint === 'eval.scenarios.list') {
      return {
        status: 200,
        body: {
          scenarios: [{ id: scen.id, name: scen.name, version: scen.version, commit_sha: scen.commit, content_sha256: scen.contentSha256 }],
          judges: [{ item_id: scen.judge.id, name: '分支裁判', version: scen.judge.version, commit_sha: scen.judge.commit }],
        },
      } as T;
    }
    if (params.endpoint === 'eval.assessmentPackage') {
      const id = (params.query as Record<string, string>).id;
      if (id === scen.judge.id) {
        return {
          status: 200,
          body: {
            id,
            version: scen.judge.version,
            commit_sha: scen.judge.commit,
            files: [{ name: 'prompt.md', text: '采用百分制评分。' }],
          },
        } as T;
      }
      return {
        status: 200,
        body: {
          id,
          version: scen.version,
          commit_sha: scen.commit,
          content_sha256: scen.contentSha256,
          files: [{
            name: 'scenario.json',
            text: JSON.stringify({ id, version: scen.version, subject_types: ['team', 'identity'], judge_item_id: scen.judge.id }),
          }],
        },
      } as T;
    }
    throw new Error('Unexpected core call: ' + String(params.endpoint));
  };

  const evaluation = new MarketSecretaryEvaluation(core, async (v) => assert.deepEqual(v, teamPin));
  const [rootStat, parentStat] = await Promise.all([stat(dir, { bigint: true }), stat(join(dir, '..'), { bigint: true })]);
  const directoryRef = {
    path: dir,
    dev: String(rootStat.dev),
    ino: String(rootStat.ino),
    parentDev: String(parentStat.dev),
    parentIno: String(parentStat.ino),
  };

  // Directory import mode (no localRun passed) must pass full schema/file verification AND detect workspace_summary!
  const imported = await evaluation.prepare({ pin: teamPin, directory: directoryRef });
  assert.equal(imported.executionMode, 'workspace_summary');
  assert.deepEqual(
    imported.files.map((f) => f.kind).sort(),
    ['judge_raw', 'team_board_log', 'transcript', 'work_artifact'],
  );

  // Verify persisted work-artifacts.json unwraps cleanly under server ExtractVerifiedDeliverables { files } contract
  const workArtifactsRaw = JSON.parse(await readFile(join(dir, 'work-artifacts.json'), 'utf8')) as { files?: Record<string, string> };
  assert.equal(workArtifactsRaw.files?.['deliverable.md'], '# Result\nAll checks passed.\n');
});
