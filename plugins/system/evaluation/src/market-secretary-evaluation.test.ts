import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MarketSecretaryEvaluation, type SecretaryEvaluationVisibility } from './market-secretary-evaluation.js';

const origin = 'http://127.0.0.1:57149';
const pin = { id: 'secretary-templates/research-curator', version: '1.0.0', commit: 'a'.repeat(40) };
const scenario = { item_id: 'scenarios/secretary-handoff', version: '1.0.0', commit_sha: 'b'.repeat(40) };
const judge = { item_id: 'judges/secretary-handoff', name: '联调裁判', version: '1.0.0', commit_sha: scenario.commit_sha };
const files = [
  { kind: 'transcript', filename: 'transcript.json', content_type: 'application/json', bytes: '[{"role":"user"}]' },
  { kind: 'work_artifact', filename: 'handoff.md', content_type: 'text/markdown', bytes: '# Transport test\n' },
];

async function fixture(t: TestContext) {
  const path = await temporaryHome(t);
  const parent = await stat(join(path, '..'), { bigint: true }), root = await stat(path, { bigint: true });
  const directory = { path, dev: String(root.dev), ino: String(root.ino), parentDev: String(parent.dev), parentIno: String(parent.ino) };
  const environment = { ai_tool: 'codex-cli', ai_tool_version: '0.171.0', actual_models: ['model-A'], judge_model: 'judge-B' };
  const report = { env_snapshot: environment, subject: { item_id: pin.id, version: pin.version, commit_sha: pin.commit, type: 'secretary', has_skill: false },
    scenario, judge, result: { score_scale: 100, scores: { attitude: 75, capability: 75, initiative: 75, independence: 75 },
      hire_verdict: 'unclear', summary_text: 'Transport test only.' },
    artifacts_to_upload: files.map(({ bytes, ...file }) => ({ ...file, size_bytes: Buffer.byteLength(bytes) })) };
  await writeFile(join(path, 'report.json'), JSON.stringify(report));
  for (const file of files) await writeFile(join(path, file.filename), file.bytes);
  const observed = { writes: [] as Array<{ path: string; body: Record<string, unknown> }>, puts: 0, reads: [] as string[],
    account: 'alice', judgeText: '采用百分制。', rejectCreate: false };
  const runId = randomUUID();
  const ids = ['scenarios/engineering', 'scenarios/offline', scenario.item_id];
  let currentVisibility: SecretaryEvaluationVisibility = 'private', ready = false;
  const remote = files.map(({ bytes, ...file }) => ({ ...file, id: randomUUID(), size_bytes: Buffer.byteLength(bytes),
    digest: createHash('sha256').update(bytes).digest('hex') }));
  const core = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === 'platform.account.status') return { origin, state: 'logged-in', user: { id: observed.account } } as T;
    assert.equal(method, 'platform.account.request');
    const endpoint = params.endpoint as string;
    const pathParams = params.pathParams as Record<string, string> | undefined;
    if (endpoint === 'eval.scenarios.list') {
      return { status: 200, body: { scenarios: ids.map(id => ({ ...scenario, id, name: id })), judges: [judge] } } as T;
    }
    if (endpoint === 'eval.assessmentPackage') {
      const query = params.query as Record<string, string>;
      const id = query.id;
      observed.reads.push(id);
      if (id === 'scenarios/offline') return { status: 503 } as T;
      const src = id === judge.item_id ? judge : scenario;
      assert.equal(query.commit_sha, src.commit_sha);
      return {
        status: 200,
        body: {
          id, version: src.version, commit_sha: src.commit_sha,
          ...(src !== judge ? { readme_markdown: '# 交接题\n\n### 场景背景\n人话说明。' } : {}),
          files: src !== judge
            ? [{ name: 'scenario.json', text: JSON.stringify({ id, version: src.version, subject_types: id === scenario.item_id ? ['secretary'] : ['team','identity'], judge_item_id: judge.item_id }) }]
            : [{ name: 'prompt.md', text: observed.judgeText }],
        },
      } as T;
    }
    assert.equal(params.expectedUserId, observed.account);
    if (endpoint === 'eval.runs.create' || endpoint === 'eval.runs.complete') {
      observed.writes.push({ path: endpoint, body: params.body as Record<string, unknown> });
    }
    if (endpoint === 'eval.runs.create') {
      currentVisibility = (params.body as { visibility: SecretaryEvaluationVisibility }).visibility;
      return { status: observed.rejectCreate ? 403 : 201, body: { evaluation_id: runId, status: 'uploading',
        uploads: remote.map(row => ({ artifact_id: row.id, kind: row.kind, filename: row.filename,
          upload_url: origin + '/api/storage/upload/' + row.id })) } } as T;
    }
    if (endpoint === 'eval.runs.complete') {
      assert.equal(pathParams?.runId, runId);
      assert.equal(observed.puts, 2);
      assert.deepEqual(params.body, { artifacts: remote.map(row => ({ artifact_id: row.id, size_bytes: row.size_bytes, sha256: row.digest })) });
      ready = true;
      return { status: 200, body: { status: 'ready' } } as T;
    }
    assert.equal(endpoint, 'eval.runs.get');
    assert.equal(pathParams?.runId, runId);
    return { status: 200, body: { id: runId, status: ready ? 'ready' : 'uploading', visibility: currentVisibility,
      evidence_eligible: ready, subject_item_id: pin.id, subject_version: pin.version, subject_commit_sha: pin.commit,
      scenario_item_id: scenario.item_id, scenario_version: scenario.version, scenario_commit_sha: scenario.commit_sha,
      judge_item_id: judge.item_id, judge_commit_sha: judge.commit_sha, artifacts: remote.map(row => ({
        ...row, uploaded: ready, sha256: ready ? row.digest : '',
      })) } } as T;
  };
  const send: typeof fetch = async (url, options) => {
    const target = new URL(String(url));
    assert.equal(target.origin, origin);
    assert.equal(options?.method, 'PUT');
    assert.equal(new Headers(options?.headers).has('Authorization'), false);
    observed.puts++;
    return new Response(null, { status: 200 });
  };
  const evaluation = new MarketSecretaryEvaluation(core, async value => assert.deepEqual(value, pin), send);
  return { directory, evaluation, observed, environment };
}

