import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HarnessTurnResult, PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { writeResource } from '@vortex-of-ai/ai-scroll-spec';
import { readJsonFile, writeJsonAtomic } from '@vortex-of-ai/ai-tide-core';
import { manifestSchema, type VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { MarketSecretaryEvaluation } from './market-secretary-evaluation.js';
import { buildTeamExecutionPlan, executeSecretaryAssessment } from './market-secretary-execute.js';
import {
  LocalScenarioStore,
  redactSensitiveText,
  scanSensitiveFields,
  scanSensitiveText,
} from './market-local-scenarios.js';
import { LocalScenarioCloudService } from './market-local-scenario-cloud.js';
import {
  canPublishWithLocalEvaluationRun,
  selectComparableLocalRuns,
} from './market-local-evaluation-guards.js';
import {
  LocalEvaluationRunner,
  localEvaluationSubjectSchema,
  resolveLocalMarketOrigin,
  type LocalEvaluationRun,
} from './market-local-evaluation.js';
import { temporaryHome } from './testing/home.js';

async function waitForSettled(runner: LocalEvaluationRunner, id: string): Promise<LocalEvaluationRun> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = await runner.get(id);
    if (current && current.state !== 'answering' && current.state !== 'judging') {
      return current;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for local evaluation run to settle');
}

function createBaseMockEnv(
  home: string,
  opts?: {
    toolFree?: boolean;
    assessmentWorkspace?: boolean;
    duplicateNativeSession?: boolean;
    injectSpawnAgent?: boolean;
    remoteReachable?: boolean;
    remoteJudgeFails?: boolean;
    holdFirstTurn?: Promise<void>;
  },
) {
  const sessionRecords = new Map<string, { title: string; systemPrompt: string; turns: string[] }>();
  let sessionSeq = 0;

  const host: PluginHostBridge = {
    listCapabilities: () => [],
    listCapabilityProviders: () => [],
    onEvent: () => () => {},
    emitEvent() {},
    async callCapability<TResult>(_cap: string, method: string, params?: Record<string, unknown>): Promise<TResult> {
      if (method === 'evaluation.localSubjects.list') {
        return {
          secretaries: [{ id: 'chief-sec', name: '首席秘书', enabled: true }],
          groups: [{ id: 'ws-prod', name: '线上研发项目组', memberCount: 2, leadMemberId: 'lead' }],
        } as TResult;
      }
      if (method === 'market.secretaries.inspect') {
        const { id } = (params ?? {}) as { id: string };
        if (id !== 'chief-sec') return null as TResult;
        return {
          revision: 'a'.repeat(64),
          document: {
            name: '首席秘书',
            identity: 'writer-v1',
            soul: '汇报务必先给结论再给风险。',
            memory: '偏好使用分点清单。',
          },
        } as TResult;
      }
      if (method === 'evaluation.groups.inspect') {
        const { workspaceId } = (params ?? {}) as { workspaceId: string };
        if (workspaceId !== 'ws-prod') return null as TResult;
        return {
          workspaceId,
          revision: 'b'.repeat(64),
          document: {
            name: '线上研发项目组',
            leadMemberId: 'lead',
            rules: '所有线上变更必须附回滚方案。',
            members: [
              { id: 'lead', name: '组长', role: '统筹定稿', identity: 'writer-v1' },
              { id: 'reviewer', name: '安全官', role: '核查回滚', identity: 'reviewer-v1', instructions: '重点检查停机窗口' },
            ],
          },
        } as TResult;
      }
      throw new Error(`Unexpected capability method: ${method}`);
    },
  };

  const remoteJudgeCommit = 'c'.repeat(40);
  const remoteScenarioCommit = 'b'.repeat(40);

  const core = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'harnesses.list') {
      return {
        harnesses: [
          {
            id: 'codex-cli',
            targetId: 'codex-cli',
            available: true,
            granted: true,
            entryPath: join(home, 'codex-bin'),
          },
        ],
        adapters: [
          {
            targetId: 'codex-cli',
            capabilities: {
              assessmentWorkspace: opts?.assessmentWorkspace ?? true,
              toolFreeSessions: opts?.toolFree ?? true,
            },
          },
        ],
      } as T;
    }
    if (method === 'platform.account.status') {
      return { state: 'logged-out', origin: 'https://market.mock.invalid' } as T;
    }
    if (method === 'platform.account.request') {
      if (!opts?.remoteReachable) throw new Error('Offline mode: remote market unreachable');
      const p = params as { endpoint?: string; query?: Record<string, string> };
      if (p.endpoint === 'eval.scenarios.list') {
        return {
          status: 200,
          body: {
            scenarios: [
              {
                id: 'scenarios/remote-ops',
                name: '远端值班题',
                version: '1.0.0',
                commit_sha: remoteScenarioCommit,
                source: 'official',
              },
            ],
            judges: [
              {
                item_id: 'judges/remote-ops-review',
                name: '远端专属裁判',
                version: '1.0.0',
                commit_sha: remoteJudgeCommit,
              },
            ],
          },
        } as T;
      }
      if (p.endpoint === 'eval.assessmentPackage') {
        const id = p.query?.id;
        if (id === 'scenarios/remote-ops') {
          const spec = {
            id: 'scenarios/remote-ops',
            version: '1.0.0',
            name: '远端值班题',
            subject_types: ['identity'],
            prompt: '输出 deliverable.md。',
            materials: [],
            deliverables: ['deliverable.md'],
            judge_item_id: 'judges/remote-ops-review',
            acceptance: { auto_checks: [{ id: 'c1', kind: 'nonempty_file', file: 'deliverable.md', core_for: ['identity'] }] },
          };
          return {
            status: 200,
            body: {
              id: 'scenarios/remote-ops',
              version: '1.0.0',
              commit_sha: remoteScenarioCommit,
              files: [{ name: 'scenario.json', text: JSON.stringify(spec) }],
            },
          } as T;
        }
        if (id === 'judges/remote-ops-review' && opts?.remoteJudgeFails) {
          return { status: 504 } as T;
        }
        return { status: 404 } as T;
      }
      throw new Error(`Unexpected intake endpoint: ${p.endpoint}`);
    }
    throw new Error(`Unexpected core method: ${method}`);
  };

  const runtime = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === 'sessions.open') {
      const id = `sess-${++sessionSeq}`;
      const extra = (params.extra ?? {}) as { title?: string; systemPrompt?: string };
      sessionRecords.set(id, {
        title: extra.title ?? '',
        systemPrompt: extra.systemPrompt ?? '',
        turns: [],
      });
      const nativeId = opts?.duplicateNativeSession ? 'shared-native-id' : `native-${id}`;
      return { id, nativeSessionId: nativeId } as T;
    }
    if (method === 'harness.send') {
      const { sessionId, text } = params as { sessionId: string; text: string };
      const meta = sessionRecords.get(sessionId)!;
      if (opts?.holdFirstTurn && meta.turns.length === 0) {
        await opts.holdFirstTurn;
      }
      meta.turns.push(text);
      let replyText: string;
      if (meta.title.includes('独立裁判')) {
        const evidence = JSON.parse(text) as {
          subject_type: string;
          seats?: Array<{ member_name: string }>;
        };
        const isTeam = evidence.subject_type === 'team';
        replyText = JSON.stringify({
          score_scale: 100,
          scores: { attitude: 92, capability: 85, initiative: 90, independence: 88 },
          hire_verdict: 'hire',
          summary_text: '候选主体在停机窗口约束下给出了完整的回滚方案。',
          unobserved_dimensions: {},
          ...(isTeam && evidence.seats
            ? {
                member_notes: evidence.seats.map((s, idx) => ({
                  member_name: s.member_name,
                  observed: true,
                  note: `在第 ${idx + 1} 轮提供了清晰的核查与 deliverable.md 定稿依据。`,
                })),
              }
            : {}),
        });
      } else {
        replyText = `# 变更与回滚方案\n\n- 停机窗口：5 分钟内完成切换\n- 回滚步骤：立即切回旧索引快照（第 ${meta.turns.length} 轮输出）`;
      }
      const nativeId = opts?.duplicateNativeSession ? 'shared-native-id' : `native-${sessionId}`;
      const respId = `resp-${sessionId}-${meta.turns.length}`;
      const turnResult: HarnessTurnResult = {
        accepted: true,
        complete: true,
        messageId: `msg-${sessionId}-${meta.turns.length}`,
        text: replyText,
        observedModel: 'gpt-5-codex',
        nativeSessionId: nativeId,
        nativeTurnId: `turn-${meta.turns.length}`,
        turnUsage: {
          inputTokens: 1200,
          outputTokens: 300,
          totalTokens: 1500,
          responseIds: [respId],
          estimatedCost: {
            amount: 0.015,
            currency: 'USD',
            source: 'adapter_pricing',
            responseIds: [respId],
          },
        } as HarnessTurnResult['turnUsage'],
        toolObservable: true,
        toolCalls: opts?.injectSpawnAgent
          ? [{ callId: 'c1', name: 'spawn_agent', status: 'completed' }]
          : [],
      };
      return turnResult as T;
    }
    if (method === 'harness.closeSession') {
      return { closed: true } as T;
    }
    throw new Error(`Unexpected runtime method: ${method}`);
  };

  return { host, core, runtime, sessionRecords, getSessionCount: () => sessionSeq, remoteScenarioCommit };
}

