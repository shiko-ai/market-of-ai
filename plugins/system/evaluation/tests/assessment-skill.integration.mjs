import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { freezeTools, readResource } from '@vortex-of-ai/ai-scroll-spec';
import { MarketInstaller } from '../../market/dist/market-install.js';
import { equipmentChoice, installedEvaluationEquipment, resolveEvaluationEquipment } from '../dist/market-assessment-subject.js';
import { openSkillSession, provideSkill } from '../dist/market-assessment-skill.js';
import { skillReadEvidence } from '../dist/market-assessment-skill-reads.js';
import { equipmentReceipt } from '../dist/market-assessment-telemetry.js';
import { executeSecretaryAssessment } from '../dist/market-secretary-execute.js';
import { fixtureCatalog, fixtureRelease, pin } from '../dist/testing/catalog.js';
import { temporaryHome } from '../dist/testing/home.js';

const entry = '---\r\nname: notes\r\ndescription: 核对原件\r\n---\r\n\r\n逐字核对 📝\r\n';
const attachment = 'col,value\r\n甲,2\r\n';
const pkg = fixtureRelease('a'.repeat(40), { id: 'skills/notes', name: 'Notes', type: 'skill',
  market_group: 'gear', entrypoints: { skill: 'payload/SKILL.md' } },
{ 'payload/SKILL.md': entry, 'payload/assets/input.csv': attachment });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function install(t) {
  const home = await temporaryHome(t);
  const catalog = fixtureCatalog(8, [pkg]);
  const { ownerRpc } = await import('../../market/dist/testing/owners.js');
  const host = {
    async callCapability(capability, method, params) {
      if (capability !== 'tooling' || (method !== 'market.skills.export' && method !== 'market.skills.apply')) {
        throw new Error('Unexpected capability in Skill installation fixture: ' + method);
      }
      return ownerRpc(home, method, params);
    },
  };
  const installer = new MarketInstaller(home, catalog, host);
  assert.deepEqual(await installedEvaluationEquipment(home), []);
  const target = pin(pkg), preview = await installer.preview(target);
  assert.equal(preview.ready, true);
  assert.equal((await installer.install({ ...target, previewId: preview.previewId })).ok, true);
  const [choice] = await installedEvaluationEquipment(home);
  const resolve = (equipment = choice) => resolveEvaluationEquipment(home, catalog, equipmentChoice.parse(equipment), [pkg.id], home);
  return { home, choice, resolve };
}

test('the normal installer and selection bind every visible file to its adopted copy and exact release', async t => {
  const { home, choice, resolve } = await install(t);
  assert.deepEqual(choice, { itemId: pkg.id, localId: 'notes', version: pkg.version, commit: pkg.commit_sha, contentSha256: pkg.content_sha256 });
  assert.ok(!equipmentChoice.safeParse({ itemId: pkg.id, localId: 'notes' }).success);
  const gear = await resolve();
  assert.deepEqual(gear.skill.files.map(f => [f.path, f.sha256]), [['SKILL.md', sha(entry)], ['assets/input.csv', sha(attachment)]]);
  for (const changed of [{ version: '2.0.0' }, { commit: 'b'.repeat(40) }, { contentSha256: 'e'.repeat(64) }, { localId: 'another' }])
    await assert.rejects(resolve({ ...choice, ...changed }), /封存|副本/);
  await writeFile(join(home, 'skills', 'notes', 'assets', 'input.csv'), 'changed');
  await assert.rejects(resolve(), { code: 'EVAL_SKILL_CHANGED' });
  assert.deepEqual(await installedEvaluationEquipment(home), [choice]);
});

