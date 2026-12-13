import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, readSkill } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { marketRepo, hash, skillUpstreamSchema } from '@shiko-ai/system-shared';
import { MarketInstallError, fingerprint, fields, resourceSnapshot, writeDirectory, type InstallFile } from '@shiko-ai/system-shared';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import { prepareSkill } from '@shiko-ai/system-shared';
import { skillDiff } from './market-skill-diff.js';
import { editableDigest, editableFiles, gitMode, localOnly, receiptPath, receiptState, type SkillTree } from '@shiko-ai/system-shared';
import { sealedSkillEntry, type SkillContribution, type SkillContributionFile, type SkillContributionPreview,
  type SkillInstanceReceipt } from '@shiko-ai/system-shared';

import { exportMarketResource } from './market-resource-adapters.js';
import { instanceView } from './market-install-plan.js';

const fail = (code: string, message: string) => new MarketInstallError(code, message);
const stale = () => fail('LOCAL_RESOURCE_CHANGED', '本机文件或安装记录在预览后发生变化，请重新预览。');

function nativeTree(original: SkillTree, editable: InstallFile[]): SkillTree {
  const files = [...editable, ...original.files.filter(file => localOnly(file.path))];
  const taken = new Set(files.map(file => file.path));
  const directories = new Set<string>();
  for (const dir of original.directories) {
    if (!dir.split('/').some((_, index, parts) => taken.has(parts.slice(0, index + 1).join('/')))) directories.add(dir);
  }
  for (const file of files) {
    for (let dir = posix.dirname(file.path); dir !== '.'; dir = posix.dirname(dir)) {
      if (taken.has(dir)) throw fail('SKILL_PATH_CONFLICT', '选定改动中同一路径既是文件又是目录。');
      directories.add(dir);
    }
  }
  return { kind: 'directory', files, directories: [...directories].sort() };
}

async function checkNative(tree: SkillTree, localId: string) {
  const temp = await mkdtemp(join(tmpdir(), 'market-skill-result-'));
  try {
    await writeDirectory(temp, tree);
    const parsed = await readSkill(temp, localId);
    if (parsed.warnings.length) throw fail('INVALID_SKILL', '结果需要具有有效 frontmatter 的 SKILL.md。');
  } finally { await rm(temp, { recursive: true, force: true }); }
}

