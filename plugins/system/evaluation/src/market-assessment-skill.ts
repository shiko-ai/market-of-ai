import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { directories } from '@vortex-of-ai/ai-scroll-spec';
import { SerialQueue } from '@vortex-of-ai/ai-tide-core';
import type { VerifiedMarketPackage } from '@shiko-ai/system-shared';
import type { EvaluationRpc } from './market-assessment-subject.js';
import { resourceSnapshot } from '@shiko-ai/system-shared';
import { error, fields, prepareSkill } from '@shiko-ai/system-shared';
import { editableDigest, editableFiles } from '@shiko-ai/system-shared';

export interface SkillFile { path: string; size_bytes: number; sha256: string }
export interface AssessmentSkill {
  home: string; localId: string; targetId: string; files: SkillFile[]; digest: string; entryText: string;
}
const stale = () => error('EVAL_SKILL_CHANGED', '所选 Skill 的已装副本、封存版本或会话挂载已变化。请重新选择。');
export async function checkedSkill(home: string, pkg: VerifiedMarketPackage, localId: string): Promise<AssessmentSkill> {
  const expected = await prepareSkill(pkg, pkg.manifest, localId);
  const actual = await resourceSnapshot(home, join(home, directories.skill, localId));
  const digest = editableDigest(editableFiles(expected.snapshot));
  if (actual?.kind !== 'directory' || editableDigest(editableFiles(actual)) !== digest) throw stale();
  const entry = editableFiles(actual).find(f => f.path === 'SKILL.md');
  const sealed = pkg.files.find(f => f.path === fields(pkg.manifest.entrypoints).skill);
  if (!entry || !sealed || !entry.bytes.equals(sealed.bytes)) throw stale();
  const entryText = entry.bytes.toString('utf8');
  if (!Buffer.from(entryText).equals(entry.bytes)) throw stale();
  const files = editableFiles(actual).map(f => ({ path: f.path, size_bytes: f.bytes.length,
    sha256: createHash('sha256').update(f.bytes).digest('hex') }));
  return { home, localId, targetId: expected.skill.targetId, files, digest, entryText };
}

// The host owns and removes the read-only snapshot when this session closes.
// Pair its newly attached material with the actual session before the first send.
const openings = new SerialQueue();
async function attached(core: EvaluationRpc) {
  const { materials } = await core<{ materials: { materialsId: string; attached: boolean; skillCount: number }[] }>('materials.list', {});
  return materials.filter(r => r.attached && r.skillCount > 0 && /^[a-f0-9]{16}$/.test(r.materialsId)).map(r => r.materialsId);
}
export async function openSkillSession<T extends { close(): Promise<unknown> }>(
  core: EvaluationRpc, skill: AssessmentSkill, open: () => Promise<T>,
) {
  return openings.run(async () => {
    const before = new Set(await attached(core));
    const session = await open();
    try {
      const mounts: string[] = [];
      for (const id of await attached(core)) {
        if (before.has(id)) continue;
        const dir = join(skill.home, 'runs', id, 'skills', skill.targetId);
        const tree = await resourceSnapshot(skill.home, dir);
        // The host adds its local metadata sidecar. All other mounted bytes must belong to the release.
        if (tree?.kind === 'directory' && editableDigest(tree.files.filter(f => f.path !== '.shiko-skill.json')) === skill.digest)
          mounts.push(await realpath(dir));
      }
      if (mounts.length !== 1) throw stale();
      return { session, mount: mounts[0] };
    } catch (cause) {
      await session.close();
      throw cause;
    }
  });
}

export function provideSkill(prompt: string, skill: AssessmentSkill, mount: string) {
  const prefix = prompt + '\n\n本轮选定 Skill 的只读目录为 ' + mount +
    '。以下是该版本 SKILL.md 的完整正文，目录内其他文件可按需读取。\n';
  const entry = skill.files.find(f => f.path === 'SKILL.md')!;
  return { text: prefix + skill.entryText + '\n〔本轮 Skill 正文结束〕',
    files: [{ ...entry, input_byte_offset: Buffer.byteLength(prefix) }] };
}
