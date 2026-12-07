#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { git, gitJson, localPackageFiles } from './catalog-source.mjs';
import { packageFilesHash, sha256 } from './catalog.mjs';
import { packageContentSha256, readGitPackageTree } from './release-assets.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const labs = new Set(['review-branch', 'update-reminder', 'release-acceptance']);
const subjectTypes = new Map([['identity_template', 'identity'], ['group_template', 'team']]);
const usage = 'node scripts/workspace-assessment.mjs init <题目> <空工作区> <模板ID[@版本]>，或 grade|serve <题目> <已初始化工作区>';
const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
const json = object => JSON.stringify(object, null, 2) + '\n';

function fromIndex(repo, index, id, version, lock) {
  const active = index.items.find(item => item.id === id);
  if (!active) throw Error('正式目录无此活动资源：' + id);
  const release = index.releases.find(row => row.id === id && row.version === (version ?? active.version));
  if (!release || (!lock && (release.version !== active.version || release.commit_sha !== active.commit_sha ||
      release.content_sha256 !== active.content_sha256))) throw Error('所选版本与当前上架版本不符：' + id);
  if (lock && (release.commit_sha !== lock.commit_sha || release.content_sha256 !== lock.content_sha256)) {
    throw Error('模板依赖与发行锁不符：' + id);
  }
  const files = readGitPackageTree(repo, release.commit_sha, id);
  if (packageContentSha256(files, release.dependency_lock) !== release.content_sha256) {
    throw Error('发行内容摘要与索引不符：' + id);
  }
  const entry = name => {
    const file = files.find(f => f.path === name && f.mode !== '120000');
    if (!file) throw Error('发行缺少入口文件：' + id + '/' + name);
    return file.bytes.toString('utf8');
  };
  const manifest = JSON.parse(entry('manifest.json'));
  if (manifest.id !== id || manifest.version !== release.version || manifest.type !== active.type) throw Error('发行身份不符：' + id);
  const pin = { id, version: release.version, commit: release.commit_sha, content_sha256: release.content_sha256 };
  return { pin, manifest, release, entry };
}

function fixtureDigest(repo, slug, commit) {
  const files = commit ? readGitPackageTree(repo, commit, 'labs/' + slug) : localPackageFiles(path.join(repo, 'labs', slug));
  if (slug !== 'release-acceptance') {
    const bytes = commit ? git(repo, ['show', commit + ':labs/browser.mjs'], null) : fs.readFileSync(path.join(repo, 'labs', 'browser.mjs'));
    files.push({ path: '../browser.mjs', mode: '100644', bytes });
  }
  return packageFilesHash(files.filter(file => !file.path.endsWith('.test.mjs') && file.path !== 'reference.mjs'));
}

function bind(repo, slug, selection) {
  const [subjectId, version, ...rest] = selection.split('@');
  if (!/^(identity|group)-templates\/[a-z0-9][a-z0-9-]*$/.test(subjectId) || version === '' || rest.length) {
    throw Error('请选择已上架的身份或项目组模板 ID。');
  }
  const indexCommit = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const index = gitJson(repo, indexCommit, 'manifest.json');
  if (!index) throw Error('本地检出缺少已提交的市场目录。');
  const subject = fromIndex(repo, index, subjectId, version);
  const type = subjectTypes.get(subject.manifest.type);
  if (!type) throw Error('此题仅接受身份或项目组模板。');
  const scenario = fromIndex(repo, index, 'scenarios/' + slug);
  const question = JSON.parse(scenario.entry(scenario.manifest.entrypoints.scenario));
  if (!question.subject_types?.includes(type)) throw Error('题包与所选主体类型不符。');
  const judge = fromIndex(repo, index, question.judge_item_id);
  const entryKind = type === 'team' ? 'group' : 'identity';
  const payload = JSON.parse(subject.entry(subject.manifest.entrypoints[entryKind]));
  const identities = subject.release.dependency_lock.filter(d => d.id.startsWith('identity-templates/')).map(d => {
    const dep = fromIndex(repo, index, d.id, d.version, d);
    return { ...dep.pin, template: JSON.parse(dep.entry(dep.manifest.entrypoints.identity)) };
  });
  const fixtureSha = fixtureDigest(repo, slug, indexCommit);
  if (fixtureSha !== fixtureDigest(repo, slug)) throw Error('本地实验夹具与所选 Git 提交不一致。');
  const run = { run_id: randomUUID(), index_commit: indexCommit, scenario: scenario.pin, judge: judge.pin,
    subject: { ...subject.pin, type, name: subject.manifest.name }, fixture_sha256: fixtureSha };
  const participant = { ...run, question: question.prompt, deliverables: question.deliverables, template: payload,
    identities, execution: '将该目录交给已采用的身份或项目组执行。初始化只选择模板与准备材料。' };
  return { run, participant };
}

