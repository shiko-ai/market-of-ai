import { basename, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, directories } from '@vortex-of-ai/ai-scroll-spec';
import { readJsonFile, writeJsonAtomic, z } from '@vortex-of-ai/ai-tide-core';
import { MarketInstallError, readSnapshot } from '@shiko-ai/system-shared';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import { MarketPublication, publicationSlug, type PublicationDraft } from './market-publication.js';
import { publicTemplateValue } from '@shiko-ai/system-shared';
import { localOnly } from '@shiko-ai/system-shared';

export interface PublicationFile {
  path: string;
  mode: '100644' | '100755';
  content_base64: string;
}

export interface SelectedPublicationSkill {
  id: string;
  directory: string;
  files: { path: string; bytes: number }[];
}

export const skillPublicationForm = z.strictObject({
  slug: z.string(), name: z.string(), summary: z.string(), version: z.string(), license: z.string(),
  categories: z.array(z.string()), permissions: z.strictObject({
    shell: z.boolean(), network: z.boolean(), filesystem: z.enum(['none', 'workspace', 'full']), env: z.array(z.string()),
  }),
});
export type SkillPublicationForm = z.infer<typeof skillPublicationForm>;
export interface SkillPublicationDraft extends PublicationDraft {
  localId?: string;
  selected?: SelectedPublicationSkill;
  form: SkillPublicationForm;
}

const empty = (): SkillPublicationDraft => ({ form: {
  slug: '', name: '', summary: '', version: '1.0.0', license: '', categories: [],
  permissions: { shell: false, network: false, filesystem: 'none', env: [] },
} });
const invalid = (message: string) => new MarketInstallError('PUBLICATION_SKILL_INVALID', message);
const stagePath = (home: string, id: string) => join(home, 'market', 'publication-drafts', id + '.json');

/** Save the selected bytes once so a reopened draft reviews the same inputs. */
export async function selectPublicationSkill(home: string, directory: string): Promise<SelectedPublicationSkill> {
  if (!isAbsolute(directory)) throw invalid('请选择包含 SKILL.md 的目录。');
  const entry = await lstat(join(directory, 'SKILL.md')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
  if (!entry?.isFile()) throw invalid('请选择直接包含 SKILL.md 的目录。');
  const tree = await readSnapshot(directory, false, { skip: localOnly, limitBytes: 100 * 1024 * 1024 });
  if (tree?.kind !== 'directory' || !tree.files.some(entry => entry.path === 'SKILL.md'))
    throw invalid('请选择直接包含 SKILL.md 的目录。');
  const files = tree.files.map(({ path, mode, bytes }): PublicationFile => {
    const name = basename(path).toLowerCase();
    if (/[\\:\x00-\x1f\x7f-\x9f]/.test(path) || name === '.env' || (name.startsWith('.env.') && !name.endsWith('.example')))
      throw invalid('请移除本机配置或无效路径后重选目录。' + path);
    if (unsafeContributionText(bytes.toString('utf8')))
      throw invalid('请移除文件中的疑似凭据或本机绝对路径。' + path);
    return { path, mode: mode & 0o100 ? '100755' : '100644', content_base64: bytes.toString('base64') };
  });
  const selected = { id: randomUUID(), directory: basename(directory),
    files: tree.files.map(({ path, bytes }) => ({ path, bytes: bytes.length })) };
  await writeJsonAtomic(stagePath(home, selected.id), { files });
  return selected;
}

function parseSkillFrontmatter(markdown: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return {};
  const result: { name?: string; description?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!kv) continue;
    const val = kv[2].trim().replace(/^["']|["']$/g, '');
    if (kv[1] === 'name' && publicTemplateValue(val)) result.name = val;
    if (kv[1] === 'description' && publicTemplateValue(val)) result.description = val;
  }
  return result;
}

export class MarketSkillPublication extends MarketPublication<SkillPublicationDraft> {
  constructor(home: string, host: PluginHostBridge) {
    super(home, host, 'publication-draft.json', empty);
  }

  async sources(): Promise<{ id: string; name: string; userTags?: string[] }[]> {
    const dir = join(this.home, directories.skill);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: { id: string; name: string; userTags?: string[] }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const skillMd = await readFile(join(dir, id, 'SKILL.md'), 'utf8').catch(() => undefined);
      if (skillMd === undefined) continue;
      const meta = parseSkillFrontmatter(skillMd);
      const sidecar = await readJsonFile<{ userTags?: unknown }>(join(dir, id, '.shiko-tags.json')).catch(() => undefined);
      const userTags = Array.isArray(sidecar?.userTags)
        ? [...new Set(sidecar.userTags.filter((t): t is string => typeof t === 'string' && publicTemplateValue(t.trim())).map(t => t.trim()))]
        : [];
      out.push({ id, name: meta.name || id, ...(userTags.length ? { userTags } : {}) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  selectLocal(localId: string) {
    const id = checkId(localId);
    return this.select(join(this.home, directories.skill, id), id);
  }

  select(directory: string, localId?: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再更换目录。');
      const selected = await selectPublicationSkill(this.home, directory);
      const snapshot = await readJsonFile<{ files: PublicationFile[] }>(stagePath(this.home, selected.id));
      const skillFile = snapshot?.files.find(f => f.path === 'SKILL.md');
      const meta = skillFile ? parseSkillFrontmatter(Buffer.from(skillFile.content_base64, 'base64').toString('utf8')) : {};
      const slugCandidate = selected.directory.toLowerCase();
      const form: SkillPublicationForm = {
        ...draft.form,
        slug: publicationSlug.test(slugCandidate) ? slugCandidate : draft.form.slug,
        name: meta.name || selected.directory || draft.form.name,
        summary: meta.description || draft.form.summary,
      };
      const next = await this.save(slot, { ...draft, localId, selected, form });
      await this.afterReset(draft);
      return next;
    });
  }

  edit(form: SkillPublicationForm) {
    return this.change(async (draft, slot) => {
      if (!draft.remote) return this.save(slot, { ...draft, form });
    });
  }

  preview(form: SkillPublicationForm) {
    return this.change(async (draft, slot) => {
      if (draft.remote || !draft.selected) throw invalid('请先选择待投稿的 Skill 目录。');
      const before = await this.save(slot, { ...draft, form });
      const snapshot = await readJsonFile<{ files: PublicationFile[] }>(stagePath(this.home, draft.selected.id));
      if (!snapshot) throw invalid('待投稿文件已不可用，请重新选择 Skill 目录。');
      const { slug, name, version, summary, permissions } = form;
      return this.previewSubmission(slot, before, { ...form, type: 'skill',
        slug: slug.trim(), name: name.trim(), version: version.trim(), summary: summary.trim(),
        permissions: { ...permissions, env: [...new Set(permissions.env.filter(Boolean))] }, files: snapshot.files },
      'skills/' + slug.trim());
    });
  }

  protected override async afterReset(draft: SkillPublicationDraft) {
    if (draft.selected) await rm(stagePath(this.home, draft.selected.id), { force: true }).catch(() => undefined);
  }
}
