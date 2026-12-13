import { isDeepStrictEqual } from 'node:util';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, getGatewaySupportedProtocols, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import {
  assignTemplateValue, error, fingerprint, identityMarketId, publicTemplate, publicTemplateField, receiptPath, receiptState,
  resourceSnapshot, templateFields, templateReceiptKey, templateSource, templateValue, validTemplateField,
  type GatewayChoiceSource, type Installations, type McpValue, type TemplateContribution, type TemplateContributionPreview,
  type TemplateCopy, type TemplateFieldChange, type TemplateInstanceReceipt, type TemplateType,
} from '@shiko-ai/system-shared';
import { exportMarketTemplate } from './market-resource-adapters.js';
import { instanceView } from './market-install-plan.js';

const stale = () => error('LOCAL_RESOURCE_CHANGED', '本机副本或安装记录在预览后发生变化，请重新预览。');
const noBase = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对该模板副本的封存基线。');
const hiddenText = '本机值已隐藏';

export async function gatewayResource(host: PluginHostBridge, id: string) {
  const { gateways } = await host.callCapability<{ gateways: GatewayChoiceSource[] }>('gateway', 'gateways.list', {});
  return gateways.find(row => row.id === id);
}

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

function localTemplate(type: TemplateType, native: Document, approved: Document, bindings: Record<string, string>) {
  const document = publicTemplate(type, native), hidden = new Set<string>();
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

function checkLead(doc: Document) {
  if (!Array.isArray(doc.members) || !doc.members.some(member => member?.id === doc.leadMemberId)) {
    throw error('TEMPLATE_LEAD_REQUIRED', '项目组领队必须仍在所选成员列表中。');
  }
}

export class MarketTemplates {
  private readonly receipts: string;
  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'templateBase'>,
    private readonly host: PluginHostBridge) { this.receipts = receiptPath(home); }

  async list(resourceType?: TemplateType, marketId?: string) {
    const state = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(state.templateInstances).filter(row => (!resourceType || row.resourceType === resourceType) && (!marketId || row.marketId === marketId))
      .map(instanceView).sort((a, b) => a.localId.localeCompare(b.localId));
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
    const localId = checkId(input.localId), type = input.resourceType, copy = { resourceType: type, localId };
    const [receipt, native] = await Promise.all([resourceSnapshot(this.home, this.receipts), this.export(type, localId)]);
    if (!native) throw error('TEMPLATE_INSTANCE_NOT_FOUND', '未找到所选模板副本。');
    const state = receiptState(receipt), instance = state.templateInstances[templateReceiptKey(type, localId)];
    if (!instance) throw noBase();
    const base = await this.catalog.templateBase({ id: instance.marketId, ...instance.base }, type).catch(() => { throw noBase(); });
    const approved = publicTemplate(type, templateSource(base, type)), bindings = bindingsFor(state, instance, base);
    const { document, hidden } = localTemplate(type, native.document, approved, bindings);
    const dependencies = new Set(base.manifest.dependencies.identity_templates ?? []);
    return { copy, type, instance, approved, document, hidden, dependencies };
  }

  private async export(type: TemplateType, id: string) {
    if (type !== 'provider_preset') return exportMarketTemplate(this.host, type, id);
    const gateway = await gatewayResource(this.host, id);
    if (!gateway) return null;
    const { upstreamUrl, authMode, ...document } = gateway.document;
    return { document: { ...document, supportedProtocols: getGatewaySupportedProtocols(gateway),
      defaultUpstreamUrl: upstreamUrl, defaultAuthMode: authMode } };
  }

  private visible(field: string, value: McpValue, hidden = false) { return hidden || !publicTemplateField(field, value) ? hiddenText : value; }

  private async contributionPlan(copy: TemplateCopy) {
    const local = await this.local(copy);
    const changes = templateFields[local.type].flatMap(field => {
      const before = templateValue(local.approved, field), after = templateValue(local.document, field);
      return isDeepStrictEqual(before, after) ? [] : [{ path: [field], before, after }] satisfies TemplateFieldChange[];
    });
    const preview: TemplateContributionPreview = { localId: copy.localId, previewId: fingerprint([copy, local.instance.base, changes]),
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
    return { schema: 'shiko-template-contribution-v1', resource_type: local.type, market_id: local.instance.marketId,
      local_id: local.copy.localId, base: local.instance.base, changes: exported };
  }

}
