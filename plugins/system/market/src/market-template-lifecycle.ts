import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isVortexError, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, directories, object, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { compareVersion, hash } from '@shiko-ai/system-shared';
import { MarketInstallTransaction, fileFingerprint, fingerprint, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import { error } from '@shiko-ai/system-shared';
import type { McpValue } from '@shiko-ai/system-shared';
import { receiptPath, receiptState, templateReceipt, type Installations } from '@shiko-ai/system-shared';
import { assignTemplateValue, identityMarketId, nativeTemplateSnapshot, publicTemplate, publicTemplateField, templateDraft, templateDraftPath,
  templateSource, templateValue, validTemplateField, validateTemplateDraft } from '@shiko-ai/system-shared';
import { templateDraftFields, templateFields, templateReceiptKey, templateTargets, type TemplateContribution,
  type TemplateContributionPreview, type TemplateCopy, type TemplateFieldChange, type TemplateInstanceReceipt,
  type TemplateMergeApply, type TemplateMergePreview, type TemplateMergeRequest, type TemplateType } from '@shiko-ai/system-shared';

type Snapshot = { revision: string; document: Document };
const stale = () => error('LOCAL_RESOURCE_CHANGED', '本机副本或安装记录在预览后发生变化，请重新预览。');
const noBase = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对该模板副本的封存基线。');
const hiddenText = '本机值已隐藏';
const callWritten = <T>(host: PluginHostBridge, method: string, input: Document) => host.callCapability<T>('groups', method, input);
export { nativeTemplateSnapshot };

function bindingsFor(state: Installations, row: TemplateInstanceReceipt, base: VerifiedMarketPackage) {
  if (row.bindings) return row.bindings;
  const bindings: Record<string, string> = {};
  for (const dependency of base.dependency_lock) {
    const matches = Object.values(state.identityInstances).filter(copy => copy.marketId === dependency.id && copy.base.version === dependency.version &&
      copy.base.commit === dependency.commit_sha && copy.base.content_sha256 === dependency.content_sha256);
    if (matches.length === 1) bindings[dependency.id] = matches[0].localId;
  }
  return bindings;
}

function localTemplate(type: TemplateType, native: Document, draft: Document, approved: Document, bindings: Record<string, string>) {
  const document = publicTemplate(type, { ...native, ...draft }), hidden = new Set<string>();
  function portableIdentity(value: unknown, before: unknown, field: string) {
    const matches = Object.entries(bindings).filter(([, localId]) => localId === value);
    if (matches.length === 1) {
      const reference = matches[0][0];
      return typeof before === 'string' && identityMarketId(before) === reference ? before : reference.split('/')[1];
    }
    hidden.add(field);
    return hiddenText;
  }
  if (type === 'secretary_template') document.identity = portableIdentity(native.identity, approved.identity, 'identity');
  if (type === 'group_template' && Array.isArray(document.members)) {
    const prior = new Map((Array.isArray(approved.members) ? approved.members : []).map((row: Document) => [row.id, row.identity]));
    document.members = document.members.map((member: Document) => {
      const before = prior.get(member.id);
      if (before === undefined && member.identity === undefined) return member;
      return { ...member, identity: portableIdentity(member.identity, before, 'members') };
    });
  }
  return { document, hidden };
}

function bindIdentity(value: unknown, bindings: Record<string, string>) {
  const localId = typeof value === 'string' && bindings[identityMarketId(value)];
  if (!localId) throw error('TEMPLATE_BINDING_REVIEW_REQUIRED', '新版身份需要显式绑定。请选择已绑定身份或另装副本。');
  return localId;
}

function checkLead(doc: Document) {
  if (!Array.isArray(doc.members) || !doc.members.some(member => member?.id === doc.leadMemberId)) {
    throw error('TEMPLATE_LEAD_REQUIRED', '项目组领队必须仍在所选成员列表中。');
  }
}

export class MarketTemplates {
  private readonly key = randomBytes(32);
  private readonly receipts: string;
  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'resolve' | 'templateBase'>,
    private readonly host: PluginHostBridge) { this.receipts = receiptPath(home); }

  private sign(scope: unknown) { return createHmac('sha256', this.key).update(fingerprint(scope)).digest('hex'); }

  async list(resourceType?: TemplateType, marketId?: string) {
    const state = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(state.templateInstances).filter(row => (!resourceType || row.resourceType === resourceType) && (!marketId || row.marketId === marketId))
      .map(({ bindings: _bindings, ...copy }) => copy).sort((a, b) => a.localId.localeCompare(b.localId));
  }

  async publicationSource(copy: TemplateCopy) {
    const local = await this.local(copy);
    return Object.fromEntries(templateFields[local.type].flatMap(field => {
      const value = templateValue(local.document, field);
      return value !== null && !local.hidden.has(field) && validTemplateField(local.type, field, value, local.dependencies)
        ? [[field, value]] : [];
    }));
  }

  private async local(input: TemplateCopy) {
    const copy = { resourceType: input.resourceType, localId: checkId(input.localId) };
    const { resourceType: type, localId } = copy;
    const key = templateReceiptKey(type, localId), path = templateDraftPath(this.home, type, localId);
    const [receipt, snapshot, native] = await Promise.all([resourceSnapshot(this.home, this.receipts), resourceSnapshot(this.home, path),
      nativeTemplateSnapshot(this.home, this.host, copy)]);
    if (!native) throw error('TEMPLATE_INSTANCE_NOT_FOUND', '未找到所选模板副本。');
    if (snapshot && snapshot.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '公开模板须为普通文件。');
    const state = receiptState(receipt), instance = state.templateInstances[key];
    if (!instance) throw noBase();
    const base = await this.catalog.templateBase({ id: instance.marketId, ...instance.base }, type).catch(() => { throw noBase(); });
    const archived = templateSource(base, type), approved = publicTemplate(type, archived);
    const draft = templateDraft(type, snapshot ? object(JSON.parse(snapshot.bytes.toString('utf8')), '公开模板') : archived);
    const bindings = bindingsFor(state, instance, base);
    const { document, hidden } = localTemplate(type, native.document, draft, approved, bindings);
    const revision = fingerprint([fileFingerprint(snapshot), fileFingerprint(receipt), native.revision]);
    const dependencies = new Set(base.manifest.dependencies.identity_templates ?? []);
    return { copy, type, key, path, receipt, snapshot, native, instance, state, base, approved, draft, bindings, document, hidden, revision, dependencies };
  }

  private async unchanged(local: Awaited<ReturnType<MarketTemplates['local']>>) {
    const [snapshot, receipt, native] = await Promise.all([resourceSnapshot(this.home, local.path), resourceSnapshot(this.home, this.receipts),
      nativeTemplateSnapshot(this.home, this.host, local.copy)]);
    if (local.revision !== fingerprint([fileFingerprint(snapshot), fileFingerprint(receipt), native?.revision])) throw stale();
  }

  private visible(field: string, value: McpValue, hidden = false) { return hidden || !publicTemplateField(field, value) ? hiddenText : value; }

  private async mergePlan(request: TemplateMergeRequest) {
    const { target } = request, local = await this.local(request), row = local.instance;
    if (target.id !== row.marketId || compareVersion(target.version, row.base.version) <= 0) {
      throw error('TEMPLATE_UPGRADE_REQUIRED', '请选择同一模板的更高封存版本。');
    }
    const candidate = (await this.catalog.resolve(target)).packages.at(-1);
    if (!candidate || candidate.id !== target.id || candidate.version !== target.version || candidate.commit_sha !== target.commit ||
      candidate.manifest.type !== local.type) throw error('PIN_MISMATCH', '模板与指定的封存版本不匹配。');
    if (!isDeepStrictEqual(local.base.dependency_lock, candidate.dependency_lock)) {
      throw error('TEMPLATE_BINDING_REVIEW_REQUIRED', '新版的锁定依赖发生变化。请通过安装预览另装副本并复核绑定。');
    }
    const source = templateSource(candidate, local.type);
    if (local.type === 'provider_preset' && (source.tiers !== undefined || templateSource(local.base, local.type).tiers !== undefined)) {
      throw error('TEMPLATE_BINDING_REVIEW_REQUIRED', '模型组预设请通过安装预览另装，并逐项复核本机网关绑定。');
    }
    const upstream = publicTemplate(local.type, source);
    let modified = false;
    const fields = templateFields[local.type].flatMap(field => {
      const base = templateValue(local.approved, field), current = templateValue(local.document, field), next = templateValue(upstream, field);
      const edited = !isDeepStrictEqual(base, current);
      modified ||= edited;
      if (isDeepStrictEqual(current, next)) return [];
      const kind = !edited ? 'upstream' : isDeepStrictEqual(base, next) ? 'local' : 'conflict';
      return [{ id: fingerprint([field]), path: [field], base, local: current, upstream: next, kind }] satisfies TemplateMergePreview['fields'];
    });
    const preview: TemplateMergePreview = { localId: local.copy.localId, base: row.base, target, status: modified ? 'three-way' : 'fast-forward',
      previewId: this.sign(['merge', local.copy, target, candidate.content_sha256, local.revision, fields]),
      fields: fields.map(row => {
        const [field] = row.path;
        return { ...row, base: this.visible(field, row.base), local: this.visible(field, row.local, local.hidden.has(field)),
          upstream: this.visible(field, row.upstream) };
      }) };
    return { local, candidate, preview, fields };
  }

  async mergePreview(request: TemplateMergeRequest) { return (await this.mergePlan(request)).preview; }

  private async writeNative(local: Awaited<ReturnType<MarketTemplates['local']>>, patch: Record<string, McpValue>, tx: MarketInstallTransaction) {
    const id = local.copy.localId, expectedRevision = local.native.revision;
    if (!Object.keys(patch).length) return;
    if (local.type === 'secretary_template') {
      if (Object.hasOwn(patch, 'identity')) patch.identity = bindIdentity(patch.identity, local.bindings);
      const applied = await callWritten<{ revision: string; previous: Document }>(this.host, 'market.secretaries.update', { id, expectedRevision, patch });
      tx.defer(() => callWritten(this.host, 'market.secretaries.update', { id, expectedRevision: applied.revision, patch: applied.previous }));
      return;
    }
    const group = { ...local.native.document };
    for (const [field, value] of Object.entries(patch)) assignTemplateValue(group, field, value);
    if (Array.isArray(patch.members)) {
      const prior = new Map((local.native.document.members as Document[]).map(row => [row.id, row]));
      group.members = patch.members.map(raw => {
        const member = object(raw, '项目组成员'), { harness: _harness, ...previous } = prior.get(member.id) ?? {};
        return { ...previous, ...member, identity: bindIdentity(member.identity, local.bindings) };
      });
    }
    checkLead(group);
    const applied = await callWritten<{ revision: string; previous: unknown }>(this.host, 'market.templates.save',
      { id, group, description: group.description, expectedRevision });
    tx.defer(() => callWritten(this.host, 'market.templates.rollback', { id, expectedRevision: applied.revision, previous: applied.previous }));
  }

  async mergeApply(request: TemplateMergeApply) {
    const { local, candidate, fields, preview } = await this.mergePlan(request);
    if (request.previewId !== preview.previewId) throw stale();
    const choices = request.choices ?? {};
    if (Object.keys(choices).some(id => !fields.some(field => field.id === id)) || fields.some(field => field.kind === 'conflict' && !choices[field.id])) {
      throw error('TEMPLATE_CHOICE_REQUIRED', '请逐项选择保留本机或采用上游。');
    }
    const draft = { ...local.draft }, patch: Record<string, McpValue> = {};
    for (const row of fields) {
      const choice = choices[row.id], [field] = row.path;
      if (choice !== 'use-upstream' && (choice || row.kind !== 'upstream')) continue;
      if (!validTemplateField(local.type, field, row.upstream, local.dependencies)) throw error('INVALID_TEMPLATE_FIELD', `封存字段 ${field} 无效。`);
      if (templateDraftFields[local.type].includes(field)) assignTemplateValue(draft, field, row.upstream);
      else patch[field] = row.upstream;
    }
    await this.unchanged(local);
    const instance = { ...templateReceipt(candidate, local.type, local.copy.localId, local.bindings), updatedAt: new Date().toISOString() };
    const state = { ...local.state, templateInstances: { ...local.state.templateInstances, [local.key]: instance } };
    const saved = state.packages[instance.marketId];
    if (saved?.targets.some(ref => ref.kind === templateTargets[local.type] && ref.id === instance.localId)) {
      state.packages = { ...state.packages, [instance.marketId]: { ...saved, ...instance.base } };
    }
    const tx = new MarketInstallTransaction(this.home);
    try {
      await this.writeNative(local, patch, tx);
      if (!local.snapshot || !isDeepStrictEqual(draft, local.draft)) await tx.write(local.path, local.snapshot, jsonFile(draft));
      await tx.write(this.receipts, local.receipt, jsonFile(state));
      await tx.cleanup();
      const { bindings: _bindings, ...result } = instance;
      return { instance: result };
    } catch (cause) {
      await tx.rollback();
      if (isVortexError(cause) && cause.code === 'CONFLICT') throw stale();
      throw cause;
    }
  }

  private async contributionPlan(copy: TemplateCopy) {
    const local = await this.local(copy);
    const changes = templateFields[local.type].flatMap(field => {
      const before = templateValue(local.approved, field), after = templateValue(local.document, field);
      return isDeepStrictEqual(before, after) ? [] : [{ path: [field], before, after }] satisfies TemplateFieldChange[];
    });
    const preview: TemplateContributionPreview = { localId: copy.localId, previewId: this.sign(['contribution', copy, local.revision, changes]),
      changes: changes.map(change => {
        const [field] = change.path;
        const hidden = local.hidden.has(field);
        return { path: change.path, id: fingerprint(change.path), before: this.visible(field, change.before), after: this.visible(field, change.after, hidden),
          selectable: !hidden && publicTemplateField(field, change.before) && validTemplateField(local.type, field, change.after, local.dependencies) };
      }) };
    return { local, preview, changes };
  }

  async contributionPreview(copy: TemplateCopy) { return (await this.contributionPlan(copy)).preview; }

  async contributionExport(copy: TemplateCopy, previewId: string, selected: string[]): Promise<TemplateContribution> {
    const { local, preview, changes } = await this.contributionPlan(copy);
    if (previewId !== preview.previewId) throw stale();
    const allowed = new Set(preview.changes.filter(change => change.selectable).map(change => change.id)), chosen = new Set(selected);
    if (!chosen.size || selected.some(id => !allowed.has(id))) throw error('TEMPLATE_EXPORT_UNSAFE', '请选择可公开的改动。');
    const exported = changes.filter(change => chosen.has(fingerprint(change.path)));
    if (local.type === 'group_template' && exported.some(change => change.path[0] === 'members' || change.path[0] === 'leadMemberId')) {
      const proposed = { ...local.approved };
      for (const change of exported) assignTemplateValue(proposed, change.path[0], change.after);
      checkLead(proposed);
    }
    await this.unchanged(local);
    return { schema: 'shiko-template-contribution-v1', resource_type: local.type, market_id: local.instance.marketId,
      local_id: local.copy.localId, base: local.instance.base, changes: exported };
  }

  async draftPreview(copy: TemplateCopy) {
    const local = await this.local(copy);
    return { previewId: this.sign(['draft', copy, local.revision]), fields: templateDraftFields[local.type],
      document: Object.fromEntries(Object.entries(local.draft).filter(([field, value]) => validTemplateField(local.type, field, value as McpValue, local.dependencies))) };
  }

  async draftSave(copy: TemplateCopy, previewId: string, document: Document) {
    const local = await this.local(copy);
    if (previewId !== this.sign(['draft', copy, local.revision])) throw stale();
    validateTemplateDraft(local.type, document);
    await this.unchanged(local);
    const tx = new MarketInstallTransaction(this.home);
    try {
      await tx.write(local.path, local.snapshot, jsonFile(document));
      await tx.cleanup();
      return { saved: true };
    } catch (cause) { await tx.rollback(); throw cause; }
  }
}
