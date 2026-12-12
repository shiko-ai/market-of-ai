import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkId, directories, object, parseJson, type Document } from '@vortex-of-ai/ai-scroll-spec';
import { MarketFetchError, type MarketCatalog, type VerifiedMarketPackage } from './market-catalog.js';
import { compareVersion } from '@shiko-ai/system-shared';
import { MarketInstallTransaction, fileFingerprint, fingerprint, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import { error, localSlug, mcpDocument, mcpWorkspace, packageDocument, requiresWorkspace } from '@shiko-ai/system-shared';
import { exportableMcpChange, fieldValue, mcpDifferences, mcpFieldId, mcpFieldPaths,
  normalizeMcpForMarket, publicMcpValue, setMcpField } from './market-mcp-diff.js';
import type { McpContribution, McpContributionPreview, McpFieldChange, McpInstanceReceipt,
  McpMergeApply, McpMergePreview, McpMergeRequest, McpValue } from '@shiko-ai/system-shared';
import { mcpReceipt, receiptPath, receiptState } from '@shiko-ai/system-shared';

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
  private readonly key = randomBytes(32);
  private readonly receipts: string;

  constructor(private readonly home: string, private readonly catalog: Pick<MarketCatalog, 'resolve' | 'mcpBase'>) {
    this.receipts = receiptPath(home);
  }

  private sign(value: unknown) { return createHmac('sha256', this.key).update(fingerprint(value)).digest('hex'); }

  async list(marketId?: string) {
    const { mcpInstances } = receiptState(await resourceSnapshot(this.home, this.receipts));
    return Object.values(mcpInstances).filter(row => !marketId || row.marketId === marketId).sort((a, b) => a.localId.localeCompare(b.localId));
  }

  private async local(value: string) {
    const localId = checkId(value), path = join(this.home, directories.mcp, localId + '.json');
    const [snapshot, receipt] = await Promise.all([resourceSnapshot(this.home, path), resourceSnapshot(this.home, this.receipts)]);
    if (snapshot?.kind !== 'file') throw error('MCP_NOT_FOUND', '未找到所选本机 MCP 配置。');
    const document = object(JSON.parse(snapshot.bytes.toString('utf8')), '本机 MCP');
    const state = receiptState(receipt), instance = state.mcpInstances[localId];
    const saved = instance && state.packages[instance.marketId];
    const oldWorkspace = saved?.targets.some(target => target.kind === 'mcp' && target.id === localId) ? saved.choices?.workspace : undefined;
    const workspace = instance?.resolvedWorkspace ?? (oldWorkspace ? await mcpWorkspace(oldWorkspace).catch(() => undefined) : undefined);
    return { localId, path, document, snapshot, receipt, state, instance, workspace,
      previewSnapshotDigest: fileFingerprint(snapshot), previewReceiptDigest: fileFingerprint(receipt) };
  }

  private async historical(row: McpInstanceReceipt) {
    const doc = approvedRecipe(await this.catalog.mcpBase({ id: row.marketId, ...row.base }));
    if (row.base.approvedEditableDigest && row.base.approvedEditableDigest !== fingerprint(doc)) throw unavailable();
    return doc;
  }

  private async mergePlan(request: McpMergeRequest) {
    const local = await this.local(request.localId), { localId, instance, previewSnapshotDigest, previewReceiptDigest } = local;
    if (instance && instance.marketId !== request.target.id) throw error('MCP_TARGET_MISMATCH', '所选副本来自另一个 MCP。');
    if (instance && compareVersion(request.target.version, instance.base.version) <= 0) throw error('MCP_NOT_AN_UPGRADE', '请为所选副本选择更高的封存版本。');
    const { packages } = await this.catalog.resolve(request.target).catch(cause => {
      if (cause instanceof MarketFetchError) throw unavailable();
      throw cause;
    });
    const pkg = packages.at(-1);
    if (!pkg || pkg.id !== request.target.id || pkg.version !== request.target.version || pkg.commit_sha !== request.target.commit) {
      throw error('PIN_MISMATCH', 'MCP 安装目标与封存发行不一致。');
    }
    const theirs = approvedRecipe(pkg);
    const base = instance && await this.historical(instance).catch(() => undefined);
    const slug = localSlug(pkg.id);
    const ours = normalizeMcpForMarket(base ?? {}, local.document, slug, localId, local.workspace);
    const workspace = request.workspace ? await mcpWorkspace(request.workspace) : local.workspace;
    const status = !base ? 'no-base' : mcpDifferences(base, ours).length ? 'three-way' : 'fast-forward';
    const fields = mcpFieldPaths(base ?? {}, ours, theirs).flatMap(path => {
      const before = fieldValue(base ?? {}, path), current = fieldValue(ours, path), next = fieldValue(theirs, path);
      if (isDeepStrictEqual(current, next)) return [];
      const kind = !base ? 'unknown' : isDeepStrictEqual(before, current) ? 'upstream' : isDeepStrictEqual(before, next) ? 'local' : 'conflict';
      return [{ id: mcpFieldId(path), path, base: before, local: current, upstream: next, kind }] satisfies McpMergePreview['fields'];
    });
    const visible = (path: string[], value: McpValue) => publicMcpValue(path, value, slug) ? value : '本机值已隐藏';
    const preview: McpMergePreview = { localId, base: instance?.base, target: request.target, status, workspace,
      requiresWorkspace: requiresWorkspace(theirs) || requiresWorkspace(ours),
      previewId: this.sign(['merge', localId, request.target, pkg.content_sha256, previewSnapshotDigest, previewReceiptDigest, workspace, status, fields]),
      previewSnapshotDigest, previewReceiptDigest, fields: fields.map(field => ({ ...field, base: visible(field.path, field.base),
        local: visible(field.path, field.local), upstream: visible(field.path, field.upstream) })) };
    return { preview, local, pkg, base, ours, theirs, fields };
  }

  async mergePreview(request: McpMergeRequest) { return (await this.mergePlan(request)).preview; }

  async mergeApply(request: McpMergeApply) {
    const { preview, local, pkg, base, ours, theirs, fields } = await this.mergePlan(request);
    if (request.previewId !== preview.previewId) throw stale();
    const choices = request.choices ?? {};
    const known = new Set(fields.map(field => field.id));
    if (Object.keys(choices).some(id => !known.has(id))) throw error('MCP_CHOICE_REQUIRED', '所选更改已变化，请重新选择。');
    for (const field of fields) {
      const choice = choices[field.id];
      if (!choice && (field.kind === 'conflict' || field.kind === 'unknown')) throw error('MCP_CHOICE_REQUIRED', '请选择每个待复核字段。');
      if (choice === 'use-upstream' || (!choice && field.kind === 'upstream')) setMcpField(ours, field.path, field.upstream);
    }
    const runtimeTarget = base && isDeepStrictEqual(base.targetId, local.document.targetId) ? theirs : local.document;
    if (Object.hasOwn(runtimeTarget, 'targetId')) ours.targetId = runtimeTarget.targetId;
    else delete ours.targetId;
    const { document, resolvedWorkspace } = await mcpDocument(ours, local.localId, preview.workspace);
    if (resolvedWorkspace && resolvedWorkspace !== preview.workspace) throw stale();
    parseJson('mcp', local.localId, document);
    if (fileFingerprint(await resourceSnapshot(this.home, this.receipts)) !== preview.previewReceiptDigest) throw stale();
    const instance = { ...mcpReceipt(pkg, local.localId, theirs, resolvedWorkspace ?? local.workspace), updatedAt: new Date().toISOString() };
    const state = { ...local.state, mcpInstances: { ...local.state.mcpInstances, [instance.localId]: instance },
      packages: { ...local.state.packages, [instance.marketId]: { version: instance.base.version, commit: instance.base.commit,
        content_sha256: instance.base.content_sha256, targets: [{ kind: 'mcp' as const, id: instance.localId }] } } };
    const tx = new MarketInstallTransaction(this.home);
    try {
      if (!isDeepStrictEqual(local.document, document)) await tx.write(local.path, local.snapshot, { ...jsonFile(document), mode: local.snapshot.mode });
      else if (fileFingerprint(await resourceSnapshot(this.home, local.path)) !== preview.previewSnapshotDigest) throw stale();
      await tx.write(this.receipts, local.receipt, jsonFile(state));
      await tx.cleanup();
      return { instance };
    } catch (cause) { await tx.rollback(); throw cause; }
  }

  private async contributionPlan(localId: string) {
    const local = await this.local(localId), row = local.instance;
    if (!row) throw unavailable();
    const base = await this.historical(row).catch(() => { throw unavailable(); });
    const slug = localSlug(row.marketId);
    const normalized = normalizeMcpForMarket(base, local.document, slug, localId, local.workspace);
    const changes = mcpDifferences(base, normalized);
    const preview: McpContributionPreview = { localId, previewId: this.sign(['contribution', localId, local.previewSnapshotDigest, local.previewReceiptDigest, changes]),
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
