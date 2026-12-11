import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isVortexError, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, directories, object, validateGroup, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { compareVersion, hash } from '@shiko-ai/system-shared';
import { MarketInstallError, MarketInstallTransaction, fileFingerprint, fingerprint, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import { error } from '@shiko-ai/system-shared';
import type { McpValue } from '@shiko-ai/system-shared';
import { receiptPath, receiptState, templateReceipt, type Installations } from '@shiko-ai/system-shared';
import { applyGroupMembers, assignTemplateValue, mergeGroupMembers, nativeTemplateSnapshot, publicTemplate, publicTemplateField, templateDifference, templateDraft, templateDraftPath,
  templateSource, templateValue, validTemplateField, validateTemplateDraft } from '@shiko-ai/system-shared';
import { templateDraftFields, templateFields, templateReceiptKey, templateTargets, type TemplateContribution,
  type TemplateContributionPreview, type TemplateCopy, type TemplateFieldChange, type TemplateInstanceReceipt,
  type TemplateMergeApply, type TemplateMergePreview, type TemplateMergeRequest, type TemplateMergeResult, type TemplateType } from '@shiko-ai/system-shared';
import { checkTemplateFallbacks, cleanRemovedSeats, containsPrivateTemplateRef, expandedToolScopes, marketReferences, mergeNativeMembers, nativeTemplateBindings,
  portableLocalTemplate, secretaryTemplateCompatibility } from './market-template-bindings.js';
import { MarketUpgradeDependencies, dependencyBindings, dependencyOption, identityRequirements } from './market-upgrade-dependencies.js';
import type { MarketSupplyRefresher } from './market-supply-refresh.js';

type Snapshot = { revision: string; document: Document };
type SecretaryUpdate = { committed?: boolean; warning?: string | { code: string } };
const stale = () => error('LOCAL_RESOURCE_CHANGED', '本机副本或安装记录在预览后发生变化，请重新预览。');
const noBase = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对该模板副本的封存基线。');
const hiddenText = '本机值已隐藏';
const callWritten = <T>(host: PluginHostBridge, method: string, input: Document) => host.callCapability<T>('groups', method, input);
export { nativeTemplateSnapshot };

function bindingsFor(state: Installations, row: TemplateInstanceReceipt, base: VerifiedMarketPackage) {
  const bindings = dependencyBindings(state, base, row.bindings);
  for (const dependency of base.dependency_lock) {
    if (bindings[dependency.id]) continue;
    const matches = Object.values(state.identityInstances).filter(copy => copy.marketId === dependency.id && copy.base.version === dependency.version &&
      copy.base.commit === dependency.commit_sha && copy.base.content_sha256 === dependency.content_sha256);
    if (matches.length === 1) bindings[dependency.id] = matches[0].localId;
  }
  return bindings;
}

const identityDependencies = (release: VerifiedMarketPackage) => new Set([
  ...(release.manifest.dependencies.identity_templates ?? []),
  ...release.dependency_lock.filter(row => row.id.startsWith('identity-templates/')).map(row => row.id),
]);
const secretaryNativeFields = ['name', 'identity', 'bio', 'tags', 'soul', 'fallbackIdentities', 'dispatchOnly'] as const;

export class MarketTemplates {
  private readonly key = randomBytes(32);
  private readonly receipts: string;
  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'resolve' | 'templateBase'> & Partial<Pick<MarketCatalog, 'mcpBase'>>,
    private readonly host: PluginHostBridge, private readonly refresher?: Pick<MarketSupplyRefresher, 'refreshInventory'>) { this.receipts = receiptPath(home); }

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
      return value !== null && !containsPrivateTemplateRef(value) && validTemplateField(local.type, field, value, local.dependencies)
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
    const document = portableLocalTemplate(type, { ...native.document, ...draft }, approved, bindings);
    const revision = fingerprint([fileFingerprint(snapshot), fileFingerprint(receipt), native.revision]);
    const dependencies = identityDependencies(base);
    return { copy, type, key, path, receipt, snapshot, native, instance, state, base, approved, draft, bindings, document, revision, dependencies };
  }

  private async unchanged(local: Awaited<ReturnType<MarketTemplates['local']>>) {
    const [snapshot, receipt, native] = await Promise.all([resourceSnapshot(this.home, local.path), resourceSnapshot(this.home, this.receipts),
      nativeTemplateSnapshot(this.home, this.host, local.copy)]);
    if (local.revision !== fingerprint([fileFingerprint(snapshot), fileFingerprint(receipt), native?.revision])) throw stale();
  }

  private visible(field: string, value: McpValue) {
    return containsPrivateTemplateRef(value) || !publicTemplateField(field, value) ? hiddenText : value;
  }

  private async mergePlan(request: TemplateMergeRequest) {
    if (request.resourceType === 'provider_preset') {
      throw error('PROVIDER_PRESET_LOCAL_OWNED', '已安装的供应商属于本机供给。请前往「万径通AI」调整配置，或使用新 ID 另装新版。');
    }
    const { target } = request, local = await this.local(request), row = local.instance;
    if (target.id !== row.marketId || compareVersion(target.version, row.base.version) <= 0) {
      throw error('TEMPLATE_UPGRADE_REQUIRED', '请选择同一模板的更高封存版本。');
    }
    const { packages } = await this.catalog.resolve(target), candidate = packages.at(-1);
    if (!candidate || candidate.id !== target.id || candidate.version !== target.version || candidate.commit_sha !== target.commit ||
      candidate.manifest.type !== local.type) throw error('PIN_MISMATCH', '模板与指定的封存版本不匹配。');
    const { type } = local, upstream = publicTemplate(type, templateSource(candidate, type));
    const fields = templateFields[type].flatMap(field => field === 'members'
      ? mergeGroupMembers(local.approved.members, local.document.members, upstream.members)
      : templateDifference([field], templateValue(local.approved, field), templateValue(local.document, field), templateValue(upstream, field)));
    const openChoices = Object.keys(request.choices ?? {}).some(id => !fields.some(field => field.id === id))
      || fields.some(field => field.kind === 'conflict' && !dependencyOption(request.choices, field.id));
    const chosen = fields.filter(row =>
      (dependencyOption(request.choices, row.id) ?? (row.kind === 'upstream' ? 'use-upstream' : 'keep-local')) === 'use-upstream');
    const next = { ...local.document }, invalidFields = new Set<string>();
    const dependencies = identityDependencies(candidate);
    for (const { path: [field] } of chosen) {
      if (!validTemplateField(type, field, templateValue(upstream, field), dependencies)) invalidFields.add(field);
    }
    for (const row of chosen) {
      const [field] = row.path;
      if (field !== 'members' && !invalidFields.has(field)) assignTemplateValue(next, field, row.upstream);
    }
    if (type === 'group_template' && !invalidFields.has('members')) {
      next.members = applyGroupMembers(local.document.members, upstream.members, chosen.filter(row => row.path[0] === 'members'));
    }
    const oldReferences = marketReferences(type, local.document), nextRefs = marketReferences(type, next);
    const priorIds = new Set(oldReferences.map(ref => ref.marketId));
    const supplyPackages = packages.filter(pkg => pkg.manifest.type === 'identity_template' &&
      nextRefs.some(ref => ref.marketId === pkg.id && (!priorIds.has(pkg.id) || dependencyOption(request.dependencyOptions, pkg.id))));
    const protocols = supplyPackages.flatMap(pkg => identityRequirements(pkg).requiredProtocol ?? []);
    const inventory = supplyPackages.length ? await this.refresher?.refreshInventory({ forceRefresh: request.forceRefresh, requiredProtocols: protocols }) : undefined;
    const deps = new MarketUpgradeDependencies(this.home, local.state, packages, candidate, inventory, request.dependencyOptions, request.confirmations,
      value => this.sign([local.copy, value]), this.catalog.mcpBase?.bind(this.catalog));
    for (const field of invalidFields) deps.issue('INVALID_TEMPLATE_FIELD', `封存字段 ${field} 无效。`, candidate.id, { field });
    const bindings: Record<string, string> = {};
    for (const ref of nextRefs) {
      const { kind, marketId, label } = ref;
      const binding = local.bindings[marketId];
      const added = !priorIds.has(marketId);
      const resolved = kind === 'combination' || candidate.dependency_lock.some(dep => dep.id === marketId)
        ? await deps.resolve({ kind, marketId, owner: candidate, binding, added, label })
        : !added && binding ? await deps.retain(kind, marketId, binding) : undefined;
      if (resolved) bindings[marketId] = resolved;
      else if (added && kind !== 'combination' && !candidate.dependency_lock.some(dep => dep.id === marketId)) {
        deps.issue('DEPENDENCY_NOT_LOCKED', `缺少 ${marketId} 的已校验锁定版本。`, marketId, { id: marketId });
      }
    }
    for (const { kind, marketId } of oldReferences) if (!nextRefs.some(ref => ref.marketId === marketId)) {
      deps.remove(kind, marketId, local.base.dependency_lock.find(dep => dep.id === marketId)?.version);
    }
    await deps.checkCombinations();
    if (type === 'group_template') {
      const expanded = expandedToolScopes(local.document, next).filter(row => bindings[row.id]);
      if (expanded.length) {
        const tools = expanded.map(row => row.id), seats = [...new Set(expanded.flatMap(row => row.seats))];
        const evidence = expanded.map(row => deps.bindingEvidence(row.kind, bindings[row.id]));
        deps.review('tools', '确认扩大工具挂载范围', `${tools.join(', ')} · ${seats.join(', ')}`,
          ['tool-scope', expanded, evidence], { code: 'TOOL_SCOPE_EXPANDED', params: { tools, seats } });
      }
    }
    const draft = templateDraft(type, next), native = nativeTemplateBindings(type, next, bindings);
    const id = local.copy.localId, expectedRevision = local.native.revision;
    let writeNative: (() => Promise<TemplateMergeResult['warning']>) | undefined, nativeDecision: Document | undefined;
    try {
      if (type === 'group_template') {
        const current = local.native.document;
        const group = { ...current, ...native };
        for (const field of templateFields.group_template) {
          if (!Object.hasOwn(native, field) && !templateDraftFields.group_template.includes(field)) delete group[field];
        }
        group.members = mergeNativeMembers(native.members as Document[], current.members as Document[]);
        cleanRemovedSeats(group);
        checkTemplateFallbacks(group.members as Document[]);
        validateGroup(group);
        if (!isDeepStrictEqual(group, current)) {
          const { current: snapshot } = await callWritten<{ current: Snapshot | null }>(this.host,
            'market.templates.inspect', { id, group, description: group.description });
          if (snapshot?.revision !== expectedRevision) throw stale();
          const { updatedAt: _updatedAt, ...decision } = group;
          nativeDecision = decision;
          writeNative = async () => {
            await callWritten(this.host, 'market.templates.save', { id, group, description: group.description, expectedRevision });
            return undefined;
          };
        }
      } else {
        const current = local.native.document;
        if (native.identity === undefined && current.identity !== undefined) native.identity = current.identity;
        checkTemplateFallbacks([native]);
        const patch = Object.fromEntries(secretaryNativeFields.flatMap(field =>
          isDeepStrictEqual(native[field], current[field]) ? [] : [[field, native[field] ?? null]]));
        if (patch.identity !== undefined) {
          if (current.harness && !current.identity) throw error('SECRETARY_LOCAL_HARNESS_BOUND', '秘书仍绑定本机引擎。请选择保留原绑定，或先在「如AI所书」改绑身份。');
          deps.review('auth', '确认更换秘书主身份', String(patch.identity), ['secretary-identity', id, expectedRevision, patch.identity],
            { code: 'SECRETARY_IDENTITY_REBIND', params: { identityId: String(patch.identity) } });
        }
        if (Object.keys(patch).length) {
          nativeDecision = patch;
          writeNative = async () => {
            const result = await callWritten<SecretaryUpdate>(this.host, 'market.secretaries.update', { id, expectedRevision, patch }).catch(cause => {
              throw secretaryTemplateCompatibility(cause) ?? cause;
            });
            if (result.committed === false) throw error('SECRETARY_UPDATE_NOT_COMMITTED', '秘书模板没有保存。请重新预览后重试。');
            const code = typeof result.warning === 'string' ? result.warning : result.warning?.code;
            return result.committed && code ? { code } : undefined;
          };
        }
      }
    } catch (e) {
      if (e instanceof MarketInstallError && e.code === 'LOCAL_RESOURCE_CHANGED') throw e;
      deps.issue(e instanceof MarketInstallError ? e.code : 'INVALID_TEMPLATE_FIELD',
        e instanceof MarketInstallError ? e.message : '合并后的模板未通过本机结构校验。');
    }
    const preview: TemplateMergePreview = { localId: id, base: row.base, target,
      status: isDeepStrictEqual(local.approved, local.document) ? 'fast-forward' : 'three-way',
      previewId: this.sign(['merge', local.copy, target, candidate.content_sha256, local.revision, nativeDecision, bindings, draft, deps.decision()]),
      fields: fields.map(row => {
        const [field] = row.path;
        return { ...row, base: this.visible(field, row.base), local: this.visible(field, row.local), upstream: this.visible(field, row.upstream) };
      }),
      ready: !openChoices && deps.ready, reviews: deps.reviews, issues: deps.issues, dependencyDeltas: deps.deltas, supplyRefresh: inventory?.summary };
    return { local, candidate, preview, deps, bindings, draft, writeNative, openChoices };
  }

  async mergePreview(request: TemplateMergeRequest) { return (await this.mergePlan(request)).preview; }

  async mergeApply(request: TemplateMergeApply): Promise<TemplateMergeResult> {
    const { local, candidate, preview, deps, bindings, draft, writeNative, openChoices } = await this.mergePlan({ ...request, forceRefresh: false });
    if (request.previewId !== preview.previewId) throw stale();
    if (openChoices) throw error('TEMPLATE_CHOICE_REQUIRED', '请逐项选择保留本机或采用上游。');
    if (!preview.ready) throw error(preview.issues[0]?.code ?? 'CONFIRMATION_REQUIRED', preview.issues[0]?.message ?? '请处理待确认的模板依赖。');
    await this.unchanged(local);
    const instance = { ...templateReceipt(candidate, local.type, local.copy.localId, bindings), updatedAt: new Date().toISOString() };
    const { state } = deps;
    state.templateInstances[local.key] = instance;
    const saved = state.packages[instance.marketId];
    if (saved?.targets.some(ref => ref.kind === templateTargets[local.type] && ref.id === instance.localId)) {
      state.packages = { ...state.packages, [instance.marketId]: { ...saved, ...instance.base } };
    }
    const tx = new MarketInstallTransaction(this.home);
    try {
      await deps.apply(tx);
      if (!local.snapshot || !isDeepStrictEqual(draft, local.draft)) await tx.write(local.path, local.snapshot, jsonFile(draft));
      await tx.write(this.receipts, local.receipt, jsonFile(state));
      const warning = await writeNative?.();
      await tx.cleanup();
      const { bindings: _bindings, ...result } = instance;
      return { instance: result, ...(warning && { warning }) };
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
        return { path: change.path, id: fingerprint(change.path), before: this.visible(field, change.before), after: this.visible(field, change.after),
          selectable: !containsPrivateTemplateRef(change.after) && publicTemplateField(field, change.before)
            && validTemplateField(local.type, field, change.after, local.dependencies) };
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
    if (local.type !== 'provider_preset') {
      const proposed = { ...local.approved };
      for (const change of exported) assignTemplateValue(proposed, change.path[0], change.after);
      if (local.type === 'group_template') cleanRemovedSeats(proposed);
      checkTemplateFallbacks(local.type === 'group_template' ? proposed.members as Document[] : [proposed]);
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