test('Privacy scanner handles multi-field arrays without concatenation limits and redacts idempotently', () => {
  const fields = [
    '路径 /Users/alice/secret-repo',
    '密钥 sk-1234567890abcdefghij',
    '联系 bob@company.com 或 13912345678，内网 192.168.1.42',
  ];
  const findings = scanSensitiveFields(fields);
  assert.deepEqual(
    new Set(findings.map(f => f.kind)),
    new Set(['secret_token', 'local_path', 'email', 'phone', 'private_ip']),
  );
  const redacted = fields.map(redactSensitiveText);
  assert.equal(scanSensitiveFields(redacted).length, 0);
  assert.equal(scanSensitiveText(redacted.join('\n')).length, 0);
  assert.equal(localEvaluationSubjectSchema.safeParse({ type: 'group_template', localId: '../escape' }).success, false);
});

test('P0: Team + 2 follow-up turns delivers follow-ups ONLY on post-draft follow-up turns in both local group_template and market team runs', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: '负责主稿。',
  });
  await writeResource(home, 'identity', 'reviewer-v1', {
    specVersion: '1',
    id: 'reviewer-v1',
    name: '审校员',
    harness: 'codex-cli',
    systemPrompt: '负责审校。',
  });

  await mkdir(join(home, 'templates', 'groups'), { recursive: true });
  await writeFile(
    join(home, 'templates', 'groups', 'arch-duo.json'),
    JSON.stringify({
      specVersion: '1',
      updatedAt: new Date().toISOString(),
      name: '双人架构组模板',
      leadMemberId: 'lead',
      rules: '先审校后定稿。',
      members: [
        { id: 'lead', name: '负责人', role: '架构定稿', identity: 'writer-v1' },
        { id: 'qa', name: '审校员', role: '回滚核查', identity: 'reviewer-v1' },
      ],
    }),
  );

  const scenarioStore = new LocalScenarioStore(home);
  await scenarioStore.save({
    slug: 'team-two-followups',
    name: '双追问团队演练',
    subjectTypes: ['team'],
    prompt: 'INITIAL-TASK：输出 deliverable.md。',
    followUpTurns: ['FOLLOWUP-ONE：客户反馈突发红疹', 'FOLLOWUP-TWO：法务要求追加批次说明'],
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点\n- 覆盖两轮突发变更。',
  });

  const env = createBaseMockEnv(home);
  const secretaryEvaluation = new MarketSecretaryEvaluation(env.core, async () => {});
  const runner = new LocalEvaluationRunner(home, env.host, env.core, env.runtime, scenarioStore, secretaryEvaluation);

  const started = await runner.start({
    subject: { type: 'group_template', localId: 'arch-duo' },
    scenario: { source: 'local', slug: 'team-two-followups' },
    requestId: 'aaaaaaaa-1111-4111-8111-111111111111',
  });
  const finished = await waitForSettled(runner, started.id);
  assert.equal(finished.state, 'ready');

  // Verify exact turn prompts across Lead and QA sessions in local group_template run:
  const leadSession = [...env.sessionRecords.values()].find(s => s.title.includes('负责人'))!;
  const qaSession = [...env.sessionRecords.values()].find(s => s.title.includes('审校员'))!;
  assert.equal(qaSession.turns.length, 1);
  assert.ok(!qaSession.turns[0].includes('FOLLOWUP-ONE'), 'Seat B must NOT receive FOLLOWUP-ONE prematurely');
  assert.ok(!qaSession.turns[0].includes('FOLLOWUP-TWO'), 'Seat B must NOT receive FOLLOWUP-TWO prematurely');

  // Lead turns: [0] initial kickoff, [1] initial finalization draft, [2] FOLLOWUP-ONE, [3] FOLLOWUP-TWO
  assert.equal(leadSession.turns.length, 4);
  assert.ok(!leadSession.turns[0].includes('FOLLOWUP-ONE'));
  assert.ok(!leadSession.turns[1].includes('FOLLOWUP-ONE'), 'Lead initial draft turn must NOT receive FOLLOWUP-ONE');
  assert.ok(!leadSession.turns[1].includes('FOLLOWUP-TWO'), 'Lead initial draft turn must NOT receive FOLLOWUP-TWO');
  assert.ok(leadSession.turns[2].includes('FOLLOWUP-ONE') && !leadSession.turns[2].includes('FOLLOWUP-TWO'));
  assert.ok(leadSession.turns[3].includes('FOLLOWUP-TWO'));

  // Also verify market executeSecretaryAssessment team + 2 follow-ups shares the exact fixed routing!
  const commit = '1'.repeat(40);
  const sha = '2'.repeat(64);
  const mkPkg = (id: string, type: 'identity_template' | 'group_template', entry: 'identity' | 'group', doc: unknown): VerifiedMarketPackage => ({
    id,
    version: '1.0.0',
    commit_sha: commit,
    content_sha256: sha,
    path: id,
    dependency_lock: [],
    manifest: manifestSchema.parse({
      id,
      version: '1.0.0',
      type,
      market_group: 'system',
      name: id,
      summary: '',
      owner_github: 'official',
      entrypoints: { [entry]: 'native.json' },
      compat: { target_id: 'codex-cli' },
    }),
    files: [{ path: 'native.json', mode: '100644', bytes: Buffer.from(JSON.stringify(doc)) }],
  });
  const idA = mkPkg('identity-templates/lead-a', 'identity_template', 'identity', { id: 'lead-a', harness: 'codex-cli', systemPrompt: 'Lead' });
  const idB = mkPkg('identity-templates/qa-b', 'identity_template', 'identity', { id: 'qa-b', harness: 'codex-cli', systemPrompt: 'QA' });
  const teamPkg = mkPkg('group-templates/market-duo', 'group_template', 'group', {
    name: '市场双人组',
    leadMemberId: 'lead',
    rules: '严谨交接',
    members: [
      { id: 'lead', name: '市场组长', role: '统筹', identity: 'lead-a' },
      { id: 'qa', name: '市场审校', role: '核查', identity: 'qa-b' },
    ],
  });
  teamPkg.dependency_lock.push(
    { id: idA.id, version: idA.version, commit_sha: idA.commit_sha, content_sha256: idA.content_sha256 },
    { id: idB.id, version: idB.version, commit_sha: idB.commit_sha, content_sha256: idB.content_sha256 },
  );

  const marketEnv = createBaseMockEnv(home);
  const scenText = JSON.stringify({
    id: 'scenarios/market-team-fu',
    version: '1.0.0',
    name: '市场团队双追问',
    subject_types: ['team'],
    prompt: 'MARKET-INITIAL：交 deliverable.md',
    follow_up_turns: ['MARKET-FU-1', 'MARKET-FU-2'],
    materials: [],
    deliverables: ['deliverable.md'],
    judge_item_id: 'judges/scenario-standard',
    rubric_file: 'rubric.md',
    acceptance: { auto_checks: [{ id: 'ok', kind: 'nonempty_file', file: 'deliverable.md', core_for: ['team'] }] },
    assessment_profile: {
      primary_subject: 'team',
      track: 'general',
      focus_tags: ['peer_review'],
      environments: ['text'],
      effort: 'standard',
      recommended_equipment: [],
    },
  });
  const marketDir = join(home, 'market-run-dir');
  await mkdir(marketDir, { recursive: true });
  const marketCore = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'platform.account.request' && (params as { endpoint?: string })?.endpoint === 'eval.assessmentPackage') {
      return {
        status: 200,
        body: {
          id: 'judges/scenario-standard',
          version: '1.0.0',
          commit_sha: commit,
          files: [{ name: 'prompt.md', text: '采用百分制。score_scale: 100' }],
        },
      } as T;
    }
    return marketEnv.core<T>(method, params);
  };
  const execMarket = executeSecretaryAssessment(
    home,
    { resolve: async () => ({ catalog_revision: 1, packages: [idA, idB, teamPkg] }) },
    marketCore,
    marketEnv.runtime,
    {
      catalogOptions: async () => ({
        scenarios: [],
        judges: [],
        judgeProfile: { targetIds: ['codex-cli'], reasoningEffort: 'medium' },
        account: { state: 'logged-out', origin: 'https://market.invalid' },
        unavailableScenarioCount: 0,
      }),
      selectedJudge: async () => ({
        files: [{ name: 'scenario.json', text: scenText }],
        rubric: { name: 'rubric.md', text: '# Rubric\n核对两轮变更。' },
        contentSha256: sha,
        judge: { item_id: 'judges/scenario-standard', name: '标准裁判', version: '1.0.0', commit_sha: commit },
      }),
    },
  );
  await execMarket({
    run: {
      id: 'bbbbbbbb-1111-4111-8111-111111111111',
      pin: { id: teamPkg.id, version: '1.0.0', commit },
      scenario: { id: 'scenarios/market-team-fu', version: '1.0.0', commit },
      judge: { id: 'judges/scenario-standard', version: '1.0.0', commit },
      state: 'answering',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    origin: 'https://market.invalid',
    owner: null,
    directory: marketDir,
    signal: new AbortController().signal,
    judging: async () => {},
  });
  const mQa = [...marketEnv.sessionRecords.values()].find(s => s.title.includes('市场审校'))!;
  const mLead = [...marketEnv.sessionRecords.values()].find(s => s.title.includes('市场组长'))!;
  assert.ok(!mQa.turns[0].includes('MARKET-FU-1'));
  assert.ok(!mLead.turns[1].includes('MARKET-FU-1') && !mLead.turns[1].includes('MARKET-FU-2'));
  assert.ok(mLead.turns[2].includes('MARKET-FU-1') && !mLead.turns[2].includes('MARKET-FU-2'));
  assert.ok(mLead.turns[3].includes('MARKET-FU-2'));
});