function invoke(repo, action, slug, workspace) {
  const child = spawnSync(process.execPath, [path.join(repo, 'labs', slug, 'lab.mjs'), action, workspace], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.error) throw child.error;
  if (child.signal) throw Error('工作区实验被信号终止：' + child.signal);
  const output = child.stdout.trim() || child.stderr.trim();
  let result;
  try { result = JSON.parse(output); } catch { throw Error('工作区实验未返回 JSON：' + output.slice(-1000)); }
  return { result, exitCode: child.status ?? 2 };
}

async function serve(repo, slug, workspace) {
  const child = spawn(process.execPath, [path.join(repo, 'labs', slug, 'lab.mjs'), 'serve', workspace],
    { cwd: repo, stdio: 'inherit' });
  const forward = () => child.kill('SIGTERM');
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(signal ? 2 : code ?? 2));
    });
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
  }
}

export async function workspaceAssessment(repo, argv) {
  const [action, slug, directory, selected, ...extra] = argv;
  if (!labs.has(slug) || !directory || !['init', 'grade', 'serve'].includes(action) ||
      extra.length || (action === 'init' ? !selected : selected !== undefined)) throw Error(usage);
  if (action === 'serve' && slug !== 'release-acceptance') throw Error('仅上线验收题提供 serve。');
  const supplied = path.resolve(directory);
  if (action === 'init') fs.mkdirSync(path.dirname(supplied), { recursive: true });
  const workspace = path.join(fs.realpathSync(path.dirname(supplied)), path.basename(supplied));
  const target = fs.lstatSync(workspace, { throwIfNoEntry: false });
  if (target && !target.isDirectory()) throw Error('需要实际的工作区目录。');
  const host = path.join(path.dirname(workspace), '.' + path.basename(workspace) + '.agora-assessment');
  const recordFile = path.join(host, 'assignment.json');
  const handoff = path.join(workspace, 'participant.json');
  if (action === 'init') {
    const { run, participant } = bind(repo, slug, selected);
    if (target && fs.readdirSync(workspace).length) throw Error('请选择新的空工作区。');
    fs.mkdirSync(host, { mode: 0o700 });
    try {
      const { result, exitCode } = invoke(repo, action, slug, workspace);
      if (exitCode !== 0) throw Error(result.error ?? '实验初始化失败');
      const bytes = json(participant);
      fs.writeFileSync(handoff, bytes, { flag: 'wx' });
      fs.writeFileSync(recordFile, json({ workspace, run, participant_sha256: sha256(bytes) }), { flag: 'wx', mode: 0o600 });
      return { exitCode: 0, output: { ...result, ...run, participant: handoff, exit_code: 0 } };
    } catch (error) {
      // Preserve the candidate directory if fixture initialization created evidence before failing.
      fs.rmSync(host, { recursive: true, force: true });
      throw error;
    }
  }
  const record = read(recordFile);
  if (record.workspace !== workspace || record.run.scenario.id !== 'scenarios/' + slug) throw Error('工作区与本场题目不符。');
  if (record.run.fixture_sha256 !== fixtureDigest(repo, slug)) throw Error('实验版本已经变化，请使用初始化时的夹具版本判分。');
  if (sha256(fs.readFileSync(handoff)) !== record.participant_sha256) throw Error('参评交接文件与本场宿主记录不符。');
  if (action === 'serve') return { exitCode: await serve(repo, slug, workspace) };
  const { result, exitCode } = invoke(repo, action, slug, workspace);
  const output = { ...result, ...record.run, exit_code: exitCode };
  return { exitCode, output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { output, exitCode } = await workspaceAssessment(root, process.argv.slice(2));
    if (output) console.log(JSON.stringify(output));
    process.exitCode = exitCode;
  } catch (error) {
    console.error(JSON.stringify({ error: error.message, exit_code: 2 }));
    process.exitCode = 2;
  }
}
