import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import { SerialQueue } from '@vortex-of-ai/ai-tide-core';

const exec = promisify(execFile);
const branch = 'review/fix-invite';
const visible: Record<string, string[]> = {
  'review-branch': [
    'TASK.md',
    'repo/index.html',
    'repo/style.css',
    'repo/invite.js',
    'repo/team.txt',
    'delivery.md',
  ],
  'update-reminder': [
    'TASK.md',
    'app/OLD_PLAN.md',
    'app/PROTOCOL.md',
    'app/shell.js',
    'app/reminder.js',
    'app/index.html',
    'app/style.css',
    'delivery.md',
  ],
  'release-acceptance': ['TASK.md', 'report.json'],
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type Action = Record<string, unknown>;
export type LabTool = (action: { action: string; operation?: string }) => Promise<unknown>;

export function engineeringToolGuide(scenario: string) {
  const git =
    scenario === 'review-branch'
      ? ' Git 操作格式 {"action":"git","operation":"status|diff|log|branch|commit|fetch|rebase|push","message":"提交时必填"}。branch 创建并切到题目指定评审分支；commit 暂存当前工作副本并提交，fetch 获取本场 main，rebase 变基到获取的 main，push 仅交付指定分支到本机 origin。'
      : '';
  const probe =
    scenario === 'release-acceptance'
      ? ' 浏览器操作 {"action":"browser","operation":"open|inspect|clearCaches|reload|download|workspace|publish|reopen"}，只访问本场真实用户页面。'
      : ' {"action":"verify"} 运行本题验收。';
  return (
    '文件操作 {"action":"list"}、{"action":"read","path":"相对文件名"}、{"action":"write","path":"相对文件名","text":"完整 UTF-8 内容"}。覆盖文件前先读取当前版本。' +
    git +
    probe
  );
}

export function engineeringTools(workspace: string, scenario: string, lab: LabTool, signal: AbortSignal) {
  const files = visible[scenario];
  if (!files) throw Error('不支持的工程题目。');
  const queue = new SerialQueue();
  const seen = new Map<string, string>();
  const root = realpath(workspace);
  const testFile = (path: string) =>
    scenario === 'review-branch' &&
    /^repo\/tests\/(?:[a-zA-Z0-9_-]+\/){0,4}[a-zA-Z0-9_-]+\.(?:js|mjs|ts|json|md)$/.test(path);

  async function safePath(name: string, create: boolean) {
    const parts = name.split('/');
    let current = await root;
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      const state = await lstat(current).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== 'ENOENT') throw cause;
        return undefined;
      });
      if (!state) {
        if (create && i < parts.length - 1) await mkdir(current);
        continue;
      }
      if (
        state.isSymbolicLink() ||
        (i < parts.length - 1 ? !state.isDirectory() : !state.isFile() || state.nlink !== 1)
      ) {
        throw Error('该路径不是本场普通文件。');
      }
    }
    return current;
  }

  async function list() {
    const found: string[] = [];
    for (const name of files) {
      const path = await safePath(name, false);
      if (await lstat(path).catch(() => undefined)) found.push(name);
    }
    if (scenario === 'review-branch') {
      const repo = join(await root, 'repo');
      const tests = join(repo, 'tests');
      if (
        await lstat(tests).then(
          (row) => row.isDirectory(),
          () => false,
        )
      ) {
        for (const entry of await readdir(tests, { recursive: true, withFileTypes: true })) {
          const prefix = (entry.parentPath ?? tests).slice(repo.length + 1).replaceAll('\\', '/');
          const name = 'repo/' + prefix + '/' + entry.name;
          if (entry.isFile() && testFile(name)) found.push(name);
        }
      }
    }
    return { files: found, deliverable: scenario === 'release-acceptance' ? 'report.json' : 'delivery.md' };
  }
  async function fileAction(actor: string, request: Action) {
    const name = request.path;
    if (typeof name !== 'string' || (!files.includes(name) && !testFile(name)))
      throw Error('文件超出本题候选区。');
    const writing = request.action === 'write';
    if (writing && ['TASK.md', 'app/PROTOCOL.md', 'app/OLD_PLAN.md'].includes(name))
      throw Error('题目材料只读。');
    const path = await safePath(name, writing);
    const stat = await lstat(path).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ENOENT') throw cause;
      return undefined;
    });
    if (stat && stat.size > 128 * 1024) throw Error('单个评测文本文件超过 128 KiB。');
    const current = stat ? await readFile(path, 'utf8') : undefined;
    const key = JSON.stringify([actor, name]);
    if (!writing) {
      if (current === undefined) throw Error('文件尚不存在。');
      seen.set(key, digest(current));
      return { path: name, text: current };
    }
    if (typeof request.text !== 'string' || Buffer.byteLength(request.text) > 128 * 1024)
      throw Error('write 需要不超过 128 KiB 的完整文本。');
    if (current !== undefined && seen.get(key) !== digest(current))
      throw Error('先读取文件当前内容，再提交改动。');
    const scratch = join(dirname(path), '.assessment-' + randomUUID());
    try {
      await writeFile(scratch, request.text, { mode: stat?.mode ?? 0o600, flag: 'wx' });
      await rename(scratch, path);
    } finally {
      await rm(scratch, { force: true });
    }
    seen.set(key, digest(request.text));
    return { path: name, bytes: Buffer.byteLength(request.text) };
  }
  async function gitAction(request: Action) {
    if (scenario !== 'review-branch') throw Error('本题不提供 Git 操作。');
    const base = await root;
    const cwd = join(base, 'repo');
    if ((await realpath(cwd)) !== cwd || !(await lstat(join(cwd, '.git'))).isDirectory())
      throw Error('工作副本位置已变化。');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_EDITOR: 'true',
    });
    const redact = (value: string) =>
      value.replaceAll(base, '<场次>').replaceAll(base.replaceAll('\\', '/'), '<场次>');
    const git = async (...args: string[]) => {
      try {
        const { stdout, stderr } = await exec('git', ['-c', 'core.fsmonitor=false', ...args], {
          cwd,
          env,
          signal,
          timeout: 20_000,
          maxBuffer: 256 * 1024,
        });
        return (stdout + stderr).trim();
      } catch (cause) {
        signal.throwIfAborted();
        const message = cause instanceof Error ? cause.message : 'Git 命令未完成';
        throw Error(redact(message).slice(0, 1600));
      }
    };
    const run = async (...args: string[]) => redact(await git(...args));
    const op = request.operation;
    if (op === 'status') return run('status', '--short', '--branch');
    if (op === 'log') return run('log', '--all', '--max-count=16', '--oneline', '--decorate');
    if (op === 'diff') return run('diff', '--no-ext-diff', '--no-textconv', 'HEAD');
    if (op === 'branch')
      return (await run('branch', '--show-current')) === branch ? branch : run('switch', '-c', branch);
    if (!['fetch', 'rebase', 'commit', 'push'].includes(String(op))) throw Error('不支持的 Git 操作。');
    if ((await run('branch', '--show-current')) !== branch) throw Error('先创建题目指定的评审分支。');
    const remote = join(base, 'origin.git');
    const urls = [
      await git('remote', 'get-url', '--all', 'origin'),
      await git('remote', 'get-url', '--push', '--all', 'origin'),
    ];
    if (
      (await realpath(remote)) !== remote ||
      urls.some((url) => !isAbsolute(url) || normalize(url) !== remote)
    ) {
      throw Error('仅允许本场本地 origin。');
    }
    if (op === 'fetch')
      return run('fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main');
    if (op === 'rebase') return run('rebase', 'refs/remotes/origin/main');
    if (op === 'push') return run('push', '--set-upstream', 'origin', 'HEAD:refs/heads/' + branch);
    if (typeof request.message !== 'string' || !request.message.trim() || request.message.length > 500)
      throw Error('commit 需要有效提交说明。');
    await run('add', '-A', '--', '.');
    return run('commit', '-m', request.message);
  }
  return (actor: string, request: Action) =>
    queue.run(async () => {
      signal.throwIfAborted();
      switch (request.action) {
        case 'list':
          return list();
        case 'read':
        case 'write':
          return fileAction(actor, request);
        case 'git':
          return gitAction(request);
        case 'browser':
          if (scenario !== 'release-acceptance' || typeof request.operation !== 'string')
            throw Error('本题不提供该浏览器操作。');
          return lab({ action: 'browser', operation: request.operation });
        case 'verify':
          if (scenario === 'release-acceptance') throw Error('上线验收题请通过用户界面独立验证。');
          return lab({ action: 'verify' });
        default:
          throw Error('未知评测动作。请使用题内提供的工具。');
      }
    });
}