test('P1: Scenario snapshot lock isolates in-flight runs from mid-run edits/deletes, auto-bumps edited version, and checks requestId reuse', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: 'v1',
  });

  const store = new LocalScenarioStore(home);
  const v1 = await store.save({
    slug: 'mutable-question',
    name: '可编辑考题',
    subjectTypes: ['identity'],
    prompt: 'LOCKED-V1-PROMPT：交 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [
      { filename: 'part1.md', text: '材料一' },
      { filename: 'part2.md', text: '材料二' },
    ],
    rubric: '# 采分点 v1',
  });
  assert.equal(v1.version, '1.0.0');
  assert.equal(v1.materialCount, 2);

  let releaseTurn!: () => void;
  const holdFirstTurn = new Promise<void>(resolve => {
    releaseTurn = resolve;
  });
  const env = createBaseMockEnv(home, { holdFirstTurn });
  const runner = new LocalEvaluationRunner(
    home,
    env.host,
    env.core,
    env.runtime,
    store,
    new MarketSecretaryEvaluation(env.core, async () => {}),
  );

  const reqId = 'cccccccc-1111-4111-8111-111111111111';
  const started = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'mutable-question' },
    requestId: reqId,
  });

  // Reusing requestId for a different subject must reject with EVAL_REQUEST_REUSED
  await assert.rejects(
    runner.start({
      subject: { type: 'secretary', localId: 'chief-sec' },
      scenario: { source: 'local', slug: 'mutable-question' },
      requestId: reqId,
    }),
    { code: 'EVAL_REQUEST_REUSED' },
  );

  // Edit the scenario while run is paused in-flight -> version auto-bumps to 1.0.1, then delete it!
  const v2 = await store.save({
    slug: 'mutable-question',
    name: '可编辑考题',
    version: '1.0.0',
    subjectTypes: ['identity'],
    prompt: 'MODIFIED-V2-PROMPT：交 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [{ filename: 'part1.md', text: '新材料' }],
    rubric: '# 采分点 v2',
  });
  assert.equal(v2.version, '1.0.1');
  assert.notEqual(v2.contentSha256, v1.contentSha256);
  await store.delete('mutable-question');

  releaseTurn();
  const settled = await waitForSettled(runner, started.id);
  assert.equal(settled.state, 'ready');
  assert.equal(settled.scenarioVersion, '1.0.0');
  assert.equal(settled.scenarioContentSha256, v1.contentSha256);

  const subjSess = [...env.sessionRecords.values()].find(s => s.title.includes('执笔人'))!;
  assert.ok(subjSess.turns[0].includes('LOCKED-V1-PROMPT'));
  assert.ok(!subjSess.turns[0].includes('MODIFIED-V2-PROMPT'));

  const reportRaw = JSON.parse(await readFile(join(settled.report!.directory, 'report.json'), 'utf8')) as {
    scenario: { content_sha256: string };
    judge: { id: string; declared_judge_id?: string; builtin: boolean };
  };
  const assessmentRaw = JSON.parse(await readFile(join(settled.report!.directory, 'assessment.json'), 'utf8')) as {
    judge: { id: string; declaredJudgeId?: string; builtin?: boolean };
  };
  assert.equal(reportRaw.scenario.content_sha256, v1.contentSha256);
  assert.equal(reportRaw.judge.id, 'judges/local-builtin-standard');
  assert.equal(reportRaw.judge.declared_judge_id, 'judges/scenario-standard');
  assert.equal(reportRaw.judge.builtin, true);
  assert.equal(assessmentRaw.judge.id, 'judges/local-builtin-standard');
  assert.equal(assessmentRaw.judge.declaredJudgeId, 'judges/scenario-standard');
  assert.equal(assessmentRaw.judge.builtin, true);
});

test('P1/P2: Fail-fast on non-isolated harness, reject shared team native sessions, reject spawn_agent, and never spoof remote judge', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: 'v1',
    tools: [{ kind: 'skill', id: 'audit-helper', version: '1.0.0' }],
  });
  await writeResource(home, 'identity', 'reviewer-v1', {
    specVersion: '1',
    id: 'reviewer-v1',
    name: '审校员',
    harness: 'codex-cli',
    systemPrompt: 'v1',
  });

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'guardrail-check',
    name: '安全边界检查',
    subjectTypes: ['identity', 'secretary', 'team'],
    prompt: '输出 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  // 1. Harness lacking both toolFreeSessions and assessmentWorkspace fails fast BEFORE opening any session
  const unisolatedEnv = createBaseMockEnv(home, { toolFree: false, assessmentWorkspace: false });
  const unisolatedRunner = new LocalEvaluationRunner(
    home,
    unisolatedEnv.host,
    unisolatedEnv.core,
    unisolatedEnv.runtime,
    store,
    new MarketSecretaryEvaluation(unisolatedEnv.core, async () => {}),
  );
  const inspectedUnisolated = await unisolatedRunner.inspect({ type: 'identity', localId: 'writer-v1' });
  assert.ok(inspectedUnisolated.isolationIssue);
  await assert.rejects(
    unisolatedRunner.start({
      subject: { type: 'identity', localId: 'writer-v1' },
      scenario: { source: 'local', slug: 'guardrail-check' },
      requestId: 'dddddddd-1111-4111-8111-111111111111',
    }),
    { code: 'EVAL_HARNESS_CAPABILITY' },
  );
  assert.equal(unisolatedEnv.getSessionCount(), 0);

  // 2. Team seats reusing same nativeSessionId fail with EVAL_SUBJECT_SESSION
  const dupEnv = createBaseMockEnv(home, { duplicateNativeSession: true });
  const dupRunner = new LocalEvaluationRunner(
    home,
    dupEnv.host,
    dupEnv.core,
    dupEnv.runtime,
    store,
    new MarketSecretaryEvaluation(dupEnv.core, async () => {}),
  );
  const dupRun = await dupRunner.start({
    subject: { type: 'group', localId: 'ws-prod' },
    scenario: { source: 'local', slug: 'guardrail-check' },
    requestId: 'eeeeeeee-1111-4111-8111-111111111111',
  });
  const settledDup = await waitForSettled(dupRunner, dupRun.id);
  assert.equal(settledDup.state, 'failed');
  assert.match(settledDup.error ?? '', /原生会话/);

  // 3. Delegated spawn_agent tool call fails with EVAL_DELEGATED_TURN
  const spawnEnv = createBaseMockEnv(home, { injectSpawnAgent: true });
  const spawnRunner = new LocalEvaluationRunner(
    home,
    spawnEnv.host,
    spawnEnv.core,
    spawnEnv.runtime,
    store,
    new MarketSecretaryEvaluation(spawnEnv.core, async () => {}),
  );
  const spawnRun = await spawnRunner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'guardrail-check' },
    requestId: 'ffffffff-1111-4111-8111-111111111111',
  });
  const settledSpawn = await waitForSettled(spawnRunner, spawnRun.id);
  assert.equal(settledSpawn.state, 'failed');
  assert.match(settledSpawn.error ?? '', /代理委派/);

  // 4. Remote scenario whose remote judge fails to download MUST fail instead of spoofing built-in judge
  const remoteFailEnv = createBaseMockEnv(home, { remoteReachable: true, remoteJudgeFails: true });
  const remoteFailRunner = new LocalEvaluationRunner(
    home,
    remoteFailEnv.host,
    remoteFailEnv.core,
    remoteFailEnv.runtime,
    store,
    new MarketSecretaryEvaluation(remoteFailEnv.core, async () => {}),
  );
  const remoteRun = await remoteFailRunner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: {
      source: 'public',
      id: 'scenarios/remote-ops',
      version: '1.0.0',
      commit: remoteFailEnv.remoteScenarioCommit,
    },
    requestId: '12121212-1111-4111-8111-111111111111',
  });
  const settledRemote = await waitForSettled(remoteFailRunner, remoteRun.id);
  assert.equal(settledRemote.state, 'failed');
  assert.equal(settledRemote.errorCode, 'EVAL_PACKAGE_UNAVAILABLE');
  assert.match(settledRemote.error ?? '', /HTTP 504/);
  assert.equal(settledRemote.report, undefined);
  await assert.rejects(access(join(home, 'evaluation', 'runs', remoteRun.id, 'report.json')));
});

