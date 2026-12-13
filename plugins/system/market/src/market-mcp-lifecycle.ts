import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { fingerprint, resourceSnapshot } from '@shiko-ai/system-shared';
import { error, localSlug, mcpWorkspace, packageDocument } from '@shiko-ai/system-shared';
import { exportableMcpChange, mcpDifferences, mcpFieldId, normalizeMcpForMarket, publicMcpValue } from './market-mcp-diff.js';
import type { McpContribution, McpContributionPreview, McpFieldChange, McpInstanceReceipt,
  McpValue } from '@shiko-ai/system-shared';
import { receiptPath, receiptState } from '@shiko-ai/system-shared';

import { exportMarketResource } from './market-resource-adapters.js';
import { instanceView } from './market-install-plan.js';

const stale = () => error('PREVIEW_CHANGED', '本机 MCP 或安装记录在预览后发生变化，请重新预览。');
const unavailable = () => error('BASE_SNAPSHOT_UNAVAILABLE_OFFLINE', '无法核对所选副本的封存基线，请联网重试。');

function approvedRecipe(pkg: VerifiedMarketPackage) {
  if (pkg.manifest.type !== 'mcp') throw error('INVALID_MCP', '请选择已封存的 MCP 配方。');
  return packageDocument(pkg, pkg.manifest, 'mcp');
}

function optionalSource(row: McpInstanceReceipt, changes: McpFieldChange[]): McpContribution['source'] {
  const upstream = row.base.upstream;
  const url = changes.find(change => change.path[0] === 'url')?.after;
  if (upstream?.origin === 'remote' && typeof url === 'string') return { origin: 'remote', reference: url };
  if (upstream?.origin !== 'npm' && upstream?.origin !== 'pypi') return;
  if (changes.some(change => change.path[0] === 'command' || change.path[0] === 'type')) return;
  const args = changes.find(change => change.path[0] === 'args');
  if (!Array.isArray(args?.before) || !Array.isArray(args?.after)) return;
  const argument = (value: McpValue) => typeof value === 'string' ? value.replace(/^--from=/, '').replace('==', '@') : undefined;
  const index = args.before.findIndex(value => argument(value) === upstream.reference.replace('==', '@'));
  if (index < 0) return;
  const spec = argument(args.after[index]);
  if (!spec || spec === upstream.reference.replace('==', '@') || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@[0-9][a-z0-9.+-]*$/i.test(spec)) return;
  return { origin: upstream.origin, reference: upstream.origin === 'pypi' ? spec.replace('@', '==') : spec };
}

export class MarketMcps {
  private readonly receipts: string;

  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'mcpBase'>, private readonly host: PluginHostBridge) {
    this.receipts = receiptPath(home);
  }

  async list(marketId?: string) {
    const { mcpInstances } = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(mcpInstances).filter(row => !marketId || row.marketId === marketId).map(instanceView).sort((a, b) => a.localId.localeCompare(b.localId));
  }

  private async local(value: string) {
    const localId = checkId(value);
    const [local, receipt] = await Promise.all([
      exportMarketResource(this.host, 'mcp', localId), resourceSnapshot(this.home, this.receipts),
    ]);
    if (!local.document) throw error('MCP_NOT_FOUND', '未找到所选本机 MCP 配置。');
    const state = receiptState(receipt), instance = state.mcpInstances[localId];
    const saved = instance && state.packages[instance.marketId];
    const oldWorkspace = saved?.targets.some(target => target.kind === 'mcp' && target.id === localId) ? saved.choices?.workspace : undefined;
    const workspace = instance?.resolvedWorkspace ?? (oldWorkspace ? await mcpWorkspace(oldWorkspace).catch(() => undefined) : undefined);
    return { document: local.document, instance, workspace };
  }

  private async historical(row: McpInstanceReceipt) {
    const doc = approvedRecipe(await this.catalog.mcpBase({ id: row.marketId, ...row.base }));
    if (row.base.approvedEditableDigest && row.base.approvedEditableDigest !== fingerprint(doc)) throw unavailable();
    return doc;
  }

  private async contributionPlan(localId: string) {
    const local = await this.local(localId), row = local.instance;
    if (!row) throw unavailable();
    const base = await this.historical(row).catch(() => { throw unavailable(); });
    const slug = localSlug(row.marketId);
    const normalized = normalizeMcpForMarket(base, local.document, slug, localId, local.workspace);
    const changes = mcpDifferences(base, normalized);
    const preview: McpContributionPreview = { localId, previewId: fingerprint([localId, row.base, changes]),
      changes: changes.map(change => ({ ...change, id: mcpFieldId(change.path), selectable: exportableMcpChange(change, slug),
        before: publicMcpValue(change.path, change.before, slug) ? change.before : '本机值已隐藏',
        after: publicMcpValue(change.path, change.after, slug) ? change.after : '本机值已隐藏' })) };
    return { row, preview, changes };
  }

  async contributionPreview(localId: string) { return (await this.contributionPlan(localId)).preview; }

  async contributionExport(localId: string, previewId: string, selected: string[]): Promise<McpContribution> {
    const { row, preview, changes } = await this.contributionPlan(localId);
    if (previewId !== preview.previewId) throw stale();
    const allowed = new Set(preview.changes.filter(change => change.selectable).map(change => change.id));
    if (!selected.length || selected.some(id => !allowed.has(id))) throw error('MCP_EXPORT_UNSAFE', '请选择没有本机路径或明文凭据的公开字段。');
    const chosen = new Set(selected);
    const picked = changes.filter(change => chosen.has(mcpFieldId(change.path)));
    const { version, commit, content_sha256 } = row.base;
    const source = optionalSource(row, picked);
    return { schema: 'shiko-mcp-contribution-v1', market_id: row.marketId, local_id: localId,
      base: { version, commit, content_sha256 }, changes: picked, ...(source ? { source } : {}) };
  }
}
