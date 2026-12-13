import { isDeepStrictEqual } from 'node:util';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog } from './market-catalog.js';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import { identityPublicFields, type IdentityContribution, type IdentityContributionPreview, type IdentityFieldChange,
  type IdentityFieldValue, type IdentityInstanceReceipt, type IdentityPublicField } from '@shiko-ai/system-shared';
import { fingerprint, resourceSnapshot } from '@shiko-ai/system-shared';
import { error, packageDocument } from '@shiko-ai/system-shared';
import { receiptPath, receiptState } from '@shiko-ai/system-shared';

import { exportMarketResource } from './market-resource-adapters.js';
import { instanceView } from './market-install-plan.js';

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


export class MarketIdentities {
  private readonly receipts: string;

  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'identityBase'>, private readonly host: PluginHostBridge) {
    this.receipts = receiptPath(home);
  }

  async list(marketId?: string) {
    const state = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(state.identityInstances).filter(row => !marketId || row.marketId === marketId)
      .map(instanceView).sort((a, b) => a.localId.localeCompare(b.localId));
  }

  private async local(value: string) {
    const localId = checkId(value);
    const [local, receipt] = await Promise.all([
      exportMarketResource(this.host, 'identity_template', localId), resourceSnapshot(this.home, this.receipts),
    ]);
    if (!local.document) throw error('IDENTITY_NOT_FOUND', '未找到所选本机身份。');
    const state = receiptState(receipt);
    const instance = Object.hasOwn(state.identityInstances, localId) ? state.identityInstances[localId] : undefined;
    if (!instance) throw unavailable();
    return { localId, instance, document: local.document };
  }

  private async historical(row: IdentityInstanceReceipt) {
    return this.catalog.identityBase({ id: row.marketId, ...row.base }).catch(() => { throw unavailable(); });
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
      previewId: fingerprint([localId, local.instance.base, changes]),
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
    const chosen = new Set(selected);
    return { schema: 'shiko-identity-contribution-v1', market_id: local.instance.marketId, local_id: localId,
      base: local.instance.base, changes: changes.filter(change => chosen.has(fingerprint(change.path))) };
  }
}
