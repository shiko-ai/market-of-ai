import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkId, directories, object, parseJson, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { compareVersion } from '@shiko-ai/system-shared';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import { identityPublicFields, type IdentityContribution, type IdentityContributionPreview, type IdentityFieldChange,
  type IdentityFieldValue, type IdentityInstanceReceipt, type IdentityMergeApply, type IdentityMergePreview,
  type IdentityMergeRequest, type IdentityPublicField } from '@shiko-ai/system-shared';
import { MarketInstallTransaction, fileFingerprint, fingerprint, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import { error, packageDocument } from '@shiko-ai/system-shared';
import { identityReceipt, receiptPath, receiptState } from '@shiko-ai/system-shared';

const stale = () => error('LOCAL_RESOURCE_CHANGED', '本机身份或安装记录在预览后发生变化，请重新预览。');
const unavailable = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对所选身份副本的封存基线。请联网重试或另装一个副本。');
const labels = (field: IdentityPublicField) => field === 'categories' || field === 'tags';

function fieldValue(doc: Document, field: IdentityPublicField): IdentityFieldValue {
  const value = doc[field];
  if (value === undefined) return null;
  if (labels(field) ? Array.isArray(value) && value.every(label => typeof label === 'string')
    : typeof value === 'string') return value as string | string[];
  throw error('INVALID_IDENTITY_FIELD', `身份字段 ${field} 的格式无效。`);
}

// Path normalizes label arrays on install. Compare the installed form, but
// retain the exact sealed value in the contribution's before precondition.
function comparable(value: IdentityFieldValue): IdentityFieldValue {
  return Array.isArray(value) ? (value.length ? [...new Set(value.map(label => label.trim()))] : null) : value;
}

function publicValue(value: IdentityFieldValue) {
  return value === null || (Array.isArray(value) ? value : [value]).every(text => !unsafeContributionText(text));
}

const visible = (value: IdentityFieldValue) => publicValue(value) ? value : '本机值已隐藏';
const bindingShape = ({ manifest, dependency_lock }: VerifiedMarketPackage) =>
  [manifest.compat?.target_id, manifest.gateway_requirements, manifest.model_tier_binding, dependency_lock];

export class MarketIdentities {
  private readonly key = randomBytes(32);
  private readonly receipts: string;

  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'resolve' | 'identityBase'>) {
    this.receipts = receiptPath(home);
  }

  private sign(value: unknown) { return createHmac('sha256', this.key).update(fingerprint(value)).digest('hex'); }

  async list(marketId?: string) {
    const state = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(state.identityInstances).filter(row => !marketId || row.marketId === marketId)
      .sort((a, b) => a.localId.localeCompare(b.localId));
  }

  private async local(value: string) {
    const localId = checkId(value), path = join(this.home, directories.identity, localId + '.json');
    const [snapshot, receipt] = await Promise.all([resourceSnapshot(this.home, path), resourceSnapshot(this.home, this.receipts)]);
    if (snapshot?.kind !== 'file') throw error('IDENTITY_NOT_FOUND', '未找到所选本机身份文件。');
    const state = receiptState(receipt);
    const instance = Object.hasOwn(state.identityInstances, localId) ? state.identityInstances[localId] : undefined;
    if (!instance) throw unavailable();
    const document = object(JSON.parse(snapshot.bytes.toString('utf8')), '本机身份');
    return { localId, path, snapshot, receipt, state, instance, document };
  }

  private async historical(row: IdentityInstanceReceipt) {
    return this.catalog.identityBase({ id: row.marketId, ...row.base }).catch(() => { throw unavailable(); });
  }

  private async unchanged(local: Awaited<ReturnType<MarketIdentities['local']>>) {
    const [identity, receipt] = await Promise.all([resourceSnapshot(this.home, local.path), resourceSnapshot(this.home, this.receipts)]);
    if (fileFingerprint(identity) !== fileFingerprint(local.snapshot) || fileFingerprint(receipt) !== fileFingerprint(local.receipt)) throw stale();
  }

  private async mergePlan({ localId, target }: IdentityMergeRequest) {
    const local = await this.local(localId), row = local.instance;
    if (target.id !== row.marketId || compareVersion(target.version, row.base.version) <= 0) {
      throw error('IDENTITY_UPGRADE_REQUIRED', '请选择同一身份模板的更高封存版本。');
    }
    const [approved, { packages }] = await Promise.all([this.historical(row), this.catalog.resolve(target)]);
    const candidate = packages.at(-1);
    if (!candidate || candidate.id !== target.id || candidate.version !== target.version || candidate.commit_sha !== target.commit ||
      candidate.manifest.type !== 'identity_template') throw error('PIN_MISMATCH', '身份模板与指定的封存版本不匹配。');
    if (!isDeepStrictEqual(bindingShape(approved), bindingShape(candidate))) {
      throw error('IDENTITY_BINDING_REVIEW_REQUIRED', '新版修改了引擎、网关要求或依赖锁。请通过安装预览另装副本并复核绑定。');
    }
    const base = packageDocument(approved, approved.manifest, 'identity');
    const upstream = packageDocument(candidate, candidate.manifest, 'identity');
    let modified = false;
    const fields = identityPublicFields.flatMap(field => {
      const before = comparable(fieldValue(base, field)), current = comparable(fieldValue(local.document, field));
      const next = comparable(fieldValue(upstream, field));
      const locallyEdited = !isDeepStrictEqual(before, current);
      modified ||= locallyEdited;
      if (isDeepStrictEqual(current, next)) return [];
      const kind = !locallyEdited ? 'upstream' : isDeepStrictEqual(before, next) ? 'local' : 'conflict';
      return [{ id: fingerprint([field]), path: [field], base: before, local: current, upstream: next, kind }] satisfies IdentityMergePreview['fields'];
    });
    const previewSnapshotDigest = fileFingerprint(local.snapshot), previewReceiptDigest = fileFingerprint(local.receipt);
    const preview: IdentityMergePreview = { localId, base: row.base, target, status: modified ? 'three-way' : 'fast-forward',
      previewSnapshotDigest, previewReceiptDigest,
      previewId: this.sign(['merge', localId, target, candidate.content_sha256, previewSnapshotDigest, previewReceiptDigest, fields]),
      fields: fields.map(field => ({ ...field, base: visible(field.base), local: visible(field.local), upstream: visible(field.upstream) })) };
    return { local, candidate, preview, fields };
  }

  async mergePreview(request: IdentityMergeRequest) { return (await this.mergePlan(request)).preview; }

  async mergeApply(request: IdentityMergeApply) {
    const { local, candidate, preview, fields } = await this.mergePlan(request);
    if (request.previewId !== preview.previewId) throw stale();
    const choices = request.choices ?? {}, document = { ...local.document };
    if (Object.keys(choices).some(id => !fields.some(field => field.id === id)) ||
      fields.some(field => field.kind === 'conflict' && !choices[field.id])) {
      throw error('IDENTITY_CHOICE_REQUIRED', '请为每个冲突字段选择保留本机或采用上游。');
    }
    for (const field of fields) {
      const choice = choices[field.id], [key] = field.path;
      if (choice === 'use-upstream' || (!choice && field.kind === 'upstream')) {
        if (field.upstream === null) delete document[key];
        else document[key] = field.upstream;
      }
    }
    parseJson('identity', local.localId, document);
    await this.unchanged(local);
    const instance = { ...identityReceipt(candidate, local.localId), updatedAt: new Date().toISOString() };
    const state = { ...local.state, identityInstances: { ...local.state.identityInstances, [local.localId]: instance } };
    const adopted = state.packages[instance.marketId];
    if (adopted?.targets.some(ref => ref.kind === 'identity' && ref.id === local.localId)) {
      state.packages = { ...state.packages, [instance.marketId]: { ...adopted, ...instance.base } };
    }
    const tx = new MarketInstallTransaction(this.home);
    try {
      if (!isDeepStrictEqual(local.document, document)) {
        await tx.write(local.path, local.snapshot, { ...jsonFile(document), mode: local.snapshot.mode });
      }
      await tx.write(this.receipts, local.receipt, jsonFile(state));
      await tx.cleanup();
      return { instance };
    } catch (cause) { await tx.rollback(); throw cause; }
  }

  private async contributionPlan(localId: string) {
    const local = await this.local(localId), approved = await this.historical(local.instance);
    const base = packageDocument(approved, approved.manifest, 'identity');
    const changes = identityPublicFields.flatMap(field => {
      const before = fieldValue(base, field), after = fieldValue(local.document, field);
      return isDeepStrictEqual(comparable(before), comparable(after)) ? [] :
        [{ path: [field], before, after }] satisfies IdentityFieldChange[];
    });
    const preview: IdentityContributionPreview = { localId,
      previewId: this.sign(['contribution', localId, fileFingerprint(local.snapshot), fileFingerprint(local.receipt), changes]),
      changes: changes.map(change => ({ path: change.path, id: fingerprint(change.path),
        before: visible(change.before), after: visible(change.after),
        selectable: publicValue(change.before) && publicValue(change.after) &&
          (change.path[0] !== 'name' || typeof change.after === 'string' && !!change.after.trim()) })) };
    return { local, changes, preview };
  }

  async contributionPreview(localId: string) { return (await this.contributionPlan(localId)).preview; }

  async contributionExport(localId: string, previewId: string, selected: string[]): Promise<IdentityContribution> {
    const { local, changes, preview } = await this.contributionPlan(localId);
    if (previewId !== preview.previewId) throw stale();
    const allowed = new Set(preview.changes.filter(change => change.selectable).map(change => change.id));
    if (!selected.length || selected.some(id => !allowed.has(id))) {
      throw error('IDENTITY_EXPORT_UNSAFE', '请选择可公开且不含本机路径或明文凭据的字段。');
    }
    await this.unchanged(local);
    const chosen = new Set(selected);
    return { schema: 'shiko-identity-contribution-v1', market_id: local.instance.marketId, local_id: localId,
      base: local.instance.base, changes: changes.filter(change => chosen.has(fingerprint(change.path))) };
  }
}
