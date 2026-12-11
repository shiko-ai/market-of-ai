import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { manifestSchema, type PublicationAccount, type VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { MarketSecretaryEvaluation } from './market-secretary-evaluation.js';
import { executeSecretaryAssessment } from './market-secretary-execute.js';
import { checkAnswer, prepareAssessment } from './market-secretary-assessment.js';
import { SecretaryEvaluationRunner, type SecretaryEvaluationRun } from './market-secretary-run.js';

const pin = { id: 'secretary-templates/records-reader', version: '2.0.0', commit: 'a'.repeat(40) };
const scenario = { id: 'scenarios/receipt-check', version: '2.0.1', commit: 'b'.repeat(40) };
const judge = { id: 'judges/source-check', version: '1.2.0', commit: 'c'.repeat(40) };
const origin = 'https://local-evaluation.invalid';
const evidence = 'receipt-id-９８';
const answer = '已核对：' + evidence + '\r\n';
const followUp = '航班已调整。请提交新的收据记录。', draft = '旧航班待调整';
const judgment = { score_scale: 100, scores: { attitude: 85, capability: 92, initiative: 78, independence: 80 },
  hire_verdict: 'hire', summary_text: '引用的收据编号与原件相符。', unobserved_dimensions: {} };
const definition = { id: scenario.id, version: scenario.version, name: '收据核验', subject_types: ['secretary'],
  prompt: '核实一张收据，引用其编号。', materials: ['source.txt'], deliverables: ['record.txt'], judge_item_id: judge.id,
  acceptance: { auto_checks: [{ id: 'source', kind: 'contains_literal', file: 'record.txt', literal: evidence, core_for: ['secretary'] },
    { id: 'old', kind: 'not_contains_literal', file: 'record.txt', literal: '旧航班', core_for: ['secretary'] }] } };
const rubric = [{ name: 'criteria.md', text: '评分须有收据证据。返回字段包括 score_scale（100）、scores 和 summary_text。' }];
const question = (turns?: unknown) => [{ name: 'spec.json', text: JSON.stringify({ ...definition, follow_up_turns: turns }) }, { name: 'source.txt', text: evidence }];
function pkg(id: string, type: 'identity_template' | 'secretary_template', entry: 'identity' | 'secretary', doc: unknown, commit: string): VerifiedMarketPackage {
  return { id, version: pin.version, commit_sha: commit, content_sha256: 'd'.repeat(64), path: id, dependency_lock: [],
    manifest: manifestSchema.parse({ id, version: pin.version, type, market_group: 'system', name: id, summary: '', owner_github: 'official',
      entrypoints: { [entry]: 'native.json' }, compat: { target_id: 'local-cli' } }), files: [{ path: 'native.json', mode: '100644', bytes: Buffer.from(JSON.stringify(doc)) }] };
}

async function fixture(t: TestContext, twoTurns = false, judgeCaps?: { toolFreeSessions?: boolean; assessmentWorkspace?: boolean }) {
  const home = await temporaryHome(t);
  const identity = pkg('identity-templates/checker', 'identity_template', 'identity', { id: 'checker', harness: 'local-cli',
    systemPrompt: '按文档作答', model: 'requested-model' }, 'e'.repeat(40));
  const secretary = pkg(pin.id, 'secretary_template', 'secretary', { identity: 'checker', soul: '核对原件', memory: '记录日期' }, pin.commit);
  secretary.dependency_lock.push({ id: identity.id, version: identity.version, commit_sha: identity.commit_sha, content_sha256: identity.content_sha256 });
  const f = { account: { origin, state: 'logged-in', user: { id: 'owner' } } as PublicationAccount,
    n: 0, sends: [] as string[], opens: [] as Record<string, unknown>[], closes: [] as string[],
    gate: Promise.resolve(), judgeText: JSON.stringify(judgment, null, 2) };
  let resumed: (() => void) | undefined;
  const pause = () => { f.gate = new Promise<void>(resolve => { resumed = resolve; }); };
  const core = async <T>(method: string, p: Record<string, unknown>): Promise<T> => {
    if (method === 'platform.account.status') return f.account as T;
    if (method === 'harnesses.list') return { harnesses: [{ id: 'picked-engine', targetId: 'local-cli', available: true, entryPath: '/fixture/cli' },
      { id: 'judge-engine', targetId: 'codex-cli', available: true, granted: true, entryPath: '/fixture/codex' }],
      ...(judgeCaps ? { adapters: [{ targetId: 'codex-cli', capabilities: judgeCaps }] } : {}) } as T;
    if (method === 'platform.account.request') {
      if (p.endpoint === 'eval.scenarios.list') {
        const options = { scenarios: [{ id: scenario.id, version: scenario.version, commit_sha: scenario.commit, name: '收据核验' }],
          judges: [{ item_id: judge.id, version: judge.version, commit_sha: judge.commit, name: '原件核验' }] };
        return { status: 200, body: options } as T;
      }
      assert.equal(p.endpoint, 'eval.assessmentPackage');
      const q = p.query as Record<string, string>;
      const target = q.id === scenario.id ? scenario : judge;
      assert.equal(q.commit_sha, target.commit);
      assert.equal(q.version, target.version);
      return {
        status: 200,
        body: { id: target.id, version: target.version, commit_sha: target.commit, files: target === scenario ? question(twoTurns ? [followUp] : undefined) : rubric },
      } as T;
    }
    throw Error('unexpected core method ' + method);
  };
  const runtime = async <T>(method: string, p: Record<string, unknown>): Promise<T> => {
    if (method === 'sessions.open') { f.opens.push(p); return { id: 's' + (++f.n) } as T; }
    if (method === 'harness.closeSession') { f.closes.push(String(p.sessionId)); resumed?.(); return true as T; }
    if (method === 'harness.send') {
      f.sends.push(String(p.text));
      const grading = (f.opens.at(-1)!.extra as { title: string }).title.includes('裁判');
      if (!grading && (!twoTurns || p.text === followUp)) await f.gate;
      const firstDraft = twoTurns && !grading && f.sends.length === 1;
      return { nativeSessionId: 'thread-' + p.sessionId, accepted: true, complete: true, messageId: p.sessionId,
        text: grading ? f.judgeText : firstDraft ? draft : answer, observedModel: grading ? 'served-judge' : 'served-subject' } as T;
    }
    if (method === 'harness.history') return { messages: [] } as T;
    if (method === 'harness.probe') return { version: '3.2.1' } as T;
    throw Error('unexpected runtime method ' + method);
  };
  const submission = new MarketSecretaryEvaluation(core, async value => assert.deepEqual(value, pin));
  const execute = executeSecretaryAssessment(home, { resolve: async value => {
    assert.deepEqual(value, pin); return { catalog_revision: 8, packages: [identity, secretary] };
  } }, core, runtime, submission);
  const runner = () => new SecretaryEvaluationRunner(home, submission, execute);
  return { f, runner, pause, home };
}

async function until<T>(fn: () => Promise<T | undefined | false>) {
  for (let i = 0; i < 1000; ++i) {
    const row = await fn();
    if (row) return row;
    await delay(5);
  }
  throw Error('timed out waiting for local assessment');
}

async function terminal(runner: SecretaryEvaluationRunner, requestId: string) {
  return until<SecretaryEvaluationRun>(async () => {
    const row = await runner.run({ pin, requestId });
    return row && !['answering', 'judging'].includes(row.state) ? row : undefined;
  });
}

test('a selected third-party secretary and new scenario generate independent, recoverable local evidence without a submission', async t => {
  const { f, runner } = await fixture(t, true);
  const jobs = runner(), requestId = randomUUID();
  const begun = await Promise.all([1, 2].map(() => jobs.start({ pin, scenario, judge, requestId })));
  assert.deepEqual(begun[0], begun[1]);
  const complete = await terminal(jobs, requestId);
  assert.equal(complete.state, 'ready', complete.error); assert.equal(f.n, 2);
  const report = complete.report!;
  assert.equal(report.summary, judgment.summary_text); assert.deepEqual(report.scores, judgment.scores);
  assert.equal(report.verdict, 'hire'); assert.deepEqual(report.checks, { total: 2, passed: 2 });
  assert.deepEqual(report.artifacts, [{ filename: 'record.txt', text: answer, truncated: false }]);
  const [a, j] = f.opens;
  assert.equal(a.harness, 'picked-engine'); assert.equal(j.harness, 'judge-engine'); assert.notEqual(a.cwd, j.cwd);
  assert.equal(a.omitTools, true); assert.equal(j.omitTools, true);
  assert.equal((a.extra as {systemPrompt: string}).systemPrompt, '按文档作答\n\n# 秘书人格（SOUL.md）\n\n核对原件\n\n# 个人长期记忆（MEMORY.md）\n\n记录日期');
  assert.match((j.extra as {systemPrompt: string}).systemPrompt, /评分须有收据证据/); assert.doesNotMatch(f.sends[2], /按文档作答|secretary-templates/);
  assert.ok(!f.sends[0].includes(followUp)); assert.equal(f.sends[1], followUp);
  const transcript = JSON.parse(await readFile(join(report.directory, 'transcript.json'), 'utf8'));
  assert.equal(transcript.session_id, 's1');
  assert.deepEqual(JSON.parse(f.sends[2]).transcript, [
    { turn_index: 1, user_text: f.sends[0], assistant_text: draft },
    { turn_index: 2, user_text: followUp, assistant_text: answer },
  ]);
  assert.deepEqual(transcript.messages.map((m: {text: string}) => m.text), [f.sends[0], draft, followUp, answer]);
  assert.deepEqual(f.closes, ['s1', 's2']);
  assert.equal(await readFile(join(report.directory, 'record.txt'), 'utf8'), answer);
  assert.equal(await readFile(join(report.directory, 'judge-response.txt'), 'utf8'), f.judgeText);
  const saved = JSON.parse(await readFile(join(report.directory, 'report.json'), 'utf8'));
  assert.equal(saved.visibility, 'private'); assert.equal(saved.scenario.commit_sha, scenario.commit);
  assert.deepEqual(saved.env_snapshot, { ai_tool: 'local-cli', ai_tool_version: '3.2.1', actual_models: ['served-subject'],
    judge_model: 'served-judge', turn_count: 2 });
  const restored = runner();
  assert.deepEqual(await restored.run({ pin }), complete);
  const runFile = join(report.directory, 'run.json');
  const legacy = JSON.parse(await readFile(runFile, 'utf8'));
  delete legacy.run.report.judge;
  await writeFile(runFile, JSON.stringify(legacy));
  assert.deepEqual((await restored.run({ pin }))?.report?.judge, judge);
  const first = await restored.prepareRun({ pin, id: requestId });
  assert.equal(first.id, requestId); assert.equal((await restored.prepareRun({ pin, id: requestId })).id, requestId);
  f.account = { ...f.account, user: { id: 'other' } };
  assert.equal(await restored.run({ pin, requestId }), null); assert.equal(await restored.run({ pin }), null);
  await assert.rejects(restored.prepareRun({ pin, id: requestId }), { code: 'EVAL_RUN_MISSING' });
});

test('cancel closes the active native session, persists cancellation and does not run a judge', async t => {
  const { f, runner, pause, home } = await fixture(t, true);
  pause();
  const jobs = runner(), requestId = randomUUID();
  await jobs.start({ pin, scenario, judge, requestId });
  await until(async () => f.sends.length === 2);
  await assert.rejects(jobs.start({ pin, scenario, judge, requestId: randomUUID() }), { code: 'EVAL_RUN_ACTIVE' });
  assert.equal((await jobs.cancel({ pin, id: requestId })).state, 'cancelled');
  await until(async () => f.closes.length === 1);
  assert.equal((await runner().run({ pin, requestId }))?.state, 'cancelled');
  assert.equal(f.n, 1);
  const saved = JSON.parse(await readFile(join(home, 'evaluation', 'secretary-runs', requestId, 'transcript.json'), 'utf8'));
  assert.deepEqual(saved.messages.slice(1).map(({role, text}: {role: string; text: string}) => ({ role, text })),
    [{ role: 'assistant', text: draft }, { role: 'user', text: followUp }]);
  await assert.rejects(jobs.prepareRun({ pin, id: requestId }), { code: 'EVAL_RESULT_NOT_READY' });
});

test('validates one optional follow-up and requires a real nonblank file for negative literal checks', () => {
  for (const turns of [[], [' '], ['one', 'two'], 'one']) assert.throws(() => prepareAssessment(scenario, question(turns), judge, rubric));
  const task = prepareAssessment(scenario, question(), judge, rubric);
  for (const value of [undefined, '', ' \n', draft, answer]) {
    const files: Record<string, string> = value === undefined ? {} : { 'record.txt': value };
    assert.equal(checkAnswer(task, files).details[1].status, value === answer ? 'passed' : 'failed');
  }
});

test('binds new and recovered reports to the sealed scale and preserves mismatched raw judgments', async t => {
  const { f, runner, home } = await fixture(t);
  const jobs = runner(), id = randomUUID();
  f.judgeText = JSON.stringify({ ...judgment, score_scale: 5 }, null, 2);
  await jobs.start({ pin, scenario, judge, requestId: id });
  const failed = await terminal(jobs, id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error!, /未满足本题评分格式|要求 100 分制/);
  const dir = join(home, 'evaluation', 'secretary-runs', id);
  assert.equal(await readFile(join(dir, 'judge-response.txt'), 'utf8'), f.judgeText);
  await assert.rejects(readFile(join(dir, 'report.json')), { code: 'ENOENT' });
  await assert.rejects(runner().prepareRun({ pin, id }), { code: 'EVAL_RESULT_NOT_READY' });

  // Simulate a stale ready record written with retired 5-point scale.
  const stateFile = join(dir, 'run.json'), existing = JSON.parse(await readFile(stateFile, 'utf8'));
  existing.run = { ...failed, state: 'ready', report: { scoreScale: 5 } };
  await writeFile(stateFile, JSON.stringify(existing));
  const restored = await runner().run({ pin, requestId: id });
  assert.equal(restored?.state, 'failed'); assert.equal(restored?.report, undefined);
  assert.equal(await readFile(join(dir, 'judge-response.txt'), 'utf8'), f.judgeText);
  await assert.rejects(runner().prepareRun({ pin, id }), { code: 'EVAL_RESULT_NOT_READY' });
});

test('uses assessmentWorkspace instead of omitTools when the judge harness lacks toolFreeSessions', async t => {
  const { f, runner } = await fixture(t, false, { assessmentWorkspace: true });
  const jobs = runner(), requestId = randomUUID();
  await jobs.start({ pin, scenario, judge, requestId });
  const complete = await terminal(jobs, requestId);
  assert.equal(complete.state, 'ready', complete.error);
  const [, j] = f.opens;
  assert.equal(j.harness, 'judge-engine');
  assert.equal(j.omitTools, false);
  assert.equal(j.assessmentWorkspace, true);
});