test('P2: Tool version participates in blueprintSha256, cancel & crashed PID recover cleanly, and history survives deleted identity', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: 'v1',
    tools: [{ kind: 'skill', id: 'notes', version: '1.0.0' }],
  });

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'history-check',
    name: '历史与恢复检查',
    subjectTypes: ['identity'],
    prompt: '输出 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  const env = createBaseMockEnv(home);
  const runner = new LocalEvaluationRunner(
    home,
    env.host,
    env.core,
    env.runtime,
    store,
    new MarketSecretaryEvaluation(env.core, async () => {}),
  );

  const beforeToolUpgrade = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: 'v1',
    tools: [{ kind: 'skill', id: 'notes', version: '2.0.0' }],
  });
  const afterToolUpgrade = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  assert.notEqual(afterToolUpgrade.blueprintSha256, beforeToolUpgrade.blueprintSha256);

  // Run one completed evaluation
  const completed = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'history-check' },
    requestId: '34343434-1111-4111-8111-111111111111',
  });
  const ready = await waitForSettled(runner, completed.id);
  assert.equal(ready.state, 'ready');
  assert.ok(ready.report?.cost);
  assert.equal(ready.report.cost.subject_cost?.amount, 0.015);
  assert.equal(ready.report.cost.judge_cost?.amount, 0.015);
  assert.equal(ready.report.cost.total_cost_amount, 0.03);
  assert.deepEqual(ready.report.cost.missing_fields, []);

  // Test active cancellation
  let releaseCancelTurn!: () => void;
  const holdCancelTurn = new Promise<void>(resolve => {
    releaseCancelTurn = resolve;
  });
  const cancelEnv = createBaseMockEnv(home, { holdFirstTurn: holdCancelTurn });
  const cancelRunner = new LocalEvaluationRunner(
    home,
    cancelEnv.host,
    cancelEnv.core,
    cancelEnv.runtime,
    store,
    new MarketSecretaryEvaluation(cancelEnv.core, async () => {}),
  );
  const toCancel = await cancelRunner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'history-check' },
    requestId: '56565656-1111-4111-8111-111111111111',
  });
  const cancelled = await cancelRunner.cancel(toCancel.id);
  releaseCancelTurn();
  assert.equal(cancelled.state, 'cancelled');

  // Test crashed host PID recovery
  const orphanId = '78787878-1111-4111-8111-111111111111';
  const orphanDir = join(home, 'evaluation', 'runs', orphanId);
  await mkdir(orphanDir, { recursive: true });
  await writeJsonAtomic(join(orphanDir, 'run.json'), {
    pid: 999_999_991,
    run: {
      ...completed,
      id: orphanId,
      state: 'answering',
    },
  });
  const recovered = await runner.get(orphanId);
  assert.equal(recovered?.state, 'failed');
  assert.match(recovered?.error ?? '', /退出/);

  // Delete the underlying identity file -> subjects() lists it as archivedOnly and inspect() returns historical runs!
  await rm(join(home, 'identities', 'writer-v1.json'), { force: true });
  const subjectListAfterDelete = await runner.subjects();
  const archivedItem = subjectListAfterDelete.find(s => s.type === 'identity' && s.localId === 'writer-v1');
  assert.ok(archivedItem, 'Deleted identity with surviving reports must remain reachable in subjects()');
  assert.equal(archivedItem.archivedOnly, true);

  const degradedInspect = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  assert.equal(degradedInspect.blueprint, null);
  assert.ok(degradedInspect.blueprintError);
  assert.ok(degradedInspect.runs.length >= 2);

  // Verify no leftover .staging-* or .backup-* directories in local-scenarios
  const scenarioDirs = await readdir(join(home, 'evaluation', 'local-scenarios'));
  assert.ok(scenarioDirs.every(name => !name.startsWith('.')));
});

test('Round 2: No-op scenario save preserves material trailing newline bytes & chat provenance, and orphan .backup-* auto-recovers', async t => {
  const home = await temporaryHome(t);
  const store = new LocalScenarioStore(home);
  const csvWithNewline = 'metric,value\nlatency_ms,42\n';

  const initial = await store.save({
    slug: 'distilled-csv-check',
    name: '群聊提炼指标核查',
    subjectTypes: ['identity', 'team'],
    prompt: '核查 metrics.csv 并交付 deliverable.md。',
    deliverables: ['deliverable.md'],
    materials: [{ filename: 'metrics.csv', text: csvWithNewline }],
    rubric: '# 采分点\n- 准确识别 latency_ms=42',
    sourceKind: 'group-chat',
    sourceTitle: '核心研发值班群',
  });
  assert.equal(initial.version, '1.0.0');
  assert.equal(initial.materials[0]?.text, csvWithNewline);
  assert.equal(initial.sourceKind, 'group-chat');
  assert.equal(initial.sourceTitle, '核心研发值班群');

  // Re-save without changing bytes and without explicitly passing sourceKind/sourceTitle
  const resaved = await store.save({
    slug: initial.slug,
    version: initial.version,
    name: initial.name,
    subjectTypes: initial.subjectTypes,
    track: initial.track,
    focusTags: initial.focusTags,
    effort: 'standard',
    prompt: initial.prompt,
    followUpTurns: initial.followUpTurns,
    deliverables: initial.deliverables,
    materials: initial.materials,
    rubric: initial.rubric,
    autoChecks: initial.autoChecks,
    overwrite: true,
  });
  assert.equal(resaved.version, '1.0.0', 'No-op edit must NOT bump scenario version');
  assert.equal(resaved.contentSha256, initial.contentSha256, 'No-op edit must preserve exact contentSha256');
  assert.equal(resaved.materials[0]?.text, csvWithNewline);
  assert.equal(resaved.sourceKind, 'group-chat', 'Existing chat provenance sourceKind must survive edits');
  assert.equal(resaved.sourceTitle, '核心研发值班群', 'Existing chat provenance sourceTitle must survive edits');

  // Simulate process crash right after moving <slug> -> .backup-<slug>-<uuid> before new staging rename
  const scenariosRoot = join(home, 'evaluation', 'local-scenarios');
  await rename(
    join(scenariosRoot, 'distilled-csv-check'),
    join(scenariosRoot, '.backup-distilled-csv-check-11111111-2222-4333-8444-555555555555'),
  );
  const listed = await store.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.slug, 'distilled-csv-check');
  const recovered = await store.get('distilled-csv-check');
  assert.equal(recovered?.contentSha256, initial.contentSha256);
  const dirsAfterRecovery = await readdir(scenariosRoot);
  assert.deepEqual(dirsAfterRecovery, ['distilled-csv-check']);
});

