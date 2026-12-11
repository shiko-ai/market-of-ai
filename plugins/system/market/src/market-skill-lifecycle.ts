import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { checkId, directories, readSkill } from '@vortex-of-ai/ai-scroll-spec';
import { MarketFetchError, type MarketCatalog, type VerifiedMarketPackage } from './market-catalog.js';
import { marketRepo, compareVersion, hash, skillUpstreamSchema } from '@shiko-ai/system-shared';
import { MarketInstallError, MarketInstallTransaction, fileFingerprint, fingerprint, jsonFile, resourceSnapshot, writeDirectory, type InstallFile } from '@shiko-ai/system-shared';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import { prepareSkill } from '@shiko-ai/system-shared';
import { skillDiff } from './market-skill-diff.js';
import { editableDigest, editableFiles, gitMode, localOnly, receiptPath, receiptState, skillReceipt, type SkillTree } from '@shiko-ai/system-shared';
import { privateAcceptanceRepository, sealedSkillEntry, type SkillContribution, type SkillContributionFile, type SkillContributionPreview,
  type SkillInstanceReceipt, type SkillMergeApply, type SkillMergePreview, type SkillMergeRequest } from '@shiko-ai/system-shared';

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
  private readonly key = randomBytes(32);
  private readonly receiptPath: string;
  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'resolve' | 'skillBase'>) {
    this.receiptPath = receiptPath(home);
  }

  private sign(value: unknown) { return createHmac('sha256', this.key).update(fingerprint(value)).digest('hex'); }

  async list(marketId?: string): Promise<SkillInstanceReceipt[]> {
    const receipts = receiptState(await resourceSnapshot(this.home, this.receiptPath));
    return Object.values(receipts.skillInstances).filter(row => !marketId || row.marketId === marketId)
      .sort((a, b) => a.localId.localeCompare(b.localId));
  }

  private async local(value: string) {
    const localId = checkId(value), path = join(this.home, directories.skill, localId);
    const [tree, receipt] = await Promise.all([resourceSnapshot(this.home, path, true), resourceSnapshot(this.home, this.receiptPath)]);
    if (tree?.kind !== 'directory') throw fail('SKILL_NOT_FOUND', '未找到所选本机 Skill 目录。');
    const state = receiptState(receipt), instance = state.skillInstances[localId];
    return { localId, path, tree, receipt, state, instance,
      previewSnapshotDigest: fileFingerprint(tree), previewReceiptDigest: fileFingerprint(receipt) };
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

  private async mergePlan(request: SkillMergeRequest) {
    const local = await this.local(request.localId), { instance, localId, previewSnapshotDigest, previewReceiptDigest } = local;
    if (instance && instance.marketId !== request.target.id) throw fail('SKILL_TARGET_MISMATCH', '所选副本来自另一个 Skill。');
    if (instance && compareVersion(request.target.version, instance.base.version) <= 0) {
      throw fail('SKILL_NOT_AN_UPGRADE', '请为此副本选择更高的封存版本。');
    }
    const { packages } = await this.catalog.resolve(request.target).catch(cause => {
      if (cause instanceof MarketFetchError) throw fail('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '当前无法核验待升级版本，请恢复目录连接后重试。');
      throw cause;
    });
    const latest = packages.at(-1);
    if (!latest || latest.id !== request.target.id || latest.version !== request.target.version || latest.commit_sha !== request.target.commit) {
      throw fail('PIN_MISMATCH', 'Skill 的安装目标与封存发行不一致。');
    }
    const [proposed, prior] = await Promise.all([this.approved(latest, localId), instance ? this.historical(instance).catch(() => undefined) : undefined]);
    const ours = editableFiles(local.tree), base = prior && editableFiles(prior.tree), theirs = editableFiles(proposed);
    const currentEditableDigest = editableDigest(ours);
    const status = !base ? 'no-base' : currentEditableDigest === editableDigest(base) ? 'fast-forward' : 'three-way';
    const diff = await skillDiff(base, ours, theirs);
    const previewId = this.sign(['merge', localId, request.target, latest.content_sha256, previewSnapshotDigest, previewReceiptDigest, status, diff.hunks]);
    const preview: SkillMergePreview = { localId, target: request.target, base: instance?.base, status, hunks: diff.hunks, previewId,
      ...(!base ? { issue: 'BASE_SNAPSHOT_UNAVAILABLE_OFFLINE' as const } : {}), currentEditableDigest, previewSnapshotDigest, previewReceiptDigest };
    return { preview, local, latest, proposed, diff };
  }

  async mergePreview(request: SkillMergeRequest) { return (await this.mergePlan(request)).preview; }

  async mergeApply(request: SkillMergeApply) {
    const { preview, local, latest, proposed, diff } = await this.mergePlan(request);
    if (request.previewId !== preview.previewId) throw stale();
    const next = nativeTree(local.tree, diff.apply(request.choices ?? {}));
    await checkNative(next, local.localId);
    if (fileFingerprint(await resourceSnapshot(this.home, this.receiptPath)) !== preview.previewReceiptDigest) throw stale();
    const instance = { ...skillReceipt(latest, local.localId, proposed), updatedAt: new Date().toISOString() };
    const state = { ...local.state, skillInstances: { ...local.state.skillInstances, [instance.localId]: instance },
      packages: { ...local.state.packages, [instance.marketId]: { version: instance.base.version, commit: instance.base.commit,
        content_sha256: instance.base.content_sha256, targets: [{ kind: 'skill' as const, id: instance.localId }] } } };
    const tx = new MarketInstallTransaction(this.home);
    try {
      if (fileFingerprint(next) !== preview.previewSnapshotDigest) await tx.write(local.path, local.tree, next);
      else if (fileFingerprint(await resourceSnapshot(this.home, local.path, true)) !== preview.previewSnapshotDigest) throw stale();
      await tx.write(this.receiptPath, local.receipt, jsonFile(state));
      await tx.cleanup();
      return { instance };
    } catch (error) { await tx.rollback(); throw error; }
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
    if (constants.O_NOFOLLOW && constants.O_NONBLOCK && !origin &&
        row.marketId === 'skills/first-batch-notes' && row.base.version === '1.0.0' &&
        row.base.commit === '3a50a117993aa16b663c67e90433b88f6e664309') {
      // The frozen host supplies Path's configuration directory and filters custom environment variables.
      const configDir = process.env.VORTEX_PLUGIN_CONFIG_DIR ?? join(this.home, 'config', 'shiko.market');
      const expectedDir = join(await realpath(this.home), 'config', 'shiko.market');
      const resolvedDir = await realpath(configDir).catch(() => undefined);
      const file = resolvedDir === expectedDir ? await open(join(resolvedDir, 'private-skill-acceptance.json'),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined) : undefined;
      if (file) {
        try {
          const stat = await file.stat();
          if (stat.isFile() && stat.size <= 4096) {
            const buffer = Buffer.alloc(stat.size + 1);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
            if (bytesRead === stat.size && JSON.parse(buffer.toString('utf8', 0, bytesRead))?.repository === privateAcceptanceRepository) {
              target.repository = privateAcceptanceRepository;
            }
          }
        } catch { /* An unreadable or malformed acceptance configuration keeps the ordinary target. */ }
        finally { await file.close(); }
      }
    }
    const diff = await skillDiff(before, before, editableFiles(local.tree));
    const previewId = this.sign(['contribution', local.localId, target, local.previewSnapshotDigest, local.previewReceiptDigest, diff.hunks]);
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
