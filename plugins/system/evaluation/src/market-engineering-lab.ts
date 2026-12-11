import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { marketCatalogCacheDir } from '@vortex-of-ai/ai-scroll-spec';
import { z } from '@vortex-of-ai/ai-tide-core';
import { readIndex, withdrawn, type MarketPackageResolver, type MarketPin } from '@shiko-ai/system-shared';
import { openAcceptanceBrowser } from './market-engineering-lab-browser.js';
import { acceptanceEvidence, reviewEvidence } from './market-engineering-lab-evidence.js';

const exec = promisify(execFile);
const baseFixtureRelease = '9b7d3250e18025163f23488b4f4be90d00e8a3e1';
const updateFixtureRelease = '5faa7fd01ac080edf104dd1ff129252e7687662d';
const questionRelease = '464cb25736e1714d14eec907fe489e01a79a329f';
const libraryQuestionRelease = '89b4c534ed1b9d04c7bef18dcf403579cd84b225';
const names = ['review-branch', 'update-reminder', 'release-acceptance'] as const;
const pins = z.object({ id: z.string(), version: z.string(), commit: z.string().regex(/^[a-f0-9]{40}$/) });
const participantSpec = z.object({
  run_id: z.string().uuid(),
  subject: pins.extend({ type: z.enum(['identity', 'team']), name: z.string() }),
  template: z.record(z.string(), z.unknown()),
  identities: z.array(pins.extend({ template: z.record(z.string(), z.unknown()) })),
  scenario: pins,
  judge: pins,
  fixture_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  deliverables: z.array(z.string()),
});
export type EngineeringParticipant = z.infer<typeof participantSpec>;
export type EngineeringScenario = MarketPin & {
  name: string;
  judge: MarketPin;
  contentSha256?: string;
  packageContentSha256?: string;
};
export interface EngineeringCheck {
  id: string;
  status: 'passed' | 'failed';
  evidence: string;
}
export interface EngineeringEvidence {
  runId: string;
  fixtureSha256: string;
  fixtureCommit: string;
  subject: MarketPin;
  scenario: MarketPin;
  judge: MarketPin;
  branch?: { name: string; commit: string; mainCommit?: string };
  git?: Awaited<ReturnType<typeof reviewEvidence>>['git'];
  unobservedChecks?: { id: string; reason: string }[];
  uat?: Awaited<ReturnType<typeof acceptanceEvidence>>;
  coreChecks: EngineeringCheck[];
}
export interface EngineeringLab {
  workspace: string;
  task: string;
  participant: EngineeringParticipant;
  judgePrompt: string;
  act(input: { action: string; operation?: string }): Promise<unknown>;
  grade(): Promise<{
    passed: boolean;
    coreFailed: boolean;
    checks: EngineeringCheck[];
    artifacts: Record<string, string>;
    evidence: EngineeringEvidence;
  }>;
  close(): Promise<void>;
}
type CatalogInput = { home: string; subject: MarketPin; catalog?: Pick<MarketPackageResolver, 'resolve'> };
type HistoricalQuestion = { id: string; commit: string };
const equal = (a: MarketPin, b: MarketPin) => a.id === b.id && a.version === b.version && a.commit === b.commit;
export const isEngineeringScenario = (id: string) => names.some((slug) => id === 'scenarios/' + slug);