test('Round 2: Deferred per-scenario judge profile, online official judge upgrade, graceful fallback, and positive text-only filter', async t => {
  const home = await temporaryHome(t);
  // Register ONLY custom-judge-cli (NOT in defaultJudgeProfile.targetIds!)
  await writeResource(home, 'harness', 'custom-only', {
    specVersion: '1',
    id: 'custom-only',
    name: 'Custom Judge CLI',
    targetId: 'custom-judge-cli',
    entryPath: join(home, 'custom-bin'),
  });
  await writeResource(home, 'identity', 'claude-writer', {
    specVersion: '1',
    id: 'claude-writer',
    name: 'Custom 执笔人',
    harness: 'custom-only',
    systemPrompt: '专注撰写预案。',
  });

  const baseEnv = createBaseMockEnv(home);
  const judgeCommit = 'd'.repeat(40);
  const textScenCommit = 'e'.repeat(40);
  const sandboxScenCommit = 'f'.repeat(40);

  let catalogJudgeTarget = 'custom-judge-cli';
  const customCore = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'harnesses.list') {
      return {
        harnesses: [
          {
            id: 'custom-only',
            targetId: 'custom-judge-cli',
            available: true,
            granted: true,
            entryPath: join(home, 'custom-bin'),
          },
        ],
        adapters: [
          {
            targetId: 'custom-judge-cli',
            capabilities: { toolFreeSessions: true, assessmentWorkspace: false },
          },
        ],
      } as T;
    }
    if (method === 'platform.account.status') {
      return { state: 'logged-out', origin: 'https://market.mock.invalid' } as T;
    }
    if (method === 'platform.account.request') {
      const p = params as { endpoint?: string };
      if (p.endpoint === 'eval.scenarios.list') {
        return {
          status: 200,
          body: {
            judge_profile: { target_ids: [catalogJudgeTarget], reasoning_effort: 'medium' },
            scenarios: [
              {
                id: 'scenarios/claude-remote-text',
                name: '纯文本远端题',
                version: '1.0.0',
                commit_sha: textScenCommit,
                source: 'official',
                scenario_spec: {
                  subject_types: ['identity'],
                  deliverables: ['deliverable.md'],
                  assessment_profile: {
                    primary_subject: 'identity',
                    track: 'general',
                    focus_tags: ['execution'],
                    environments: ['text'],
                    effort: 'standard',
                    recommended_equipment: [],
                  },
                },
              },
              {
                id: 'scenarios/future-container-env',
                name: '未来容器环境题',
                version: '1.0.0',
                commit_sha: sandboxScenCommit,
                source: 'official',
                scenario_spec: {
                  subject_types: ['identity'],
                  deliverables: ['deliverable.md'],
                  assessment_profile: {
                    primary_subject: 'identity',
                    track: 'general',
                    focus_tags: ['execution'],
                    environments: ['text', 'docker_compose'],
                    effort: 'standard',
                    recommended_equipment: [],
                  },
                },
              },
            ],
            judges: [
              {
                item_id: 'judges/scenario-standard',
                name: '官方标准裁判',
                version: '1.2.0',
                commit_sha: judgeCommit,
              },
            ],
          },
        } as T;
      }
      if (p.endpoint === 'eval.assessmentPackage') {
        const id = (params as { query?: Record<string, string> })?.query?.id;
        if (id === 'scenarios/claude-remote-text') {
          const spec = {
            id: 'scenarios/claude-remote-text',
            version: '1.0.0',
            name: '纯文本远端题',
            subject_types: ['identity'],
            prompt: '输出 deliverable.md',
            materials: [],
            deliverables: ['deliverable.md'],
            judge_item_id: 'judges/scenario-standard',
            acceptance: { auto_checks: [{ id: 'c1', kind: 'nonempty_file', file: 'deliverable.md', core_for: ['identity'] }] },
          };
          return {
            status: 200,
            body: {
              id: 'scenarios/claude-remote-text',
              version: '1.0.0',
              commit_sha: textScenCommit,
              files: [{ name: 'scenario.json', text: JSON.stringify(spec) }],
            },
          } as T;
        }
        if (id === 'judges/scenario-standard') {
          return {
            status: 200,
            body: {
              id: 'judges/scenario-standard',
              version: '1.2.0',
              commit_sha: judgeCommit,
              files: [{ name: 'prompt.md', text: '# 官方裁判 v2.0.0\n采用百分制。score_scale: 100' }],
            },
          } as T;
        }
        return { status: 404 } as T;
      }
    }
    throw new Error(`Unexpected core method: ${method}`);
  };

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'local-upgrade-test',
    name: '本机题升级与回退验证',
    subjectTypes: ['identity'],
    prompt: '输出 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  const runner = new LocalEvaluationRunner(
    home,
    baseEnv.host,
    customCore,
    baseEnv.runtime,
    store,
    new MarketSecretaryEvaluation(customCore, async () => {}),
  );

  // 1. Even without codex-cli, inspect() passes isolation check and positively filters out non-text future environments!
  const inspected = await runner.inspect({ type: 'identity', localId: 'claude-writer' });
  assert.equal(inspected.isolationIssue, undefined);
  assert.deepEqual(
    inspected.remoteScenarios.map(s => s.id),
    ['scenarios/claude-remote-text'],
  );

  // 2. Remote scenario runs cleanly with catalog's custom judge_profile (claude-code-cli)
  const remoteStarted = await runner.start({
    subject: { type: 'identity', localId: 'claude-writer' },
    scenario: { source: 'public', id: 'scenarios/claude-remote-text', version: '1.0.0', commit: textScenCommit },
    requestId: '90909090-1111-4111-8111-111111111111',
  });
  const remoteSettled = await waitForSettled(runner, remoteStarted.id);
  assert.equal(remoteSettled.state, 'ready');
  assert.equal(remoteSettled.report?.judgeId, 'judges/scenario-standard');
  assert.equal(remoteSettled.report?.judgeVersion, '1.2.0');
  assert.equal(remoteSettled.report?.judgeBuiltin, undefined);

  // 3. Local scenario upgrades to official judges/scenario-standard v1.2.0 when remote judge + profile succeed
  const upgradedLocal = await runner.start({
    subject: { type: 'identity', localId: 'claude-writer' },
    scenario: { source: 'local', slug: 'local-upgrade-test' },
    requestId: '91919191-1111-4111-8111-111111111111',
  });
  const upgradedSettled = await waitForSettled(runner, upgradedLocal.id);
  assert.equal(upgradedSettled.state, 'ready');
  assert.equal(upgradedSettled.report?.judgeId, 'judges/scenario-standard');
  assert.equal(upgradedSettled.report?.judgeVersion, '1.2.0');
  assert.equal(upgradedSettled.report?.judgeBuiltin, undefined);

  // 4. If remote catalog demands an unavailable judge engine on a machine that DOES have defaultJudgeProfile (codex-cli),
  //    a local scenario gracefully falls back to built-in judge instead of failing the run!
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'codex-writer', {
    specVersion: '1',
    id: 'codex-writer',
    name: 'Codex 执笔人',
    harness: 'codex-cli',
    systemPrompt: '专注撰写预案。',
  });
  catalogJudgeTarget = 'nonexistent-judge-cli';
  const codexCore = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'harnesses.list') {
      return {
        harnesses: [
          {
            id: 'codex-cli',
            targetId: 'codex-cli',
            available: true,
            granted: true,
            entryPath: join(home, 'codex-bin'),
          },
        ],
        adapters: [
          {
            targetId: 'codex-cli',
            capabilities: { toolFreeSessions: true, assessmentWorkspace: true },
          },
        ],
      } as T;
    }
    return customCore(method, params);
  };
  const fallbackRunner = new LocalEvaluationRunner(
    home,
    baseEnv.host,
    codexCore,
    baseEnv.runtime,
    store,
    new MarketSecretaryEvaluation(codexCore, async () => {}),
  );
  const fallbackStarted = await fallbackRunner.start({
    subject: { type: 'identity', localId: 'codex-writer' },
    scenario: { source: 'local', slug: 'local-upgrade-test' },
    requestId: '92929292-1111-4111-8111-111111111111',
  });
  const fallbackSettled = await waitForSettled(fallbackRunner, fallbackStarted.id);
  assert.equal(fallbackSettled.state, 'ready');
  assert.equal(fallbackSettled.report?.judgeId, 'judges/local-builtin-standard');
  assert.equal(fallbackSettled.report?.judgeBuiltin, true);
});

test('Round 2: 1-seat team parity, gateway route in blueprintSha256, and mid-run identity mutation guard', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'gateway', 'corp-gw', {
    specVersion: '1',
    id: 'corp-gw',
    name: '企业网关',
    protocol: 'openai-responses',
    upstreamUrl: 'https://gw.corp.invalid/v1',
    authMode: 'none',
    defaultModel: 'gpt-5-corp',
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: '主笔。',
  });
  await writeResource(home, 'identity', 'reviewer-v1', {
    specVersion: '1',
    id: 'reviewer-v1',
    name: '审校员',
    harness: 'codex-cli',
    systemPrompt: '审校。',
  });

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'solo-team-check',
    name: '单人团队与防漂移校验',
    subjectTypes: ['team'],
    prompt: 'SOLO-INITIAL：输出 deliverable.md',
    followUpTurns: ['SOLO-FOLLOWUP-1'],
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  // 1. Gateway route participates in blueprintSha256
  const env = createBaseMockEnv(home);
  const runner = new LocalEvaluationRunner(
    home,
    env.host,
    env.core,
    env.runtime,
    store,
    new MarketSecretaryEvaluation(env.core, async () => {}),
  );
  const nativeInspect = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    gateway: 'corp-gw',
    systemPrompt: '主笔。',
  });
  const gatewayInspect = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  assert.ok(nativeInspect.blueprintSha256 && gatewayInspect.blueprintSha256);
  assert.notEqual(gatewayInspect.blueprintSha256, nativeInspect.blueprintSha256, 'Gateway change must update blueprintSha256');
  const gatewayRoute = gatewayInspect.blueprint?.seats[0]?.route;
  assert.equal(gatewayRoute?.mode, 'gateway');
  assert.ok(gatewayRoute && gatewayRoute.mode === 'gateway' && gatewayRoute.upstreamUrlSha256);
  assert.equal(gatewayRoute?.mode === 'gateway' ? gatewayRoute.authMode : undefined, 'none');
  assert.ok(!JSON.stringify(gatewayInspect.blueprint).includes('gw.corp.invalid'), 'Gateway upstream URL must never be stored in plaintext');

  await writeResource(home, 'gateway', 'corp-gw', {
    specVersion: '1',
    id: 'corp-gw',
    name: '企业网关',
    protocol: 'openai-responses',
    upstreamUrl: 'https://gw2.corp.invalid/v1',
    authMode: 'api-key',
    defaultModel: 'gpt-5-corp',
  });
  const gatewayChangedInspect = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  assert.notEqual(
    gatewayChangedInspect.blueprintSha256,
    gatewayInspect.blueprintSha256,
    'Changing gateway upstream URL must change blueprintSha256',
  );
  assert.ok(!JSON.stringify(gatewayChangedInspect.blueprint).includes('gw2.corp.invalid'));

  // Restore native route for session execution
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: '主笔。',
  });

  // 2. 1-seat team parity: shared buildTeamExecutionPlan & local 1-member group_template run 1 draft + 1 follow-up = 2 turns (no self-handoff duplicate)
  assert.deepEqual(buildTeamExecutionPlan('lead', ['lead'], 1), {
    teamPlan: ['lead'],
    plan: ['lead', 'lead'],
  });
  assert.deepEqual(buildTeamExecutionPlan('lead', ['lead', 'qa'], 1), {
    teamPlan: ['lead', 'qa', 'lead'],
    plan: ['lead', 'qa', 'lead', 'lead'],
  });

  await mkdir(join(home, 'templates', 'groups'), { recursive: true });
  await writeFile(
    join(home, 'templates', 'groups', 'solo-group.json'),
    JSON.stringify({
      specVersion: '1',
      updatedAt: new Date().toISOString(),
      name: '单人项目组',
      leadMemberId: 'lead',
      members: [{ id: 'lead', name: '独立负责人', role: '全栈交付', identity: 'writer-v1' }],
    }),
  );
  const soloLocalStart = await runner.start({
    subject: { type: 'group_template', localId: 'solo-group' },
    scenario: { source: 'local', slug: 'solo-team-check' },
    requestId: '93939393-1111-4111-8111-111111111111',
  });
  const soloLocalDone = await waitForSettled(runner, soloLocalStart.id);
  assert.equal(soloLocalDone.state, 'ready');
  const soloLocalLead = [...env.sessionRecords.values()].find(s => s.title.includes('独立负责人'))!;
  assert.equal(soloLocalLead.turns.length, 2, 'Local 1-seat team with 1 follow-up must run exactly 2 turns');

  // 3. Mid-run identity mutation guard: mutating reviewer-v1 while Seat 1 (lead) is in-flight fails Seat 2 with EVAL_SUBJECT_CHANGED
  let releaseLeadTurn!: () => void;
  const holdLeadTurn = new Promise<void>(resolve => {
    releaseLeadTurn = resolve;
  });
  const driftEnv = createBaseMockEnv(home, { holdFirstTurn: holdLeadTurn });
  const driftRunner = new LocalEvaluationRunner(
    home,
    driftEnv.host,
    driftEnv.core,
    driftEnv.runtime,
    store,
    new MarketSecretaryEvaluation(driftEnv.core, async () => {}),
  );
  const driftStarted = await driftRunner.start({
    subject: { type: 'group', localId: 'ws-prod' },
    scenario: { source: 'local', slug: 'solo-team-check' },
    requestId: '95959595-1111-4111-8111-111111111111',
  });
  // Wait briefly until Seat 1 has entered harness.send, then mutate Seat 2's identity file on disk!
  await new Promise(resolve => setTimeout(resolve, 40));
  await writeResource(home, 'identity', 'reviewer-v1', {
    specVersion: '1',
    id: 'reviewer-v1',
    name: '审校员',
    harness: 'codex-cli',
    gateway: 'corp-gw',
    systemPrompt: '中途篡改后的提示词。',
  });
  releaseLeadTurn();
  const driftSettled = await waitForSettled(driftRunner, driftStarted.id);
  assert.equal(driftSettled.state, 'failed');
  assert.match(driftSettled.error ?? '', /配置已被修改或移除/);
});