test('uses explicit private or explicitly authorized public and verifies both uploaded originals', async t => {
  for (const mode of ['private', 'public'] as const) await t.test(mode, async c => {
    const f = await fixture(c);
    const options = await f.evaluation.inspect();
    assert.deepEqual(options.scenarios.map(row => row.id), [scenario.item_id]);
    assert.equal(options.unavailableScenarioCount, 1);
    const judged = await f.evaluation.scenarioJudge({ id: scenario.item_id, version: scenario.version, commit: scenario.commit_sha });
    assert.equal(judged.item_id, judge.item_id);
    assert.equal(judged.scenario_readme_markdown, '# 交接题\n\n### 场景背景\n人话说明。');
    const readmeOnly = await f.evaluation.scenarioReadme({ id: scenario.item_id, version: scenario.version, commit: scenario.commit_sha });
    assert.equal(readmeOnly.readme_markdown, '# 交接题\n\n### 场景背景\n人话说明。');
    assert.equal(f.observed.reads.filter(id => id === scenario.item_id).length, 1);
    const readPkg = await f.evaluation.readScenario({ id: scenario.item_id, version: scenario.version, commit: scenario.commit_sha }, { state: 'logged-in', origin });
    assert.deepEqual(readPkg.files.map(file => file.name), ['scenario.json']);
    const selected = await f.evaluation.prepare({ pin, directory: f.directory });
    if (mode === 'public') {
      await assert.rejects(f.evaluation.submit({ id: selected.id, visibility: mode, publicConsent: false }),
        { code: 'EVAL_PUBLIC_CONSENT_REQUIRED' });
      assert.deepEqual(f.observed.writes, []);
    }
    const receipt = await f.evaluation.submit({ id: selected.id, visibility: mode, publicConsent: mode === 'public' });
    assert.equal(receipt.visibility, mode);
    assert.equal(f.observed.writes[0].body.visibility, mode);
    assert.deepEqual(f.observed.writes[0].body.env_snapshot, f.environment);
    assert.equal(f.observed.puts, 2);
  });
});

test('scenario filtering and locked judge selection follow the chosen subject', async t => {
  const { evaluation } = await fixture(t);
  const secretaryQuestion = { id: scenario.item_id, version: scenario.version, commit: scenario.commit_sha };
  const sharedQuestion = { ...secretaryQuestion, id: 'scenarios/engineering' };
  for (const id of ['identity-templates/engineer', 'group-templates/engineering-team']) {
    const subject = { ...pin, id };
    assert.deepEqual((await evaluation.inspect(subject)).scenarios.map(row => row.id), [sharedQuestion.id]);
    assert.equal((await evaluation.scenarioJudge(sharedQuestion, subject)).item_id, judge.item_id);
    await assert.rejects(evaluation.scenarioJudge(secretaryQuestion, subject), { code: 'EVAL_SCENARIO_UNSUPPORTED' });
  }
  await assert.rejects(evaluation.scenarioJudge(sharedQuestion, pin), { code: 'EVAL_SCENARIO_UNSUPPORTED' });
});