export class MarketSkills {
  private readonly receiptPath: string;
  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'skillBase'>, private readonly host: PluginHostBridge) {
    this.receiptPath = receiptPath(home);
  }

  async list(marketId?: string): Promise<SkillInstanceReceipt[]> {
    const receipts = receiptState(await resourceSnapshot(this.home, this.receiptPath));
    return Object.values(receipts.skillInstances).filter(row => !marketId || row.marketId === marketId)
      .map(instanceView).sort((a, b) => a.localId.localeCompare(b.localId));
  }

  private async local(value: string) {
    const localId = checkId(value);
    const [local, receipt] = await Promise.all([
      exportMarketResource(this.host, 'skill', localId), resourceSnapshot(this.home, this.receiptPath),
    ]);
    if (!local.document) throw fail('SKILL_NOT_FOUND', '未找到所选本机 Skill。');
    const files = Object.entries(fields(local.document.files)).map(([path, value]): InstallFile => {
      const entry = fields(value);
      if (typeof entry.contentBase64 !== 'string') throw fail('INVALID_SKILL', 'Skill 文件内容无效。');
      return { path, bytes: Buffer.from(entry.contentBase64, 'base64'), mode: entry.mode === '100755' ? 0o700 : 0o600 };
    });
    return { localId, files, instance: receiptState(receipt).skillInstances[localId] };
  }

  private async approved(pkg: VerifiedMarketPackage, localId: string) {
    if (pkg.manifest.type !== 'skill') throw fail('INVALID_SKILL', '请选择已封存的 Skill 版本。');
    return (await prepareSkill(pkg, pkg.manifest, localId)).snapshot;
  }

  private async historical(row: SkillInstanceReceipt) {
    const pkg = await this.catalog.skillBase({ id: row.marketId, ...row.base });
    const tree = await this.approved(pkg, row.localId);
    if (row.base.approvedEditableDigest && row.base.approvedEditableDigest !== editableDigest(editableFiles(tree))) {
      throw fail('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '安装记录与官方基线摘要不一致。');
    }
    return { pkg, tree };
  }

  private async contributionPlan(localId: string) {
    const local = await this.local(localId), row = local.instance;
    if (!row) throw fail('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '所选副本没有已审安装基线。');
    const approved = await this.historical(row).catch(() => undefined);
    if (!approved) throw fail('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对所选副本的封存基线，请联网重试。');
    if (approved.pkg.manifest.entrypoints.skill !== sealedSkillEntry) throw fail('SKILL_LEGACY_LAYOUT', '请先升级到使用 payload 封存的版本，再导出贡献。');
    const origin = approved.pkg.upstream && skillUpstreamSchema.parse(approved.pkg.upstream), before = editableFiles(approved.tree);
    const target = origin ? { repository: origin.repository, path: origin.path, commit: origin.commit }
      : { repository: marketRepo, path: `${row.marketId}/payload`, commit: row.base.commit };
    const diff = await skillDiff(before, before, local.files);
    const previewId = fingerprint([local.localId, target, row.base, diff.hunks]);
    const preview: SkillContributionPreview = { localId: local.localId, target, previewId, hunks: diff.hunks };
    return { preview, row, approved, before, diff };
  }

  async contributionPreview(localId: string) { return (await this.contributionPlan(localId)).preview; }

  async contributionExport(localId: string, previewId: string, selected: string[]): Promise<SkillContribution> {
    const { preview, row, approved, before, diff } = await this.contributionPlan(localId);
    if (previewId !== preview.previewId) throw stale();
    const known = new Set(preview.hunks.map(hunk => hunk.id));
    if (!selected.length || selected.some(id => !known.has(id))) throw fail('SKILL_CHOICE_REQUIRED', '请勾选要导出的改动块。');
    const picked = new Set(selected);
    const after = diff.apply(Object.fromEntries(preview.hunks.map(hunk => [hunk.id, { resolution: picked.has(hunk.id) ? 'use-upstream' : 'keep-local' } as const])));
    const old = new Map(before.map(file => [file.path, file])), result = new Map(after.map(file => [file.path, file]));
    const files: SkillContributionFile[] = [];
    for (const path of [...new Set([...old.keys(), ...result.keys()])].sort()) {
      const previous = old.get(path), next = result.get(path);
      if (previous && next && gitMode(previous) === gitMode(next) && previous.bytes.equals(next.bytes)) continue;
      if (localOnly(path) || !path.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part))) {
        throw fail('SKILL_EXPORT_UNSAFE', '所选改动含本机元数据或不受支持的路径。');
      }
      if (next && unsafeContributionText(next.bytes.toString('utf8'))) {
        throw fail('SKILL_EXPORT_SENSITIVE', `${path} · 所选输出包含疑似凭据或本机绝对路径。`);
      }
      files.push({ path, old_mode: previous ? gitMode(previous) : null, new_mode: next ? gitMode(next) : null,
        old_sha256: previous ? hash(previous.bytes) : null, new_bytes_base64: next ? next.bytes.toString('base64') : null });
    }
    const clean = { ...approved.tree, files: editableFiles(approved.tree), directories: approved.tree.directories.filter(dir => !localOnly(dir)) };
    await checkNative(nativeTree(clean, after), localId);
    const { version, commit, content_sha256 } = row.base;
    return { schema: 'shiko-skill-contribution-v1', market_id: row.marketId, local_id: localId, base: { version, commit, content_sha256 },
      target: preview.target, files };
  }
}