function environment() {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    ELECTRON_RUN_AS_NODE: '1',
  };
  for (const key of Object.keys(env)) {
    if (
      /^(NODE_OPTIONS|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS)$/.test(
        key,
      )
    ) {
      delete (env as NodeJS.ProcessEnv)[key];
    }
  }
  return env;
}
async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const { stdout } = await exec('git', ['--no-replace-objects', '-C', cwd, ...args], {
    env: environment(),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 5 * 1024 ** 2,
    windowsHide: true,
    signal,
  });
  return stdout;
}
const fixtureFor = (slug: string) => (slug === 'update-reminder' ? updateFixtureRelease : baseFixtureRelease);
async function fixtureAvailable(cache: string, commit: string, slug: string) {
  const fixture = fixtureFor(slug);
  try {
    await git(cache, ['rev-parse', '--verify', '--quiet', fixture + '^{commit}']);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
  const directory = 'labs/' + slug;
  const paths = [directory];
  if (slug !== 'release-acceptance') paths.push('labs/browser.mjs');
  const changed = await git(cache, [
    'diff',
    '--no-ext-diff',
    '--name-only',
    '-z',
    fixture,
    commit,
    '--',
    ...paths,
  ]);
  return changed
    .split('\0')
    .every((name) => !name || name.endsWith('.test.mjs') || name === directory + '/reference.mjs');
}
async function catalogOptions({ home, subject, catalog }: CatalogInput,
  selected?: HistoricalQuestion) {
  if (!catalog) throw new Error('需要提供只读市场包解析器以读取工程评测基线。');
  const resolved = await catalog.resolve(subject);
  const resource = resolved.packages.at(-1);
  if (
    !resource ||
    resource.id !== subject.id ||
    resource.version !== subject.version ||
    resource.commit_sha !== subject.commit ||
    !['identity_template', 'group_template'].includes(resource.manifest.type)
  )
    throw new Error('选择一份已封存的身份或项目组模板。');
  const cache = marketCatalogCacheDir(home);
  const commit = (await git(cache, ['rev-parse', '--verify', 'refs/shiko/market/accepted^{commit}'])).trim();
  const raw = await git(cache, ['show', commit + ':manifest.json']);
  const taxonomy = await git(cache, ['show', commit + ':taxonomy.json']);
  const index = readIndex(Buffer.from(raw), Buffer.from(taxonomy));
  const options: EngineeringScenario[] = [];
  for (const slug of names) {
    const id = 'scenarios/' + slug;
    if (selected && id !== selected.id) continue;
    const active = index.items.find(item => item.id === id);
    const question = selected ? index.releases.find(release => release.id === id && release.commit_sha === selected.commit) : active;
    const judge = index.releases.find(release => release.id === 'judges/' + slug + '-review' &&
      release.version === '1.0.0' && release.commit_sha === questionRelease);
    if (!active || !question || !judge || withdrawn(question, index.rollbacks) || withdrawn(judge, index.rollbacks) ||
        !(question.version === '1.0.0' && question.commit_sha === questionRelease ||
          question.version === '1.1.0' && question.commit_sha === libraryQuestionRelease && question.source === 'official') ||
        !await fixtureAvailable(cache, commit, slug)) continue;
    options.push({ id, version: question.version, commit: question.commit_sha, name: active.name,
      packageContentSha256: question.content_sha256,
      ...(question.version === '1.1.0' && { contentSha256: question.content_sha256 }),
      judge: { id: judge.id, version: judge.version, commit: judge.commit_sha } });
  }
  return { cache, commit, index, options };
}
export async function listEngineeringScenarios(input: CatalogInput, selected?: HistoricalQuestion) {
  return (await catalogOptions(input, selected)).options;
}

async function bindHistoricalRelease(runner: string, commit: string, index: Awaited<ReturnType<typeof catalogOptions>>['index'],
  scenario: MarketPin, judge: MarketPin, signal: AbortSignal) {
  const chosen = [scenario, judge];
  if (chosen.every(pin => index.items.some(item => item.id === pin.id && item.commit_sha === pin.commit &&
      item.version === pin.version))) return commit;
  const items = index.items.map(item => {
    const pin = chosen.find(candidate => candidate.id === item.id);
    const release = pin && index.releases.find(row => row.id === pin.id && row.version === pin.version && row.commit_sha === pin.commit);
    return release ? { ...item, ...release } : item;
  });
  // The trusted runner reads active items. Project the reviewed historical rows into its scratch Git index only.
  await git(runner, ['read-tree', commit], signal);
  await writeFile(join(runner, 'manifest.json'), JSON.stringify({ ...index, items }) + '\n');
  await git(runner, ['add', '--', 'manifest.json'], signal);
  const tree = (await git(runner, ['write-tree'], signal)).trim();
  return (await git(runner, ['-c', 'user.name=hikoostudioxl', '-c',
    'user.email=364952022+hikoostudioxl@users.noreply.github.com', '-c', 'commit.gpgsign=false', 'commit-tree',
    tree, '-p', commit, '-m', 'Select reviewed historical assessment for local execution'], signal)).trim();
}

async function command(runner: string, args: string[], signal: AbortSignal): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [join(runner, 'scripts', 'workspace-assessment.mjs'), ...args], {
    cwd: runner,
    env: environment(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let stdout = '',
    stderr = '';
  const kill = () => terminate(child);
  const timeout = setTimeout(kill, 120_000);
  signal.addEventListener('abort', kill, { once: true });
  child.stdout.setEncoding('utf8').on('data', (s: string) => {
    stdout += s;
    if (stdout.length > 4_000_000) kill();
  });
  child.stderr.setEncoding('utf8').on('data', (s: string) => {
    stderr = (stderr + s).slice(-4000);
  });
  try {
    const [code] = await once(child, 'close');
    signal.throwIfAborted();
    if (code !== 0 && !(args[0] === 'grade' && code === 1))
      throw new Error('工作区实验执行失败：' + (stderr || stdout).slice(-1000));
    return z.record(z.string(), z.unknown()).parse(JSON.parse(stdout));
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', kill);
  }
}
function terminate(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
    else spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    child.kill();
  }
}

async function startSite(runner: string, workspace: string, signal: AbortSignal) {
  const child = spawn(
    process.execPath,
    [join(runner, 'labs', 'release-acceptance', 'lab.mjs'), 'serve', workspace],
    {
      env: environment(),
      cwd: runner,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    },
  );
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, 'close').then(
    () => {},
    () => {},
  );
  let stopped = false;
  const stop = () => {
    if (!stopped) {
      stopped = true;
      terminate(child);
    }
  };
  const onAbort = () => stop();
  signal.addEventListener('abort', onAbort, { once: true });
  child.stderr.resume();
  const ready = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: ready }),
      closed.then(() => {
        throw new Error('本场验收站点未就绪。');
      }),
    ]);
    const url = new URL(z.object({ ready: z.literal(true), url: z.string() }).parse(JSON.parse(line)).url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/start')
      throw new Error('验收站点必须限于本场回环地址。');
    return {
      url: url.href,
      close: async () => {
        stop();
        await closed;
        signal.removeEventListener('abort', onAbort);
      },
    };
  } catch (error) {
    stop();
    await closed;
    signal.removeEventListener('abort', onAbort);
    throw error;
  } finally {
    lines.close();
  }
}