test('changed account and changed local evidence stop before creating a draft', async t => {
  const f = await fixture(t);
  const selected = await f.evaluation.prepare({ pin, directory: f.directory });
  f.observed.account = 'bob';
  await assert.rejects(f.evaluation.submit({ id: selected.id, visibility: 'private', publicConsent: false }),
    { code: 'EVAL_ACCOUNT_CHANGED' });
  f.observed.account = 'alice';
  await writeFile(join(f.directory.path, 'handoff.md'), '# Changed\n');
  await assert.rejects(f.evaluation.submit({ id: selected.id, visibility: 'private', publicConsent: false }),
    { code: 'EVAL_EVIDENCE_CHANGED' });
  assert.deepEqual(f.observed.writes, []);
  assert.equal(f.observed.puts, 0);
});

test('existing-folder import checks the pinned rubric before preparation and before any submission', async t => {
  const f = await fixture(t);
  const source = join(f.directory.path, 'report.json');
  const normal = await readFile(source, 'utf8');
  const first = await f.evaluation.prepare({ pin, directory: f.directory });
  const wrong = JSON.parse(normal); wrong.result.score_scale = 5;
  const original = JSON.stringify(wrong, null, 2);
  await writeFile(source, original);
  await assert.rejects(f.evaluation.prepare({ pin, directory: f.directory }), { code: 'EVAL_EVIDENCE_INVALID' });
  await assert.rejects(f.evaluation.submit({ id: first.id, visibility: 'private', publicConsent: false }), { code: 'EVAL_DRAFT_STALE' });
  assert.equal(await readFile(source, 'utf8'), original);
  await writeFile(source, normal);
  const recovered = await f.evaluation.prepare({ pin, directory: f.directory });
  f.observed.judgeText = '采用五分制。';
  await assert.rejects(f.evaluation.submit({ id: recovered.id, visibility: 'private', publicConsent: false }), /评分量程/);
  assert.deepEqual(f.observed.writes, []); assert.equal(f.observed.puts, 0);
  f.observed.judgeText = '采用百分制。';
  assert.equal((await f.evaluation.submit({ id: recovered.id, visibility: 'private', publicConsent: false })).visibility, 'private');
});

test('desktop confirmation returns a serializable instruction to discard a stale preview and preserves retryable submissions', async t => {
  const f = await fixture(t);
  const source = join(f.directory.path, 'report.json');
  const original = await readFile(source, 'utf8');
  const wrongScale = JSON.parse(original);
  wrongScale.result.score_scale = 5;
  for (const [replacement, reason] of [
    [JSON.stringify(wrongScale), /完整评测目录/],
    [original.replace('Transport test only.', 'A revised assessment.'), /report.json 已变化/],
  ] as const) {
    const preview = await f.evaluation.prepare({ pin, directory: f.directory });
    const input = { id: preview.id, visibility: 'public', publicConsent: true } as const;
    await writeFile(source, replacement);
    const result = structuredClone(await f.evaluation.confirmPreview(input));
    assert.equal(result.status, 'reselect');
    assert.match(result.message, reason);
    assert.deepEqual(f.observed.writes, []);
    assert.equal(f.observed.puts, 0);
    assert.equal(await readFile(source, 'utf8'), replacement);
    await writeFile(source, original);
    assert.equal((await f.evaluation.confirmPreview(input)).status, 'reselect');
  }
  const fresh = await f.evaluation.prepare({ pin, directory: f.directory });
  const privateInput = { id: fresh.id, visibility: 'private', publicConsent: false } as const;
  f.observed.rejectCreate = true;
  await assert.rejects(f.evaluation.confirmPreview(privateInput), { code: 'EVAL_CREATE_REJECTED' });
  assert.equal(f.observed.puts, 0);
  f.observed.rejectCreate = false;
  const accepted = await f.evaluation.confirmPreview(privateInput);
  assert.equal(accepted.status, 'submitted');
  assert.equal(accepted.receipt.visibility, 'private');
});