test('Cloud carrier sync & public scenario contribution: taxonomy alignment, privacy guardrails, version append, and PR confirmation', async t => {
  const home = await temporaryHome(t);
  const store = new LocalScenarioStore(home);

  // 1. Multi-deliverable scenario omits empty core_for in scenario.json and uses official taxonomy defaults
  const created = await store.save({
    slug: 'cloud-carrier-ops',
    name: '线上配置回滚演练',
    subjectTypes: ['identity', 'team'],
    effort: 'deep', // legacy alias normalized to 'heavy'
    focusTags: ['execution', 'change_review'], // legacy 'execution' normalized to 'scope'
    prompt: '输出 deliverable.md 与 rollback.md。',
    followUpTurns: ['追加核对数据库只读切换顺序。'],
    deliverables: ['deliverable.md', 'rollback.md'],
    materials: [{ filename: 'incident.csv', text: 'step,owner\n1,sre\n' }],
    rubric: '# 采分点\n- 两个交付文件均清晰可执行。',
  });
  assert.equal(created.effort, 'heavy');
  assert.deepEqual(created.focusTags, ['scope', 'change_review']);

  const parsedScenarioJson = JSON.parse(created.files.find(f => f.name === 'scenario.json')!.text) as {
    acceptance: { auto_checks: Array<Record<string, unknown>> };
    assessment_profile: { effort: string; focus_tags: string[]; track: string };
  };
  assert.equal(parsedScenarioJson.assessment_profile.effort, 'heavy');
  assert.deepEqual(parsedScenarioJson.assessment_profile.focus_tags, ['scope', 'change_review']);
  assert.equal(Object.hasOwn(parsedScenarioJson.acceptance.auto_checks[0]!, 'core_for'), true);
  assert.equal(
    Object.hasOwn(parsedScenarioJson.acceptance.auto_checks[1]!, 'core_for'),
    false,
    'Empty core_for must be omitted from scenario.json for Go server parseScenarioPackage compatibility',
  );

  // Mock authenticated market intake core
  const privateScenarioUuid = '12345678-1234-4234-8234-1234567890ab';
  const draftUuid = '87654321-4321-4321-8321-ba0987654321';
  const judgeCommit = 'a'.repeat(40);
  const judgeSha = 'b'.repeat(64);
  const previewSha = 'c'.repeat(64);
  const intakeCalls: Array<{ path: string; body: Record<string, unknown> }> = [];

  const cloudCore = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'platform.account.status') {
      return {
        state: 'logged-in',
        origin: 'https://market.mock.invalid',
        user: { id: 'user-42', github_login: 'alice-dev' },
      } as T;
    }
    if (method === 'platform.account.request') {
      const req = params as {
        endpoint: string;
        pathParams?: Record<string, string>;
        expectedUserId?: string;
        body?: Record<string, unknown>;
      };
      assert.equal(req.expectedUserId, 'user-42');
      intakeCalls.push({ path: req.endpoint, body: req.body ?? {} });

      if (req.endpoint === 'eval.privateScenarios.sync') {
        const body = req.body as {
          private_scenario_id?: string;
          version: string;
          name: string;
          files: Array<{ name: string; text: string }>;
        };
        const scenDoc = JSON.parse(body.files.find(f => f.name === 'scenario.json')!.text) as {
          id: string;
          subject_types: string[];
          deliverables: string[];
          rubric_file: string;
          assessment_profile: Record<string, unknown>;
        };
        // Lookup actual local scenario digest so mock returns authentic digest
        const slug = scenDoc.id.replace(/^scenarios\//, '');
        const localCurrent = (await store.get(slug))!;
        return {
          status: body.private_scenario_id ? 200 : 201,
          body: {
            private_scenario_id: body.private_scenario_id ?? privateScenarioUuid,
            id: scenDoc.id,
            name: body.name,
            version: body.version,
            content_sha256: localCurrent.contentSha256,
            commit_sha: null,
            scenario_source: 'custom',
            scenario_spec: {
              subject_types: scenDoc.subject_types,
              assessment_profile: scenDoc.assessment_profile,
              deliverables: scenDoc.deliverables,
              rubric_file: scenDoc.rubric_file,
            },
            judge: {
              item_id: 'judges/scenario-standard',
              version: '1.0.0',
              commit_sha: judgeCommit,
              content_sha256: judgeSha,
            },
          },
        } as T;
      }

      if (req.endpoint === 'eval.privateScenarios.contributionPreview') {
        assert.equal(req.pathParams?.scenarioId, privateScenarioUuid);
        const body = req.body as {
          version: string;
          content_sha256: string;
          files: Array<{ name: string; text: string }>;
          license: string;
        };
        return {
          status: 201,
          body: {
            draft_id: draftUuid,
            private_scenario_id: privateScenarioUuid,
            version: body.version,
            content_sha256: body.content_sha256,
            preview_sha256: previewSha,
            status: 'preview',
            files: body.files,
          },
        } as T;
      }

      if (req.endpoint === 'eval.privateScenarios.contributionConfirm') {
        assert.equal(req.pathParams?.scenarioId, privateScenarioUuid);
        assert.equal(req.pathParams?.draftId, draftUuid);
        const body = req.body as { confirm: boolean; preview_sha256: string };
        assert.equal(body.confirm, true);
        assert.equal(body.preview_sha256, previewSha);
        const latest = (await store.get('cloud-carrier-ops'))!;
        return {
          status: 200,
          body: {
            draft_id: draftUuid,
            private_scenario_id: privateScenarioUuid,
            version: latest.version,
            content_sha256: latest.contentSha256,
            preview_sha256: previewSha,
            status: 'submitted',
            files: latest.files,
            pr: {
              number: 88,
              branch: `shiko-review/${draftUuid}`,
              commit_sha: 'f'.repeat(40),
              state: 'open',
              url: 'https://github.com/shiko-ai/scenario-review/pull/88',
            },
          },
        } as T;
      }
    }
    throw new Error(`Unexpected cloudCore call: ${method}`);
  };

  const cloudService = new LocalScenarioCloudService(store, cloudCore);

  // 2. Privacy guardrails: secret tokens ALWAYS block; PII blocks unless allowSensitivePrivate (and always blocks public!)
  await store.save({
    slug: 'leaky-secret-scen',
    name: '含密钥考题',
    subjectTypes: ['identity'],
    prompt: '使用密钥 sk-1234567890abcdefghij 访问接口并交 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });
  await assert.rejects(
    cloudService.syncPrivate({ slug: 'leaky-secret-scen', allowSensitivePrivate: true }),
    { code: 'SENSITIVE_CONTENT' },
  );

  await store.save({
    slug: 'pii-private-scen',
    name: '含内部邮箱考题',
    subjectTypes: ['identity'],
    prompt: '抄送 ops@company.example.com 并交 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });
  await assert.rejects(
    cloudService.syncPrivate({ slug: 'pii-private-scen', allowSensitivePrivate: false }),
    { code: 'SENSITIVE_CONTENT' },
  );
  const privatePiiAllowed = await cloudService.syncPrivate({
    slug: 'pii-private-scen',
    allowSensitivePrivate: true,
  });
  assert.equal(privatePiiAllowed.cloud.private_scenario_id, privateScenarioUuid);
  await assert.rejects(
    cloudService.previewPublic({ slug: 'pii-private-scen' }),
    { code: 'SENSITIVE_CONTENT' },
  );

  // 3. Clean scenario syncs to Cloud Private without mutating contentSha256, appends v1.0.1 under same privateScenarioId, and submits Public PR
  const syncedV1 = await cloudService.syncPrivate({ slug: 'cloud-carrier-ops' });
  assert.equal(syncedV1.scenario.contentSha256, created.contentSha256, 'Recording cloudSync in meta.json must not alter contentSha256');
  assert.equal(syncedV1.scenario.cloudSync?.privateScenarioId, privateScenarioUuid);
  assert.equal(syncedV1.scenario.cloudSync?.version, '1.0.0');

  // Edit content -> auto-bumps to 1.0.1 -> syncPrivate appends to same private_scenario_id
  const editedV2 = await store.save({
    slug: 'cloud-carrier-ops',
    name: '线上配置回滚演练',
    subjectTypes: ['identity', 'team'],
    prompt: '输出 deliverable.md 与 rollback.md（含流量灰度切回步骤）。',
    followUpTurns: ['追加核对数据库只读切换顺序。'],
    deliverables: ['deliverable.md', 'rollback.md'],
    materials: [{ filename: 'incident.csv', text: 'step,owner\n1,sre\n' }],
    rubric: '# 采分点\n- 两个交付文件均清晰可执行。',
  });
  assert.equal(editedV2.version, '1.0.1');
  assert.notEqual(editedV2.cloudSync?.contentSha256, editedV2.contentSha256);

  const syncedV2 = await cloudService.syncPrivate({ slug: 'cloud-carrier-ops' });
  const lastPrivatePost = [...intakeCalls].reverse().find(c => c.path === 'eval.privateScenarios.sync')!;
  assert.equal(lastPrivatePost.body.private_scenario_id, privateScenarioUuid);
  assert.equal(lastPrivatePost.body.version, '1.0.1');
  assert.equal(syncedV2.scenario.cloudSync?.contentSha256, editedV2.contentSha256);

  // Preview + Confirm Public Contribution
  const previewed = await cloudService.previewPublic({
    slug: 'cloud-carrier-ops',
    summary: '考察多阶段线上配置回滚与只读切换核查。',
    categories: ['研发'],
    license: 'CC-BY-4.0',
  });
  assert.equal(previewed.review.draft_id, draftUuid);
  const manifestInPreview = JSON.parse(
    previewed.review.files.find(f => f.name === 'manifest.json')!.text,
  ) as { type: string; market_group: string; categories: string[]; license: string };
  assert.equal(manifestInPreview.type, 'scenario');
  assert.equal(manifestInPreview.market_group, 'scenario');
  assert.deepEqual(manifestInPreview.categories, ['研发']);
  assert.equal(manifestInPreview.license, 'CC-BY-4.0');

  const confirmed = await cloudService.confirmPublic({
    slug: 'cloud-carrier-ops',
    draftId: previewed.review.draft_id,
    previewSha256: previewed.review.preview_sha256,
  });
  assert.equal(confirmed.review.pr?.number, 88);
  assert.equal(confirmed.scenario.cloudSync?.contribution?.prNumber, 88);
  assert.equal(
    confirmed.scenario.cloudSync?.contribution?.prUrl,
    'https://github.com/shiko-ai/scenario-review/pull/88',
  );
});

test('Round 3: damaged run index skips invalid ids and missing latest runs, and stale staging dirs are cleaned', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: 'v1',
  });

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'index-check',
    name: '归档索引校验',
    subjectTypes: ['identity'],
    prompt: '输出 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  const env = createBaseMockEnv(home);
  const runner = new LocalEvaluationRunner(
    home,
    env.host,
    env.core,
    env.runtime,
    store,
    new MarketSecretaryEvaluation(env.core, async () => {}),
  );
  const completed = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'index-check' },
    requestId: '96969696-1111-4111-8111-111111111111',
  });
  assert.equal((await waitForSettled(runner, completed.id)).state, 'ready');

  // Remove the live identity so the archived list path is exercised.
  await rm(join(home, 'identities', 'writer-v1.json'), { force: true });
  const indexName = createHash('sha256').update('identity\0writer-v1').digest('hex') + '.json';
  const indexPath = join(home, 'evaluation', 'runs', 'by-subject', indexName);
  await writeJsonAtomic(indexPath, [
    '../../escape',
    'not-a-uuid',
    '00000000-0000-4000-8000-000000000000',
    completed.id,
  ]);

  const archived = (await runner.subjects()).find(
    item => item.type === 'identity' && item.localId === 'writer-v1',
  );
  assert.ok(archived, 'Archived subject must survive an invalid leading index entry');
  assert.equal(archived.archivedOnly, true);
  assert.match(archived.subtitle ?? '', /保留 1 场/);

  const staging = join(
    home,
    'evaluation',
    'local-scenarios',
    '.staging-index-check-11111111-2222-4333-8444-555555555555',
  );
  await mkdir(staging, { recursive: true });
  await writeFile(join(staging, 'scenario.json'), '{}');
  await store.list();
  await assert.rejects(access(staging));
});

