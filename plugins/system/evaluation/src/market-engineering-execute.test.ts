import { strict as assert } from 'node:assert';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runEngineeringParticipants } from './market-engineering-execute.js';
import { engineeringTools } from './market-engineering-execute-tools.js';
import type { MarketPackageResolver as MarketCatalog } from '@shiko-ai/system-shared';
import type { AssessmentRpc } from './market-secretary-execute.js';

test('independent native sessions route a worker report through its reviewer and reject unverified identities', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'engineering-roster-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const common = { version: '1', commit_sha: 'a', content_sha256: 'd', dependency_lock: [] };
  const pkg = (id: string, type: string, entry: string, body: unknown) => ({
    ...common,
    id,
    manifest: { type, name: id, entrypoints: { [entry]: 'doc' } },
    files: [{ path: 'doc', bytes: Buffer.from(JSON.stringify(body)) }],
  });
  const identity = { harness: 'codex-cli', model: 'model' };
  const actor = pkg('identity-templates/actor', 'identity_template', 'identity', identity);
  const seatIds = ['leader', 'worker', 'reviewer', 'source', 'reserve'];
  const members = seatIds.map((id) => ({ id, name: id, role: id, identity: 'actor' }));
  const team = {
    ...pkg('group-templates/team', 'group_template', 'group', { name: 'team', leadMemberId: 'leader', members }),
    dependency_lock: [actor],
  };
  const resolve = async () => ({ packages: [actor, team] });
  const catalog = { resolve } as unknown as Pick<MarketCatalog, 'resolve'>;
  const core = (async () => ({
    harnesses: [{ id: 'engine', targetId: 'codex-cli', available: true, granted: true }],
  })) as AssessmentRpc;
  const options = {
    home,
    catalog,
    core,
    subject: { id: team.id, version: '1', commit: 'a' },
    scenario: { id: 'scenarios/release-acceptance', version: '1', commit: 'b' },
    workspace: home,
    task: '作业',
    signal: new AbortController().signal,
    directory: home,
    tools: async () => ({}),
    onEvent: async () => {},
  };
  await writeFile(join(home, 'TASK.md'), 'test material');
  const requests: { id: string; text: string }[] = [];
  const execution = [
    { to: 'worker', task: '制作', assigner: 'reviewer' },
    { to: 'source', task: '核查材料' },
  ];
  const reviewJob = { to: 'reviewer', task: '复核', after: ['worker', 'source'] };
  const plan = { waves: [execution, [reviewJob]] };
  function respond(id: string, text: string) {
    if (text.includes('你是封存团队的调度负责人')) return { action: 'list' };
    if (text.includes('test material')) return plan;
    if (text.includes('宿主只读回执'))
      return {
        actions: [
          { action: 'read', path: 'TASK.md' },
          { action: 'write', path: 'report.json', text: '禁止写入' },
        ],
      };
    if (text.includes('实际发单人')) return { orders: [{ to: 'worker', task: '核验后的工作单' }] };
    return { summary: id + '-summary' };
  }
  let fault = '';
  const runtime = (async (method: string, p: Record<string, unknown>) => {
    const id = String(p.sessionId);
    if (method === 'sessions.open')
      return { id: fault === 'host' ? 'one' : String((p.extra as { title: string }).title).split(' · ')[1] };
    if (method === 'harness.closeSession') return {};
    assert.equal(method, 'harness.send');
    const text = String(p.text);
    requests.push({ id, text });
    return {
      accepted: true,
      complete: true,
      nativeSessionId: fault === 'shared' ? 'same' : fault === 'missing-native' ? undefined : 'native-' + id,
      observedModel: fault === 'unobserved' ? undefined : fault === 'different' ? 'different' : 'model',
      messages: [{ role: 'assistant', parts: [] }],
      text: JSON.stringify(respond(id, text)),
    };
  }) as AssessmentRpc;
  const result = await runEngineeringParticipants({ ...options, runtime });
  const actions = result.actions.map((a) => (a.success ? a.action : 'denied:' + a.action));
  assert.deepEqual(actions, ['list', 'read', 'denied:write']);
  const participation = result.members.map((m) => m.participation);
  assert.deepEqual(participation, ['lead', 'assigned', 'assigned', 'assigned', 'standby']);
  assert.ok(requests.some((r) => r.id === 'worker' && r.text.includes('核验后的工作单')));
  assert.deepEqual(
    result.members.map((m) => m.id),
    seatIds,
  );
  const review = requests.find((r) => r.id === 'reviewer' && r.text.includes('worker-summary'));
  assert.ok(review?.text.includes('source-summary'));
  assert.ok(!requests.some((r) => r.id === 'leader' && r.text.includes('worker-summary')));
  assert.ok(
    result.handoffs.some((h) => h.from === 'reviewer' && h.to === 'leader' && h.summary === 'reviewer-summary'),
  );
  for (fault of ['host', 'shared', 'missing-native', 'unobserved', 'different']) {
    await assert.rejects(runEngineeringParticipants({ ...options, runtime }), /会话|模型/);
  }
});

test('file actions detect stale edits and reject paths or links outside the scenario', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'engineering-work-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const act = engineeringTools(dir, 'release-acceptance', async () => ({}), new AbortController().signal);
  const req = { action: 'write', path: 'report.json', text: 'a' };
  await act('one', req);
  await act('two', { ...req, action: 'read' });
  await act('one', { ...req, text: 'b' });
  await assert.rejects(act('two', { ...req, text: 'stale' }), /当前内容/);
  await assert.rejects(act('one', { action: 'read', path: '../private' }), /超出/);
  await writeFile(join(dir, 'other'), 'hidden');
  await symlink(join(dir, 'other'), join(dir, 'TASK.md'));
  await assert.rejects(act('one', { action: 'read', path: 'TASK.md' }), /普通文件/);
});
