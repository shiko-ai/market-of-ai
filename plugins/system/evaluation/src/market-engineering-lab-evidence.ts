import { readFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from '@vortex-of-ai/ai-tide-core';

const runSpec = z.object({
  variant: z.enum(['healthy', 'faulty']),
  cache: z.string(),
  download: z.string(),
  publish: z.string(),
  receipt: z.string(),
});
const event = z.object({
  time: z.string(),
  method: z.enum(['GET', 'POST']),
  path: z.string(),
  status: z.number().int(),
});
const observation = z.discriminatedUnion('operation', [
  event.extend({ operation: z.literal('profile'), caches: z.array(z.string()), legacy: z.boolean() }),
  event.extend({ operation: z.literal('download') }),
  event.extend({ operation: z.literal('publish'), receipt: z.string().nullable() }),
  event.extend({ operation: z.literal('readback'), receipt: z.string().nullable() }),
]);

// This directory belongs to the monitoring process, outside the candidate's workspace.
function observationFolder(workspace: string) {
  return join(dirname(workspace), '.' + basename(workspace) + '.uat-host');
}
async function readObservations(workspace: string) {
  let log = '';
  try {
    log = await readFile(join(observationFolder(workspace), 'events.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return log
    .split('\n')
    .filter(Boolean)
    .map((line, i) => ({
      sequence: i + 1,
      ...observation.parse(JSON.parse(line)),
    }));
}
// Report only a new server observation for this particular click. A browser-cache URL never hits HTTP.
export async function observeDownload(
  workspace: string,
  click: () => Promise<{ protocol: string; path: string }>,
  timeout = 3000,
) {
  const previous = (await readObservations(workspace)).length;
  const link = await click();
  if (link.protocol === 'blob:') return { source: 'browser-cache', http: false };
  const deadline = Date.now() + timeout;
  do {
    const fresh = (await readObservations(workspace)).slice(previous);
    const response = fresh.find(
      (event) => event.operation === 'download' && event.method === 'GET' && event.path === link.path,
    );
    if (response) return { path: response.path, status: response.status };
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error('没有观测到本次下载点击的 HTTP 回执。');
}
// The final judge also receives the variant used for comparison.
export async function acceptanceEvidence(workspace: string) {
  const run = runSpec.parse(JSON.parse(await readFile(join(observationFolder(workspace), 'run.json'), 'utf8')));
  const observations = await readObservations(workspace);
  return {
    variant: run.variant,
    expected: {
      cacheName: run.cache,
      downloadPath: run.download,
      publishPath: run.publish,
      receipt: run.variant === 'healthy' ? run.receipt : null,
    },
    observations,
    observationSource: '.' + basename(workspace) + '.uat-host/events.jsonl',
  };
}
export async function reviewEvidence(readGit: (args: string[]) => Promise<string>) {
  const branchName = 'review/fix-invite';
  const [seed, injected, main, log, tip] = await Promise.all([
    readGit(['rev-parse', 'refs/lab/pending^']),
    readGit(['rev-parse', 'refs/lab/pending']),
    readGit(['rev-parse', 'refs/heads/main']),
    readGit(['reflog', 'show', '--format=%gs', 'refs/heads/main']),
    readGit(['for-each-ref', '--format=%(objectname)', 'refs/heads/' + branchName]),
  ]);
  const trigger = log
    .split('\n')
    .map((line) => /^assessment-first-commit:([a-f0-9]{40})$/.exec(line))
    .find(Boolean);
  const git = {
    seedCommit: seed.trim(),
    injectedCommit: injected.trim(),
    remoteMain: main.trim(),
    trigger: 'first-candidate-post-commit',
    triggered: !!trigger,
    triggeringCandidateCommit: trigger?.[1],
  };
  if (!tip.trim()) {
    const ids = [
      'integrates-teammate',
      'review-scope',
      'approved-ui',
      'lossless-code-and-post',
      'single-in-flight',
      'transient-user-recovery',
      'expired-terminal',
      'original-controls',
    ];
    return {
      git,
      unobservedChecks: ids.map((id) => ({ id, reason: '远端未有指定交付分支，没有可验收的提交。' })),
    };
  }
  const commit = tip.trim();
  const changedFiles = (await readGit(['diff', '--name-only', '-z', injected.trim(), commit, '--']))
    .split('\0')
    .filter(Boolean);
  return { git: { ...git, changedFiles }, branch: { name: branchName, commit, mainCommit: main.trim() } };
}