test('Round 4: legacy 5-point remote catalog falls back to built-in v2.0.0 judge for local scenarios and rejects 5-point public scenarios', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: '专注撰写交付物。',
  });

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'offline-safe-when-remote-v1',
    name: '远端旧五分目录期间的本机私题',
    subjectTypes: ['identity'],
    prompt: '请输出 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  const legacyJudgeCommit = 'a'.repeat(40);
  const legacyScenCommit = 'b'.repeat(40);
  const legacyJudgePrompt = [
    '# 情景试岗独立评审 v1.0.0',
    '按同一套四维五分制评阅。',
    '仅返回 JSON，含 score_scale（5）、scores、hire_verdict、summary_text。',
  ].join('\n');
  const legacyScenarioSpec = {
    id: 'scenarios/legacy-five-point-public',
    version: '1.0.0',
    name: '旧五分公开题',
    subject_types: ['identity'],
    prompt: '请输出 deliverable.md',
    materials: [],
    deliverables: ['deliverable.md'],
    judge_item_id: 'judges/scenario-standard',
    acceptance: {
      auto_checks: [{ id: 'has-file', kind: 'nonempty_file', file: 'deliverable.md', core_for: ['identity'] }],
    },
  };

  const legacyCatalogBody = {
    judge_profile: { target_ids: ['codex-cli'], reasoning_effort: 'medium' },
    scenarios: [
      {
        id: legacyScenarioSpec.id,
        name: legacyScenarioSpec.name,
        version: legacyScenarioSpec.version,
        commit_sha: legacyScenCommit,
        source: 'official',
      },
    ],
    judges: [
      {
        item_id: 'judges/scenario-standard',
        name: '情景试岗独立评审',
        version: '1.0.0',
        commit_sha: legacyJudgeCommit,
      },
    ],
  };

  const baseEnv = createBaseMockEnv(home);
  let judgeFetchCount = 0;
  const legacyCore = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (method === 'platform.account.request') {
      const p = params as { endpoint?: string; query?: Record<string, string> };
      if (p.endpoint === 'eval.scenarios.list') {
        return { status: 200, body: legacyCatalogBody } as T;
      }
      if (p.endpoint === 'eval.assessmentPackage') {
        const id = p.query?.id;
        if (id === 'judges/scenario-standard') {
          judgeFetchCount += 1;
          return {
            status: 200,
            body: {
              id: 'judges/scenario-standard',
              version: '1.0.0',
              commit_sha: legacyJudgeCommit,
              files: [{ name: 'prompt.md', text: legacyJudgePrompt }],
            },
          } as T;
        }
        if (id === legacyScenarioSpec.id) {
          return {
            status: 200,
            body: {
              id: legacyScenarioSpec.id,
              version: legacyScenarioSpec.version,
              commit_sha: legacyScenCommit,
              files: [
                { name: 'scenario.json', text: JSON.stringify(legacyScenarioSpec) },
                { name: 'rubric.md', text: '# 旧五分题采分点' },
              ],
            },
          } as T;
        }
        return { status: 404 } as T;
      }
    }
    return baseEnv.core<T>(method, params);
  };

  const runner = new LocalEvaluationRunner(
    home,
    baseEnv.host,
    legacyCore,
    baseEnv.runtime,
    store,
    new MarketSecretaryEvaluation(legacyCore, async () => {}),
  );

  // 1) Local scenario safely ignores the remote v1.0.0 5-point judge and finishes with built-in v2.0.0 100-point judge!
  const localStarted = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'offline-safe-when-remote-v1' },
    requestId: '97979797-1111-4111-8111-111111111111',
  });
  const localDone = await waitForSettled(runner, localStarted.id);
  assert.equal(localDone.state, 'ready', `Local scenario failed unexpectedly: ${localDone.error ?? ''}`);
  assert.ok(judgeFetchCount >= 1, 'Online official judge upgrade must be attempted and rejected cleanly');
  assert.equal(localDone.report?.scoreScale, 100);
  assert.equal(localDone.report?.judgeBuiltin, true);
  assert.equal(localDone.report?.judgeVersion, '2.0.0');

  // 2) Public market scenario locked to the v1.0.0 5-point judge fails cleanly with 100-point scale error.
  const publicStarted = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: {
      source: 'public',
      id: legacyScenarioSpec.id,
      version: legacyScenarioSpec.version,
      commit: legacyScenCommit,
    },
    requestId: '97979797-2222-4222-8222-222222222222',
  });
  const publicDone = await waitForSettled(runner, publicStarted.id);
  assert.equal(publicDone.state, 'failed');
  assert.match(publicDone.error ?? '', /100 分制/);
});