test('the actual host freeze supplies the entry per turn, and only a matched native read counts', async t => {
  const { home, resolve } = await install(t);
  const gear = await resolve();
  const materials = [];
  const core = async method => { assert.equal(method, 'materials.list'); return { materials }; };
  const start = async () => {
    const tool = await readResource(home, 'skill', 'notes');
    const snap = await freezeTools(home, [{ tool, sources: [] }]);
    materials.push({ materialsId: snap.id, attached: true, skillCount: 1 });
    return { close: () => rm(snap.root, { recursive: true, force: true }) };
  };
  const { session, mount } = await openSkillSession(core, gear.skill, start);
  t.after(() => session.close());
  for (const originalPrompt of ['第一轮 📝', '次轮复核']) {
    const { text, files: [f] } = provideSkill(originalPrompt, gear.skill, mount);
    assert.deepEqual(Buffer.from(text).subarray(f.input_byte_offset, f.input_byte_offset + f.size_bytes), Buffer.from(entry));
    assert.equal(f.sha256, sha(entry));
    assert.ok(!text.includes(attachment));
  }
  const reply = { nativeSessionId: 'session', nativeTurnId: 'turn', toolObservable: true, toolCalls: [] };
  const observed = (r, history = []) => skillReadEvidence(r, mount, gear.skill.files, async () => history);
  assert.deepEqual(await observed(reply), { tool_call_count: 0, native_reads: [] });
  assert.deepEqual(await observed({ ...reply, toolObservable: false }), {});
  const path = join(mount, 'assets/input.csv');
  const call = { callId: 'c1', name: 'exec_command', status: 'completed', sourceLine: 17, outputLine: 18 };
  const part = { type: 'tool', callId: 'c1', name: 'exec_command', status: 'completed',
    input: JSON.stringify({ cmd: 'cat -- ' + path }), output: (await readFile(path)).toString() };
  const withTool = { ...reply, toolCalls: [call] };
  const hist = (p) => [{ id: 'tool', role: 'assistant', parts: [p] }];
  const proof = await observed(withTool, hist(part));
  assert.deepEqual(proof, { tool_call_count: 1, native_reads: [{ path: 'assets/input.csv', call_id: 'c1', source_line: 17, output_line: 18 }] });
  const wrapped = { ...part, name: 'exec', input: 'text(await tools.exec_command({cmd:' + JSON.stringify('cat -- ' + path) + '}))',
    output: JSON.stringify([{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
      { type: 'input_text', text: JSON.stringify({ exit_code: 0, output: part.output }) }]) };
  const codex = { ...reply, toolCalls: [{ ...call, name: 'exec' }] };
  assert.deepEqual(await observed(codex, hist(wrapped)), proof);
  assert.deepEqual(await observed(codex, hist({ ...wrapped, input: wrapped.input + '; another()' })), { tool_call_count: 1 });
  for (const changed of [{ output: 'different' }, { callId: 'old' }, { input: JSON.stringify({ cmd: 'echo ' + path }) }])
    assert.deepEqual(await observed(withTool, hist({ ...part, ...changed })), { tool_call_count: 1 });
  assert.deepEqual(await observed({ ...reply, toolCalls: [{ ...call, status: 'error' }] }, hist(part)), { tool_call_count: 1, native_reads: [] });
  const fields = { ...gear.receipt, installed: true, evidence_ref: 'transcript.json#equipment',
    skill_delivery: { local_id: 'notes', target_id: 'notes', available_files: gear.skill.files, turns: [] } };
  assert.ok(equipmentReceipt.safeParse(fields).success);
  assert.ok(equipmentReceipt.safeParse({ ...fields, invoked: false, invocation_count: 0 }).success);
  assert.ok(!equipmentReceipt.safeParse({ ...fields, invoked: true, invocation_count: 0 }).success);
});

test('the assessment runner records only the assigned turns and correlates private native call pointers', async t => {
  const { home, choice } = await install(t);
  const identity = fixtureRelease('b'.repeat(40), { id: 'identity-templates/reader', name: 'Reader', type: 'identity_template',
    market_group: 'system', entrypoints: { identity: 'identity.json' }, compat: { target_id: 'codex-cli' } },
  { 'identity.json': JSON.stringify({ id: 'reader', harness: 'codex-cli' }) });
  const scenario = { id: 'scenarios/read-notes', version: '1.0.0', commit: 'c'.repeat(40) };
  const judge = { id: 'judges/review', version: '1.0.0', commit: 'd'.repeat(40) };
  const spec = { id: scenario.id, version: scenario.version, prompt: 'Read the notes.', subject_types: ['identity'],
    assessment_profile: { primary_subject: 'identity', track: 'work', focus_tags: [], environments: ['text'], effort: 'short',
      recommended_equipment: [pkg.id] }, rubric_file: 'rubric.md', materials: [], deliverables: ['result.md'],
    acceptance: { auto_checks: [] }, judge_item_id: judge.id };
  const origin = 'http://127.0.0.1:1';
  const evaluation = { catalogOptions: async () => ({ account: { origin }, judgeProfile: { targetIds: ['codex-cli'] } }),
    selectedJudge: async () => ({ judge: { item_id: judge.id, version: judge.version, commit_sha: judge.commit },
      files: [{ name: 'scenario.json', text: JSON.stringify(spec) }], rubric: { name: 'rubric.md', text: 'Use evidence.' } }) };
  const judgePackageBody = { id: judge.id, version: judge.version, commit_sha: judge.commit,
    files: [{ name: 'judge.md', text: 'score_scale: 100' }] };
  const files = ['assets/input.csv', 'SKILL.md'];
  for (const mode of ['empty', 'supplied', 'read', 'two-reads', 'partial', 'missing-outputs', 'unknown']) {
    const materials = [], input = [], calls = [], parts = [];
    const core = async (method, params) => {
      if (method === 'platform.account.request') {
        assert.equal(params.endpoint, 'eval.assessmentPackage');
        return { status: 200, body: judgePackageBody };
      }
      if (method === 'materials.list') return { materials };
      if (method === 'sessions.history') return { messages: [{ role: 'assistant', parts }] };
      assert.equal(method, 'harnesses.list');
      return { harnesses: [{ id: 'codex', targetId: 'codex-cli', available: true, granted: true }],
        adapters: [{ targetId: 'codex-cli', capabilities: { skills: true, assessmentWorkspace: true, toolFreeSessions: true } }] };
    };
    const runtime = async (method, params) => {
      if (method === 'harness.probe') return { version: 'test' };
      if (method === 'sessions.open') {
        const grading = params.extra.title.includes('裁判');
        if (grading || mode === 'empty') {
          assert.equal(params.omitTools, true);
          assert.equal(params.extra.tools, undefined);
        } else {
          assert.deepEqual(params.extra.tools, [{ kind: 'skill', id: choice.localId }]);
          const tool = await readResource(home, 'skill', choice.localId);
          const frozen = await freezeTools(home, [{ tool, sources: [] }]);
          materials.push({ materialsId: frozen.id, attached: true, skillCount: 1, root: frozen.root });
        }
        return { id: grading ? 'judge' : 'subject' };
      }
      if (method === 'harness.closeSession') {
        if (params.sessionId === 'subject' && materials.length) await rm(materials[0].root, { recursive: true });
        return {};
      }
      assert.equal(method, 'harness.send');
      const grading = params.sessionId === 'judge';
      if (grading) {
        const [turn] = JSON.parse(params.text).transcript;
        assert.ok(!turn.user_text.includes(entry) && !turn.user_text.includes(home));
        assert.equal(turn.provided_files?.[0].sha256, mode === 'empty' ? undefined : sha(entry));
      }
      if (!grading) {
        input.push(params.text);
        const planned = mode === 'read' ? files.slice(0, 1) : ['two-reads', 'partial', 'missing-outputs'].includes(mode) ? files : [];
        for (const [i, path] of planned.entries()) {
          const file = join(materials[0].root, 'skills', 'notes', path);
          const call = { name: 'Read', callId: 'read-' + (42 + i), status: 'completed', sourceLine: 18 + 6 * i, outputLine: 21 + 6 * i };
          const includeOutput = mode !== 'missing-outputs' && (mode !== 'partial' || i === 0);
          calls.push(call);
          parts.push({ type: 'tool', ...call, input: JSON.stringify({ file_path: file }),
            ...(includeOutput && { output: await readFile(file, 'utf8') }) });
        }
      }
      const grade = { score_scale: 100, scores: { attitude: 85, capability: 85, initiative: 85, independence: 85 },
        hire_verdict: 'hire', summary_text: '已核对原件', unobserved_dimensions: {} };
      return { accepted: true, complete: true, nativeSessionId: 'native-' + params.sessionId, nativeTurnId: 'turn-' + params.sessionId,
        observedModel: 'fixture', text: grading ? JSON.stringify(grade) : '完成。', ...(grading || mode !== 'unknown'
          ? { toolObservable: true, toolCalls: grading ? [] : calls } : {}) };
    };
    const directory = await mkdtemp(join(home, 'result-'));
    const execute = executeSecretaryAssessment(home, fixtureCatalog(8, [identity], [pkg]), core, runtime, evaluation);
    const local = await execute({ run: { id: randomUUID(), pin: pin(identity), scenario, judge, ...(mode !== 'empty' && { equipment: choice }) },
      origin, owner: null, directory, signal: new AbortController().signal, judging: async () => {} });
    const report = JSON.parse(await readFile(join(directory, 'report.json')));
    const transcript = JSON.parse(await readFile(join(directory, 'transcript.json')));
    assert.equal(report.visibility, 'private');
    assert.equal(input[0], transcript.turns[0].user_text);
    if (mode === 'empty') {
      assert.deepEqual(report.equipment_receipts, []);
      assert.deepEqual(transcript.equipment, []);
      assert.ok(!input[0].includes(entry));
      continue;
    }
    const [receipt] = report.equipment_receipts, [gear] = transcript.equipment;
    assert.deepEqual(JSON.parse(JSON.stringify(local.equipment)), [receipt]);
    assert.deepEqual(equipmentReceipt.parse(receipt), receipt);
    assert.deepEqual(gear.skill_delivery, receipt.skill_delivery);
    const [turn] = receipt.skill_delivery.turns, [body] = turn.provided_files;
    assert.equal(turn.seat_id, 'subject');
    assert.deepEqual(Buffer.from(input[0]).subarray(body.input_byte_offset, body.input_byte_offset + body.size_bytes), Buffer.from(entry));
    const paths = { supplied: [], read: files.slice(0, 1), 'two-reads': files, partial: files.slice(0, 1) }[mode];
    assert.equal(turn.tool_call_count, mode === 'unknown' ? undefined : calls.length);
    assert.equal(turn.native_reads_complete, mode === 'partial' ? false : undefined);
    assert.equal(receipt.invocation_count, mode === 'partial' ? undefined : paths?.length);
    assert.equal(receipt.invoked, paths && paths.length > 0);
    assert.deepEqual(turn.native_reads?.map(read => read.path), paths);
    assert.deepEqual(gear.calls, turn.native_reads?.map(read => ({ ...read, id: read.call_id, turn: 1 })));
    assert.deepEqual(transcript.turns[0].tool_calls?.flatMap(tool => tool.path ?? []) ?? [], paths ?? []);
    if (mode === 'partial') {
      assert.equal(local.unobservedEquipment, undefined);
      assert.ok(!equipmentReceipt.safeParse({ ...receipt, invocation_count: 1 }).success);
    }
  }
});
