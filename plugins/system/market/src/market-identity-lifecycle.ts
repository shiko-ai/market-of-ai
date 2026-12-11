import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkId, directories, object, parseJson, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog } from './market-catalog.js';
import { compareVersion } from '@shiko-ai/system-shared';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import { identityPublicFields, type IdentityContribution, type IdentityContributionPreview, type IdentityFieldChange,
  type IdentityFieldValue, type IdentityInstanceReceipt, type IdentityMergeApply, type IdentityMergePreview,
  type IdentityMergeRequest, type IdentityPublicField } from '@shiko-ai/system-shared';
import { MarketInstallTransaction, fileFingerprint, fingerprint, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import { error, packageDocument, text } from '@shiko-ai/system-shared';
import { identityReceipt, receiptPath, receiptState } from '@shiko-ai/system-shared';
import { evaluateIdentitySupply, supplyDecision, supplyModel, supplyReady, supplySelection } from './market-supply-match.js';
import { emptySupplyInventory } from './market-supply-refresh.js';
import type { MarketSupplyRefresher } from './market-supply-refresh.js';
import { MarketUpgradeDependencies, applySupplyBinding, dependencyBindings, dependencyId, dependencyOption, identityRequirements, toolRefs } from './market-upgrade-dependencies.js';

const stale = () => error('LOCAL_RESOURCE_CHANGED', '本机身份或安装记录在预览后发生变化，请重新预览。');
const unavailable = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对所选身份副本的封存基线。请联网重试或另装一个副本。');
const labels = (field: IdentityPublicField) => field === 'categories' || field === 'tags';

function fieldValue(doc: Document, field: IdentityPublicField): IdentityFieldValue {
  const value = doc[field];
  if (value === undefined || value === null) return null;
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
type MergeField = IdentityMergePreview['fields'][number];
const useUpstream = (row: MergeField, choices: IdentityMergeRequest['choices']) =>
  (dependencyOption(choices, row.id) ?? (row.kind === 'upstream' ? 'use-upstream' : 'keep-local')) === 'use-upstream';

export class MarketIdentities {
  private readonly key = randomBytes(32);
  private readonly receipts: string;

  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'resolve' | 'identityBase'> & Partial<Pick<MarketCatalog, 'mcpBase'>>,
    private readonly refresher?: Pick<MarketSupplyRefresher, 'refreshInventory'>) {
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

  private async mergePlan(request: IdentityMergeRequest) {
    const { localId, target, choices, dependencyOptions, supplyChoice, confirmations, forceRefresh } = request;
    const local = await this.local(localId), row = local.instance;
    if (target.id !== row.marketId || compareVersion(target.version, row.base.version) <= 0) {
      throw error('IDENTITY_UPGRADE_REQUIRED', '请选择同一身份模板的更高封存版本。');
    }
    const [approved, { packages }] = await Promise.all([this.historical(row), this.catalog.resolve(target)]);
    const candidate = packages.at(-1);
    if (!candidate || candidate.id !== target.id || candidate.version !== target.version || candidate.commit_sha !== target.commit ||
      candidate.manifest.type !== 'identity_template') throw error('PIN_MISMATCH', '身份模板与指定的封存版本不匹配。');
    const base = packageDocument(approved, approved.manifest, 'identity');
    const upstream = packageDocument(candidate, candidate.manifest, 'identity');
    let modified = false;
    const mergeFields: MergeField[] = [];
    const compare = (field: MergeField['path'][0], before: MergeField['base'], current: MergeField['local'], next: MergeField['upstream']) => {
      const locallyEdited = !isDeepStrictEqual(before, current);
      modified ||= locallyEdited;
      if (isDeepStrictEqual(current, next)) return;
      const kind = !locallyEdited ? 'upstream' : isDeepStrictEqual(before, next) ? 'local' : 'conflict';
      mergeFields.push({ id: fingerprint([field]), path: [field], base: before, local: current, upstream: next, kind });
    };
    for (const field of identityPublicFields) {
      compare(field, comparable(fieldValue(base, field)), comparable(fieldValue(local.document, field)), comparable(fieldValue(upstream, field)));
    }
    const bindings = dependencyBindings(local.state, approved, row.bindings);
    const oldTools = toolRefs(base.tools, true), upstreamTools = toolRefs(upstream.tools, true);
    const localTools = toolRefs(local.document.tools, false).map(tool => {
      const match = oldTools.find(prior => prior.kind === tool.kind && (bindings[prior.id] ?? prior.id.split('/').at(-1)) === tool.id);
      if (match) bindings[match.id] = tool.id;
      return match ? { ...tool, id: match.id } : tool.kind === 'combination' ? { ...tool, id: dependencyId(tool.kind, tool.id) } : tool;
    });
    compare('tools', oldTools, localTools, upstreamTools);
    const document = { ...local.document };
    const requirements = identityRequirements(candidate);
    const inventory = await this.refresher?.refreshInventory({ forceRefresh,
      requiredProtocols: requirements.requiredProtocol ? [requirements.requiredProtocol] : undefined }) ?? emptySupplyInventory();
    const sign = (value: unknown) => this.sign([localId, value]);
    const deps = new MarketUpgradeDependencies(this.home, local.state, packages, candidate, inventory, dependencyOptions, confirmations, sign,
      this.catalog.mcpBase?.bind(this.catalog));
    const modelField = mergeFields.find(field => field.path[0] === 'model');
    const keepLocalModel = supplyChoice?.keepLocalModel || !!modelField && dependencyOption(choices, modelField.id) === 'keep-local';
    const openChoices = Object.keys(choices ?? {}).some(id => !mergeFields.some(field => field.id === id))
      || mergeFields.some(field => field.kind === 'conflict' && !dependencyOption(choices, field.id)
        && !(keepLocalModel && field.path[0] === 'model'));
    for (const field of mergeFields) {
      const [key] = field.path;
      if (!useUpstream(field, choices) || key === 'tools' || keepLocalModel && key === 'model') continue;
      if (field.upstream === null) delete document[key];
      else if (publicValue(field.upstream as IdentityFieldValue)) document[key] = field.upstream;
      else deps.issue('INVALID_IDENTITY_FIELD', `上游字段 ${key} 含有不能公开的值。`, candidate.id, { field: key });
    }
    const toolsRow = mergeFields.find(field => field.path[0] === 'tools');
    const selectedTools = toolsRow && useUpstream(toolsRow, choices) ? upstreamTools : localTools;
    const mappedTools: typeof localTools = [], nextBindings: Record<string, string> = {};
    for (const tool of selectedTools) {
      const previous = localTools.some(ref => ref.kind === tool.kind && ref.id === tool.id);
      const inLock = candidate.dependency_lock.some(dep => dep.id === tool.id);
      const combination = tool.kind === 'combination' && tool.id.startsWith('combinations/');
      const localTool = inLock || combination
        ? await deps.resolve({ kind: tool.kind, marketId: tool.id, owner: candidate, binding: bindings[tool.id], added: !previous })
        : previous ? await deps.retain(tool.kind, tool.id, bindings[tool.id] ?? tool.id.split('/').at(-1)!) : undefined;
      if (!localTool || localTool.includes('/')) {
        if (!previous && !inLock && !combination) deps.issue('DEPENDENCY_NOT_LOCKED', `缺少 ${tool.id} 的已校验锁定版本。`, tool.id, { id: tool.id });
        continue;
      }
      mappedTools.push({ ...tool, id: localTool });
      if (localTool !== tool.id) nextBindings[tool.id] = localTool;
    }
    for (const tool of oldTools) if (!selectedTools.some(ref => ref.id === tool.id && ref.kind === tool.kind)) {
      deps.remove(tool.kind, tool.id, approved.dependency_lock.find(dep => dep.id === tool.id)?.version);
    }
    await deps.checkCombinations();
    if (toolsRow || document.tools !== undefined) document.tools = mappedTools;
    const currentBinding = { harnessId: text(local.document.harness), gatewayId: text(local.document.gateway), accountId: text(local.document.accountId) };
    const targetModel = text(document.model), targetReasoningEffort = text(document.reasoningEffort);
    const unchangedModelAndRequirements = targetModel === text(local.document.model) && targetReasoningEffort === text(local.document.reasoningEffort)
      && isDeepStrictEqual(requirements, identityRequirements(approved))
      && isDeepStrictEqual(candidate.manifest.gateway_requirements, approved.manifest.gateway_requirements)
      && isDeepStrictEqual(candidate.manifest.model_tier_binding, approved.manifest.model_tier_binding);
    const supplyPlan = evaluateIdentitySupply({ mode: 'upgrade', subjectId: localId, targetCommit: target.commit, ...requirements,
      currentBinding, targetModel: targetModel && publicValue(targetModel) ? targetModel : undefined,
      targetReasoningEffort: targetReasoningEffort && publicValue(targetReasoningEffort) ? targetReasoningEffort : undefined,
      userChoice: keepLocalModel ? { ...supplyChoice, keepLocalModel: true } : supplyChoice,
      confirmations, unchangedModelAndRequirements, requiresSkills: mappedTools.some(tool => tool.kind === 'skill'),
      requiresMcp: mappedTools.some(tool => tool.kind === 'mcp') }, inventory, sign);
    const selected = supplySelection(supplyPlan);
    if (supplyPlan.status === 'no-supply') deps.issue(supplyPlan.guardCode ?? 'SUPPLY_REQUIRED', supplyPlan.summaryMessage);
    if (selected && !supplyPlan.keepLocalModelSelected && selected.verdict !== 'unsupported') {
      const changed = selected.harnessId !== currentBinding.harnessId || selected.gatewayId !== currentBinding.gatewayId
        || selected.accountId !== currentBinding.accountId;
      if (changed) applySupplyBinding(document, selected);
      if (targetModel && supplyModel(supplyPlan) && (!unchangedModelAndRequirements || changed)) document.model = supplyModel(supplyPlan);
      if (changed && selected.confirmationId) {
        const value = selected.gatewayName ?? selected.accountLabel ?? selected.harnessName;
        deps.reviews.push({ confirmationId: selected.confirmationId, confirmed: selected.confirmed,
          packageId: candidate.id, kind: selected.harnessId !== currentBinding.harnessId ? 'engine' : 'auth',
          label: '确认身份供给绑定', value, detail: { code: 'SUPPLY_BINDING_CONFIRM', params: { name: value } } });
      }
    }
    if (toolsRow) {
      const current = inventory.harnesses.harnesses.find(harness => harness.id === document.harness);
      const caps = inventory.harnesses.adapters?.find(adapter => adapter.targetId === current?.targetId)?.capabilities;
      if (caps?.skills === false && mappedTools.some(tool => tool.kind === 'skill')) deps.issue('SKILL_UNSUPPORTED', '所选引擎不支持 Skill。');
      if (caps?.mcp === false && mappedTools.some(tool => tool.kind === 'mcp')) deps.issue('MCP_UNSUPPORTED', '所选引擎不支持 MCP。');
    }
    const previewSnapshotDigest = fileFingerprint(local.snapshot), previewReceiptDigest = fileFingerprint(local.receipt);
    const preview: IdentityMergePreview = { localId: local.localId, base: row.base, target, status: modified ? 'three-way' : 'fast-forward',
      previewSnapshotDigest, previewReceiptDigest,
      previewId: this.sign(['merge', localId, target, candidate.content_sha256, previewSnapshotDigest, previewReceiptDigest, document,
        nextBindings, supplyDecision(supplyPlan, inventory), deps.decision()]),
      fields: mergeFields.map(field => {
        if (field.path[0] === 'tools') return field;
        return { ...field, base: visible(field.base as IdentityFieldValue), local: visible(field.local as IdentityFieldValue),
          upstream: visible(field.upstream as IdentityFieldValue) };
      }),
      supplyPlan, dependencyDeltas: deps.deltas, reviews: deps.reviews, issues: deps.issues,
      ready: !openChoices && deps.ready && supplyReady(supplyPlan) };
    return { local, candidate, preview, document, nextBindings, deps, openChoices };
  }

  async mergePreview(request: IdentityMergeRequest) { return (await this.mergePlan(request)).preview; }

  async mergeApply(request: IdentityMergeApply) {
    const { local, candidate, preview, document, nextBindings, deps, openChoices } = await this.mergePlan({ ...request, forceRefresh: false });
    if (request.previewId !== preview.previewId) throw stale();
    if (openChoices) throw error('IDENTITY_CHOICE_REQUIRED', '请为每个冲突字段选择保留本机或采用上游。');
    if (!preview.ready) throw error(preview.issues[0]?.code ?? 'CONFIRMATION_REQUIRED', preview.issues[0]?.message ?? '请处理待确认的供给与工具。');
    parseJson('identity', local.localId, document);
    await this.unchanged(local);
    const instance = { ...identityReceipt(candidate, local.localId), updatedAt: new Date().toISOString() };
    const { state } = deps;
    state.identityInstances[local.localId] = { ...instance, bindings: nextBindings };
    const adopted = state.packages[instance.marketId];
    if (adopted?.targets.some(ref => ref.kind === 'identity' && ref.id === local.localId)) {
      state.packages = { ...state.packages, [instance.marketId]: { ...adopted, ...instance.base } };
    }
    const tx = new MarketInstallTransaction(this.home);
    try {
      await deps.apply(tx);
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