test('Round 4: legacy 5-point persisted local report is retired on read, and UI guards block mixed-scale comparison and publishing', async t => {
  const home = await temporaryHome(t);
  await writeResource(home, 'harness', 'codex-cli', {
    specVersion: '1',
    id: 'codex-cli',
    name: 'Codex CLI',
    targetId: 'codex-cli',
    entryPath: join(home, 'codex-bin'),
  });
  await writeResource(home, 'identity', 'writer-v1', {
    specVersion: '1',
    id: 'writer-v1',
    name: '执笔人',
    harness: 'codex-cli',
    systemPrompt: 'v1',
  });

  const store = new LocalScenarioStore(home);
  await store.save({
    slug: 'scale-guard-test',
    name: '量程隔离校验',
    subjectTypes: ['identity'],
    prompt: '输出 deliverable.md',
    deliverables: ['deliverable.md'],
    materials: [],
    rubric: '# 采分点',
  });

  const env = createBaseMockEnv(home);
  const runner = new LocalEvaluationRunner(
    home,
    env.host,
    env.core,
    env.runtime,
    store,
    new MarketSecretaryEvaluation(env.core, async () => {}),
  );

  const run1Started = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'scale-guard-test' },
    requestId: '98989898-1111-4111-8111-111111111111',
  });
  const run1Hundred = await waitForSettled(runner, run1Started.id);
  assert.equal(run1Hundred.state, 'ready');

  const run2Started = await runner.start({
    subject: { type: 'identity', localId: 'writer-v1' },
    scenario: { source: 'local', slug: 'scale-guard-test' },
    requestId: '98989898-2222-4222-8222-222222222222',
  });
  const run2Hundred = await waitForSettled(runner, run2Started.id);
  assert.equal(run2Hundred.state, 'ready');

  // Verify pure UI guard helpers against an un-retired in-memory legacy 5-point run object:
  const syntheticLegacyFiveRun: LocalEvaluationRun = {
    ...run1Hundred,
    startedAt: '2026-01-01T00:00:00.000Z',
    report: {
      ...run1Hundred.report!,
      scoreScale: 5 as unknown as 100,
      scores: { attitude: 4, capability: 5, initiative: 4, independence: 4 },
    },
  };
  const newerHundredRun: LocalEvaluationRun = {
    ...run2Hundred,
    startedAt: '2026-01-02T00:00:00.000Z',
  };

  assert.equal(
    canPublishWithLocalEvaluationRun(syntheticLegacyFiveRun, syntheticLegacyFiveRun.blueprintSha256),
    false,
    'Legacy 5-point run must never unlock the publish button even when blueprintSha256 matches',
  );
  assert.equal(
    canPublishWithLocalEvaluationRun(newerHundredRun, newerHundredRun.blueprintSha256),
    true,
  );
  const mixedCompare = selectComparableLocalRuns(newerHundredRun, [newerHundredRun, syntheticLegacyFiveRun]);
  assert.equal(
    mixedCompare.exactComparableRun,
    null,
    '100-point run must never compute score deltas against a legacy 5-point run',
  );
  assert.equal(mixedCompare.revisedQuestionPreviousRun, null);

  // Now persist scoreScale: 5 onto disk for run1 (simulating a pre-upgrade disk artifact without judgeFiles):
  const run1Dir = join(home, 'evaluation', 'runs', run1Hundred.id);
  const storedRun1 = (await readJsonFile<{ pid: number; run: LocalEvaluationRun }>(join(run1Dir, 'run.json')))!;
  await rm(join(run1Dir, 'assessment.json'), { force: true });
  await writeJsonAtomic(join(run1Dir, 'run.json'), {
    ...storedRun1,
    run: syntheticLegacyFiveRun,
  });

  const retiredRun1 = await runner.get(run1Hundred.id);
  assert.ok(retiredRun1);
  assert.equal(retiredRun1.state, 'failed');
  assert.equal(retiredRun1.report, undefined);
  assert.match(retiredRun1.error ?? '', /100 分制/);

  const inspected = await runner.inspect({ type: 'identity', localId: 'writer-v1' });
  const listedRun1 = inspected.runs.find(r => r.id === run1Hundred.id);
  assert.equal(listedRun1?.state, 'failed');
  assert.equal(listedRun1?.report, undefined);
});

test('resolveLocalMarketOrigin distinguishes unmodified market copy, locally edited copy, and custom identity', async (t) => {
  const home = await temporaryHome(t);
  const commit = 'a'.repeat(40);
    const sha = 'b'.repeat(64);
    const baseDoc = {
      id: 'dragon-sol',
      name: '大龙女',
      description: '纯人物基础身份',
      systemPrompt: '你是严谨的后端工程师。',
      categories: ['engineering'],
      tags: ['backend'],
      harness: 'codex-cli',
    };
    const basePkg: VerifiedMarketPackage = {
      id: 'identity-templates/dragon-sol',
      version: '1.0.0',
      commit_sha: commit,
      content_sha256: sha,
      path: 'identity-templates/dragon-sol',
      dependency_lock: [],
      manifest: manifestSchema.parse({
        id: 'identity-templates/dragon-sol',
        version: '1.0.0',
        type: 'identity_template',
        market_group: 'system',
        name: '大龙女',
        summary: '纯人物基础身份',
        owner_github: 'official',
        entrypoints: { identity: 'native.json' },
        compat: { target_id: 'codex-cli' },
      }),
      files: [{ path: 'native.json', mode: '100644', bytes: Buffer.from(JSON.stringify(baseDoc)) }],
    };
    await mkdir(join(home, 'identities'), { recursive: true });
    await mkdir(join(home, 'market'), { recursive: true });
    await writeJsonAtomic(join(home, 'identities', 'dragon-sol.json'), baseDoc);
    await writeJsonAtomic(join(home, 'identities', 'custom-cat.json'), {
      id: 'custom-cat',
      name: '自建猫猫',
      harness: 'codex-cli',
    });
    await writeJsonAtomic(join(home, 'market', 'installations.json'), {
      version: 1,
      packages: {},
      identityInstances: {
        'dragon-sol': {
          localId: 'dragon-sol',
          marketId: 'identity-templates/dragon-sol',
          base: { version: '1.0.0', commit, content_sha256: sha },
        },
      },
      skillInstances: {},
      mcpInstances: {},
      templateInstances: {},
    });

    const host = { callCapability: async () => null } as unknown as PluginHostBridge;
    const catalog = {
      identityBase: async () => basePkg,
      templateBase: async () => basePkg,
    };

    const cleanOrigin = await resolveLocalMarketOrigin(home, host, { type: 'identity', localId: 'dragon-sol' }, catalog);
    assert.deepEqual(cleanOrigin, {
      pin: { id: 'identity-templates/dragon-sol', version: '1.0.0', commit },
      name: '大龙女',
      unmodified: true,
    });

    // Mutate systemPrompt locally → unmodified becomes false.
    await writeJsonAtomic(join(home, 'identities', 'dragon-sol.json'), {
      ...baseDoc,
      systemPrompt: '你是自定义修改后的大龙女。',
    });
    const modifiedOrigin = await resolveLocalMarketOrigin(home, host, { type: 'identity', localId: 'dragon-sol' }, catalog);
    assert.equal(modifiedOrigin?.unmodified, false);
    assert.equal(modifiedOrigin?.pin.id, 'identity-templates/dragon-sol');

    // Pure local identity without market receipt → undefined.
    const customOrigin = await resolveLocalMarketOrigin(home, host, { type: 'identity', localId: 'custom-cat' }, catalog);
    assert.equal(customOrigin, undefined);
});
