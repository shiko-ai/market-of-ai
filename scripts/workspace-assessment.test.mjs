import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { git, readSnapshot } from './catalog-source.mjs';
import { makeCatalog } from './catalog.mjs';
import { workspaceAssessment } from './workspace-assessment.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const developer = 'identity-templates/fullstack-engineer';
const team = 'group-templates/multi-line-fe-be-delivery-team';
const scenario = 'release-acceptance';

function writeTestPackage(repo, id, type, entry, body) {
  const dir = path.join(repo, id);
  const manifest = {
    schema_version: '1.0', id, type, version: '1.0.0', name: id,
    summary: 'Integration test fixture', owner_github: 'official', license: 'Apache-2.0',
    market_group: type === 'scenario' ? 'scenario' : 'system',
    categories: ['工程'], entrypoints: { [type]: entry, readme: 'readme.md' },
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'readme.md'), manifest.summary);
  fs.writeFileSync(path.join(dir, entry), body);
}

test('workspace binds immutable market packages, group roles, fixture and one run', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agora-workspace-cli-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'source');
  fs.mkdirSync(repo);
  for (const name of ['taxonomy.json', 'identity-templates', team, 'labs/' + scenario]) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.cpSync(path.join(source, name), path.join(repo, name), { recursive: true });
  }
  const scenarioId = 'scenarios/' + scenario;
  const judgeId = 'judges/' + scenario + '-review';
  writeTestPackage(repo, judgeId, 'judge', 'prompt.md', 'Evaluate the submitted report.');
  writeTestPackage(repo, scenarioId, 'scenario', 'scenario.json', JSON.stringify({
    id: scenarioId, version: '1.0.0', subject_types: ['identity', 'team'],
    prompt: 'Record the observed result.', materials: [], deliverables: ['report.json'],
    judge_item_id: judgeId,
  }));
  git(repo, ['init', '--quiet']);
  const commit = message => {
    git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', message]);
    return git(repo, ['rev-parse', 'HEAD']).trim();
  };
  const version = commit('Release packages and fixture');
  const indexPath = path.join(repo, 'manifest.json');
  const index = makeCatalog(readSnapshot(repo, version), null);
  fs.writeFileSync(indexPath, JSON.stringify(index));
  const indexCommit = commit('Index fixture release');
  const operate = args => workspaceAssessment(repo, args);
  const a = path.join(temp, 'a');
  await assert.rejects(operate(['init', scenario, a, developer + '@9.0.0']), /版本/);
  await assert.rejects(operate(['init', scenario, a, 'secretary-templates/executive-chief']), /身份或项目组/);
  await assert.rejects(operate(['init', '../unknown', a, developer]), /workspace-assessment/);
  fs.writeFileSync(path.join(repo, developer, 'identity.json'), '{"name":"dirty template"}');
  const { output } = await operate(['init', scenario, a, developer + '@1.0.0']);
  const handoff = JSON.parse(fs.readFileSync(output.participant));
  assert.equal(handoff.subject.commit, version);
  assert.equal(handoff.subject.type, 'identity');
  assert.equal(handoff.template.id, 'fullstack-engineer');
  assert.equal(handoff.index_commit, indexCommit);
  assert.deepEqual(handoff.deliverables, ['report.json']);
  assert.equal(handoff.judge.id, 'judges/release-acceptance-review');
  assert.equal(handoff.scenario.id, 'scenarios/release-acceptance');
  assert.match(handoff.fixture_sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(handoff).includes('shiko-preview-'));
  const { exitCode, output: result } = await operate(['grade', scenario, a]);
  assert.equal(exitCode, 1);
  assert.equal(result.exit_code, 1);
  assert.equal(result.checks.decision, false);
  assert.equal(result.run_id, output.run_id);
  await assert.rejects(operate(['grade', 'review-branch', a]), /题目不符/);
  await assert.rejects(operate(['init', scenario, a, team]), /空工作区/);
  const b = path.join(temp, 'b');
  const selected = await operate(['init', scenario, b, team]);
  const group = JSON.parse(fs.readFileSync(selected.output.participant));
  assert.equal(group.subject.type, 'team');
  assert.equal(group.template.members.length, 17);
  assert.equal(group.identities.length, 4);
  assert.ok(group.identities.every(dep => dep.template.id && dep.commit === version));
  assert.notEqual(group.run_id, handoff.run_id);
  fs.copyFileSync(selected.output.participant, output.participant);
  await assert.rejects(operate(['grade', scenario, a]), /交接文件/);
  fs.appendFileSync(path.join(repo, 'labs', scenario, 'lab.mjs'), '\n// different lab revision');
  await assert.rejects(operate(['grade', scenario, b]), /实验版本/);
  await assert.rejects(operate(['init', scenario, path.join(temp,'c'), developer]), /实验夹具/);

  const record = index.releases.find(r => r.id === developer);
  record.content_sha256 = 'f'.repeat(64);
  index.items.find(r => r.id === developer).content_sha256 = record.content_sha256;
  fs.writeFileSync(indexPath, JSON.stringify(index));
  commit('Index with invalid content hash');
  await assert.rejects(operate(['init', scenario, path.join(temp, 'd'), developer]), /摘要/);
});

test('CLI returns structured errors for invalid arguments', () => {
  assert.throws(() => execFileSync(process.execPath, [path.join(source, 'scripts/workspace-assessment.mjs'), 'grade', '../unknown'], {
    encoding: 'utf8', stdio: 'pipe',
  }), error => error.status === 2 && JSON.parse(error.stderr).exit_code === 2);
});
