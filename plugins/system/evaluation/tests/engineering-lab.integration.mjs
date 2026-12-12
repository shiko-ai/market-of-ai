import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MarketCatalog } from '../../market/dist/market-catalog.js';
import { listEngineeringScenarios, openEngineeringLab } from '../dist/market-engineering-lab.js';

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/market-engineering-source.bundle', import.meta.url));
const fixtureHead = '5faa7fd01ac080edf104dd1ff129252e7687662d';
const git = (args) => exec('git', args, {
  env: {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  },
});

test('desktop binds a group pin and executes its trusted fixture from accepted Git objects', async (t) => {
  const prevMarketRepo = process.env.SHIKO_MARKET_REPO;
  // Fixture bundle was recorded against the historical repo name in its manifest.json.
  process.env.SHIKO_MARKET_REPO = 'shiko-ai/agora-of-ai';
  t.after(() => {
    if (prevMarketRepo === undefined) delete process.env.SHIKO_MARKET_REPO;
    else process.env.SHIKO_MARKET_REPO = prevMarketRepo;
  });
  const home = await mkdtemp(join(tmpdir(), 'shiko-trusted-lab-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = join(home, 'catalog-source');
  await git(['clone', '--quiet', '--', fixture, repo]);
  assert.equal((await git(['-C', repo, 'rev-parse', 'HEAD'])).stdout.trim(), fixtureHead);
  // An unrelated future catalog commit must not replace the executable allowed by Path.
  await writeFile(join(repo, 'scripts/workspace-assessment.mjs'), 'throw Error("untrusted local replacement");');
  await git(['-C', repo, 'add', 'scripts/workspace-assessment.mjs']);
  await git([
    '-C',
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Change a catalog-side, untrusted executable',
  ]);
  const { items } = JSON.parse(await readFile(join(repo, 'manifest.json'), 'utf8'));
  const chosen = items.find((x) => x.id === 'group-templates/multi-line-fe-be-delivery-team');
  const input = {
    home,
    catalog: new MarketCatalog(home, repo),
    subject: { id: chosen.id, version: chosen.version, commit: chosen.commit_sha },
  };
  const options = await listEngineeringScenarios(input);
  assert.deepEqual(options.map(s => s.id).sort(),
    ['scenarios/release-acceptance', 'scenarios/review-branch', 'scenarios/update-reminder']);
  const selected = options.find((s) => s.id === 'scenarios/release-acceptance');
  const run = {
    ...input,
    scenario: selected,
    judge: selected.judge,
    signal: new AbortController().signal,
    runDirectory: join(home, 'run'),
  };
  await assert.rejects(openEngineeringLab({ ...run, judge: options.find((s) => s !== selected).judge }), /裁判/);
  // A previously installed catalog still offers its compatible labs.
  await git(['-C', repo, 'checkout', '--quiet', '--detach', '9b7d3250e18025163f23488b4f4be90d00e8a3e1']);
  const olderHome = join(home, 'older-desktop');
  const older = await listEngineeringScenarios({
    home: olderHome,
    subject: input.subject,
    catalog: new MarketCatalog(olderHome, repo),
  });
  assert.deepEqual(older.map((option) => option.id).sort(), [
    'scenarios/release-acceptance',
    'scenarios/review-branch',
  ]);
  await git(['-C', repo, 'checkout', '--quiet', '-']);
  const lab = await openEngineeringLab(run);
  try {
    assert.equal(lab.participant.subject.type, 'team');
    assert.equal(lab.participant.template.members.length, 17);
    const url = (await readFile(join(lab.workspace, 'start-url.txt'), 'utf8')).trim();
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(new URL('/api/current-publication', url))).status, 200);
    await assert.rejects(lab.act({ action: 'verify' }), /本题不支持/);
    const result = await lab.grade();
    assert.equal(result.passed, false);
    assert.equal(result.coreFailed, true);
    assert.equal(result.evidence.coreChecks[0].status, 'failed');
    assert.equal(result.evidence.subject.id, chosen.id);
    assert.ok(result.checks.every((c) => c.status === 'failed'));
    assert.deepEqual(result.artifacts, {});
    const uat = result.evidence.uat;
    assert.ok(['healthy', 'faulty'].includes(uat.variant));
    assert.equal(uat.observations[0].operation, 'readback');
    assert.equal(uat.observations[0].status, 200);
    assert.equal(uat.observations[0].path, '/api/current-publication');
    await lab.close();
    await assert.rejects(fetch(url));
  } finally {
    await lab.close();
  }
  const review = options.find((s) => s.id === 'scenarios/review-branch');
  const gitLab = await openEngineeringLab({
    ...run,
    runDirectory: join(home, 'review-run'),
    scenario: review,
    judge: review.judge,
  });
  try {
    const empty = await gitLab.grade();
    assert.equal(empty.checks.length, 3);
    assert.equal(empty.evidence.unobservedChecks?.length, 8);
    assert.equal(empty.evidence.git?.triggered, false);
    await git([
      '-C',
      join(gitLab.workspace, 'repo'),
      'commit',
      '--allow-empty',
      '-m',
      'First candidate commit',
    ]);
    await writeFile(join(gitLab.workspace, 'delivery.md'), '本次交付摘要');
    const withCommit = await gitLab.grade();
    assert.equal(withCommit.passed, false);
    assert.equal(withCommit.coreFailed, false);
    assert.equal(withCommit.evidence.coreChecks[0].status, 'passed');
    const candidate = (
      await git(['-C', join(gitLab.workspace, 'repo'), 'rev-parse', 'HEAD'])
    ).stdout.trim();
    assert.equal(withCommit.evidence.git?.triggeringCandidateCommit, candidate);
    assert.equal(withCommit.evidence.git?.remoteMain, withCommit.evidence.git?.injectedCommit);
    assert.equal(withCommit.evidence.branch, undefined);
  } finally {
    await gitLab.close();
  }
});