async function readOutput(workspace: string, file: string) {
  const path = join(workspace, file);
  if ((await realpath(path).catch(() => undefined)) !== path) return undefined;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1_048_576) return undefined;
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}
export async function openEngineeringLab(
  input: CatalogInput & {
    scenario: MarketPin;
    judge: MarketPin;
    runDirectory: string;
    signal: AbortSignal;
  },
): Promise<EngineeringLab> {
  const { signal, subject, scenario, judge } = input;
  signal.throwIfAborted();
  const { cache, commit, index, options } = await catalogOptions(input, scenario);
  if (!options.some((s) => equal(s, scenario) && equal(s.judge, judge)))
    throw new Error('工作区题包及裁判必须与本机支持的封存版本一致。');
  const slug = scenario.id.slice('scenarios/'.length);
  const fixtureRelease = fixtureFor(slug);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'shiko-lab-host-')));
  await mkdir(input.runDirectory, { recursive: true, mode: 0o700 });
  const workspace = join(await realpath(input.runDirectory), 'workspace');
  let site: Awaited<ReturnType<typeof startSite>> | undefined;
  let browser: Awaited<ReturnType<typeof openAcceptanceBrowser>> | undefined;
  let closing: Promise<void> | undefined;
  let browserQueue = Promise.resolve();
  const close = () =>
    (closing ??= (async () => {
      signal.removeEventListener('abort', onAbort);
      await browserQueue;
      try {
        await browser?.close();
      } finally {
        try {
          await site?.close();
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
    })());
  const onAbort = () => {
    void close().catch(() => {});
  };
  try {
    // Checkout executable files only from the revision trusted by this application build.
    // The catalog's accepted HEAD supplies data and template releases, never executable scripts.
    const runner = join(scratch, 'runner');
    await git(scratch, ['clone', '--quiet', '--shared', '--no-checkout', '--', cache, runner], signal);
    const executionIndex = await bindHistoricalRelease(runner, commit, index, scenario, judge, signal);
    await git(runner, ['update-ref', '--no-deref', 'HEAD', executionIndex], signal);
    await git(runner, ['checkout', '--quiet', fixtureRelease, '--', 'scripts', 'labs'], signal);
    const initial = await command(runner, ['init', slug, workspace, subject.id + '@' + subject.version], signal);
    const participant = participantSpec.parse(
      JSON.parse(await readFile(join(workspace, 'participant.json'), 'utf8')),
    );
    if (
      !equal(participant.subject, subject) ||
      !equal(participant.scenario, scenario) ||
      !equal(participant.judge, judge) ||
      participant.run_id !== initial.run_id
    )
      throw new Error('本场主体或题包与选择不符。');
    const judgePrompt = await git(cache, ['show', judge.commit + ':' + judge.id + '/prompt.md'], signal);
    const rules = z
      .object({
        acceptance: z.object({
          auto_checks: z.array(
            z.object({
              id: z.string(),
              kind: z.literal('nonempty_file'),
              file: z.string(),
              core_for: z.array(z.string()).default([]),
            }),
          ),
        }),
      })
      .parse(
        JSON.parse(await git(cache, ['show', scenario.commit + ':' + scenario.id + '/scenario.json'], signal)),
      );
    const coreRules = rules.acceptance.auto_checks.filter((rule) =>
      rule.core_for.includes(participant.subject.type),
    );
    const task = await readFile(join(workspace, 'TASK.md'), 'utf8');
    if (slug === 'release-acceptance') site = await startSite(runner, workspace, signal);
    const grade = async () => {
      const result = await command(runner, ['grade', slug, workspace], signal);
      if (result.run_id !== participant.run_id) throw new Error('工作区检查结果的场次不符。');
      const raw = Array.isArray(result.checks)
        ? z
            .array(z.object({ id: z.string(), passed: z.boolean(), detail: z.unknown().optional() }))
            .parse(result.checks)
        : Object.entries(z.record(z.string(), z.boolean()).parse(result.checks)).map(([id, passed]) => ({
            id,
            passed,
            detail: undefined,
          }));
      const checks: EngineeringCheck[] = raw.map(({ id, passed, detail }) => ({
        id,
        status: passed ? 'passed' : 'failed',
        evidence:
          'run=' +
          participant.run_id +
          '; fixture=' +
          participant.fixture_sha256 +
          '; check=' +
          id +
          '; observed=' +
          JSON.stringify(detail ?? passed),
      }));
      const file = slug === 'release-acceptance' ? 'report.json' : 'delivery.md';
      const text = await readOutput(workspace, file);
      const artifacts: Record<string, string> = {};
      if (text !== undefined) artifacts[file] = text;
      const coreChecks: EngineeringCheck[] = coreRules.map((rule) => ({
        id: rule.id,
        status: artifacts[rule.file]?.trim() ? 'passed' : 'failed',
        evidence: `run=${participant.run_id}; source=${scenario.id}@${scenario.commit}; kind=${rule.kind}; artifact=${rule.file}; bytes=${Buffer.byteLength(artifacts[rule.file] ?? '')}`,
      }));
      const coreFailed = coreChecks.some((check) => check.status === 'failed');
      const evidence: EngineeringEvidence = {
        coreChecks,
        runId: participant.run_id,
        fixtureSha256: participant.fixture_sha256,
        fixtureCommit: fixtureRelease,
        subject,
        scenario,
        judge,
      };
      if (slug === 'review-branch') {
        const origin = join(workspace, 'origin.git');
        Object.assign(evidence, await reviewEvidence((args) => git(origin, args, signal)));
      } else if (slug === 'release-acceptance') {
        evidence.uat = await acceptanceEvidence(workspace);
      }
      return { passed: result.passed === true && !coreFailed, coreFailed, checks, artifacts, evidence };
    };
    signal.throwIfAborted();
    signal.addEventListener('abort', onAbort, { once: true });
    return {
      workspace,
      task,
      participant,
      judgePrompt,
      grade,
      close,
      async act(input) {
        signal.throwIfAborted();
        if (input.action === 'verify' && slug !== 'release-acceptance') {
          const { passed, checks } = await grade();
          return { passed, checks };
        }
        if (input.action !== 'browser' || !site || typeof input.operation !== 'string')
          throw new Error('本题不支持该操作。');
        const { url } = site;
        const operation = input.operation;
        const result = browserQueue.then(async () => {
          signal.throwIfAborted();
          if (closing) throw new Error('本场工作区已经关闭。');
          browser ??= await openAcceptanceBrowser(runner, join(scratch, 'profile'), url, workspace);
          return browser.act(operation);
        });
        browserQueue = result.then(
          () => {},
          () => {},
        );
        return result;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
