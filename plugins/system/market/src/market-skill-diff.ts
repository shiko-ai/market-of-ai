import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hash } from '@shiko-ai/system-shared';
import { MarketInstallError, fingerprint, type InstallFile } from '@shiko-ai/system-shared';
import { gitMode } from '@shiko-ai/system-shared';
import type { SkillHunk, SkillMergeChoice } from '@shiko-ai/system-shared';

const git = promisify(execFile);
type Edit = { start: number; end: number; lines: string[] };
type Chunk = { start: number; end: number; local: string[]; upstream: string[]; view?: SkillHunk };
type FilePlan = { kind: 'file'; local?: InstallFile; upstream?: InstallFile; view?: SkillHunk }
  | { kind: 'text'; local: InstallFile; base: string[]; chunks: Chunk[] };

const equalFile = (a: InstallFile | undefined, b: InstallFile | undefined) => a && b
  ? gitMode(a) === gitMode(b) && a.bytes.equals(b.bytes) : a === b;
const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
function asText(file: InstallFile) {
  if (file.link || file.bytes.includes(0)) return;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes); } catch { return; }
}

async function edits(base: string, other: string): Promise<Edit[]> {
  if (base === other) return [];
  const tmp = await mkdtemp(join(tmpdir(), 'market-skill-diff-'));
  try {
    await Promise.all([writeFile(join(tmp, 'base'), base), writeFile(join(tmp, 'other'), other)]);
    let output: string;
    try {
      ({ stdout: output } = await git('git', ['-c', 'diff.algorithm=myers', 'diff', '--no-index', '--no-ext-diff', '--no-textconv',
        '--text', '--no-color', '--no-indent-heuristic', '--unified=0', '--inter-hunk-context=0', '--', 'base', 'other'],
      { cwd: tmp, maxBuffer: 64 * 1024 * 1024, windowsHide: true }));
    } catch (error) {
      const result = error as { code?: number; stdout?: string };
      if (result.code !== 1 || result.stdout === undefined) throw error;
      output = result.stdout;
    }
    const target = linesOf(other);
    const ranges = [...output.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(match => {
      const left = Number(match[2] ?? 1), right = Number(match[4] ?? 1);
      const start = Number(match[1]) - Number(left > 0), offset = Number(match[3]) - Number(right > 0);
      return { start, end: start + left, lines: target.slice(offset, offset + right) };
    });
    if (!ranges.length || render(linesOf(base), 0, linesOf(base).length, ranges).join('') !== other) {
      throw new MarketInstallError('SKILL_DIFF_FAILED', 'Git 行差异无法还原原始文件。');
    }
    return ranges;
  } finally { await rm(tmp, { force: true, recursive: true }); }
}

function render(base: string[], start: number, end: number, changes: Edit[]) {
  const output: string[] = [];
  let cursor = start;
  for (const edit of changes) {
    for (; cursor < edit.start; cursor++) output.push(base[cursor]);
    for (const line of edit.lines) output.push(line);
    cursor = edit.end;
  }
  return output.concat(base.slice(cursor, end));
}

function overlap(a: Edit, b: Edit) {
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  return a.start < b.end && b.start < a.end;
}

function hunk(path: string, kind: SkillHunk['kind'], base: string, local: string, upstream: string, conflict: boolean, line?: number): SkillHunk {
  return { id: fingerprint([path, kind, line, base, local, upstream]), path, kind, line, base, local, upstream, conflict,
    ...(conflict ? {} : { suggested: 'use-upstream' as const }) };
}

async function textPlans(path: string, source: string, ours: string, theirs: string) {
  const base = linesOf(source);
  const [left, right] = await Promise.all([edits(source, ours), edits(source, theirs)]);
  const editsByLine = [...left.map(edit => ({ ...edit, side: 'local' as const })), ...right.map(edit => ({ ...edit, side: 'upstream' as const }))]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const clusters: Array<typeof editsByLine> = [];
  for (const edit of editsByLine) {
    const group = clusters.at(-1);
    if (group?.some(change => overlap(change, edit))) group.push(edit);
    else clusters.push([edit]);
  }
  const chunks = clusters.map(group => {
    const start = group[0].start, end = group.reduce((last, edit) => Math.max(last, edit.end), start);
    const localEdits = group.filter(edit => edit.side === 'local'), remoteEdits = group.filter(edit => edit.side === 'upstream');
    const local = render(base, start, end, localEdits), upstream = render(base, start, end, remoteEdits);
    const view = remoteEdits.length && local.join('') !== upstream.join('')
      ? hunk(path, 'text', base.slice(start, end).join(''), local.join(''), upstream.join(''), !!localEdits.length, start + 1) : undefined;
    return { start, end, local, upstream, view };
  });
  return { base, chunks };
}

function describe(file: InstallFile | undefined) {
  if (!file) return '（文件不存在）';
  const text = asText(file);
  return text !== undefined && file.bytes.length <= 64 * 1024 ? gitMode(file) + '\n' + text
    : `${gitMode(file)} · ${file.bytes.length} B · SHA-256 ${hash(file.bytes)}`;
}

export async function skillDiff(base: InstallFile[] | undefined, local: InstallFile[], upstream: InstallFile[]) {
  const from = new Map(base?.map(file => [file.path, file])), ours = new Map(local.map(file => [file.path, file]));
  const theirs = new Map(upstream.map(file => [file.path, file]));
  const plans: FilePlan[] = [];
  for (const path of [...new Set([...from.keys(), ...ours.keys(), ...theirs.keys()])].sort()) {
    const ancestor = from.get(path), oursFile = ours.get(path), theirsFile = theirs.get(path);
    if (equalFile(oursFile, theirsFile) || (base && equalFile(ancestor, theirsFile))) {
      plans.push({ kind: 'file', local: oursFile });
      continue;
    }
    const text = ancestor && oursFile && theirsFile && gitMode(ancestor) === '100644' && gitMode(oursFile) === '100644' &&
      gitMode(theirsFile) === '100644' && !/\.(?:sh|bash|zsh|js|mjs|cjs|ts|py|rb|pl|ps1|bat|cmd)$/i.test(path)
      ? [asText(ancestor), asText(oursFile), asText(theirsFile)] : undefined;
    if (base && oursFile && text && text.every(value => value !== undefined)) {
      const [source, left, right] = text as string[];
      plans.push({ kind: 'text', local: oursFile, ...await textPlans(path, source, left, right) });
      continue;
    }
    plans.push({ kind: 'file', local: oursFile, upstream: theirsFile,
      view: hunk(path, 'file', describe(ancestor), describe(oursFile), describe(theirsFile), !base || !equalFile(ancestor, oursFile)) });
  }
  const hunks = plans.flatMap(plan => plan.kind === 'file' ? (plan.view ? [plan.view] : []) : plan.chunks.flatMap(chunk => chunk.view ? [chunk.view] : []));
  return { hunks, apply(choices: Record<string, SkillMergeChoice>) {
    const known = new Set(hunks.map(item => item.id));
    if (Object.keys(choices).some(id => !known.has(id))) throw new MarketInstallError('LOCAL_RESOURCE_CHANGED', '所选改动块已变化，请重新预览。');
    const choose = (item: SkillHunk) => {
      const choice = choices[item.id] ?? (item.suggested ? { resolution: item.suggested } : undefined);
      if (!choice) throw new MarketInstallError('SKILL_CHOICE_REQUIRED', '请逐项决定冲突和无基线文件。');
      if (choice.resolution === 'manual' && (item.kind !== 'text' || typeof choice.text !== 'string')) {
        throw new MarketInstallError('SKILL_INVALID_CHOICE', '仅文本块支持手动编辑。');
      }
      return choice;
    };
    return plans.flatMap(plan => {
      if (plan.kind === 'file') {
        const file = plan.view && choose(plan.view).resolution === 'use-upstream' ? plan.upstream : plan.local;
        return file ? [file] : [];
      }
      const changes = plan.chunks.map(chunk => {
        const choice = chunk.view ? choose(chunk.view) : undefined;
        const lines = choice?.resolution === 'manual' ? [choice.text!] : choice?.resolution === 'use-upstream' ? chunk.upstream : chunk.local;
        return { start: chunk.start, end: chunk.end, lines };
      });
      return [{ ...plan.local, bytes: Buffer.from(render(plan.base, 0, plan.base.length, changes).join('')) }];
    });
  } };
}
