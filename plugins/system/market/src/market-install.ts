import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { forbidden, isVortexError, type MarketCaller, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, directories, getGatewaySupportedProtocols, identityDocument, object, parseJson, readSkill, resolveIdentity, resolveTools, type Document, type Resource, type Selection } from '@vortex-of-ai/ai-scroll-spec';
import { matchCommunityRevocation } from '@vortex-of-ai/ai-tide-core';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { publishedPurpose } from '@shiko-ai/system-shared';
import type {
  MarketAdoptedView, MarketCatalogView, MarketChange, MarketEffectiveOptions, MarketHarnessRequirement, MarketInstallOptions, MarketInstallRequest, MarketInstallResult,
  MarketIssue, MarketPackageType, MarketPin, MarketPreview, MarketPreviewPackage, MarketPreviewRequest, MarketResourceRef, MarketReview,
} from '@shiko-ai/system-shared';
import { MarketInstallError, MarketInstallTransaction, fileFingerprint, fingerprint, isLocalResourceFile, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import {
  documentDifferences, error, fields, gatewayAuthorized, gatewayAuthMode, identityComparable, identityProfileState,
  localSlug, mcpDocument, mcpWorkspace, packageDocument, packageTypes, prepareSkill, qualify, requiresWorkspace, skillDifferences,
  text, type GatewayChoiceSource,
} from '@shiko-ai/system-shared';
import { preparePreset, type SubscriptionTarget } from './market-install-presets.js';
import { readIdentityCatalog } from '@shiko-ai/system-shared';
import { compareVersion, type CatalogRelease } from '@shiko-ai/system-shared';
import { adoptedVersions, localAdoptedCopies } from './market-adopted.js';
import { identityReceipt, mcpReceipt, receiptPath, receiptState, skillReceipt, templateReceipt, type Installations, type Installed, type InstalledChoices,
  type StoredIdentityInstance } from '@shiko-ai/system-shared';
import { normalizeMcpForMarket } from './market-mcp-diff.js';
import { marketHost, prepareMarketPlugin } from './market-install-plugins.js';
import { marketPolicies } from './market-scope.js';
import type { McpInstanceReceipt } from '@shiko-ai/system-shared';
import type { SkillInstanceReceipt } from '@shiko-ai/system-shared';
import type { IdentityInstanceReceipt } from '@shiko-ai/system-shared';
import { nativeTemplateSnapshot } from './market-template-lifecycle.js';
import { templateDraft, templateDraftPath, templateSource } from '@shiko-ai/system-shared';
import { templateReceiptKey, templateTargets, type TemplateInstanceReceipt, type TemplateType } from '@shiko-ai/system-shared';
import { MarketSupplyRefresher, emptySupplyInventory } from './market-supply-refresh.js';
import type { SupplyHarness, SupplyInventory } from './market-supply-refresh.js';
import { evaluateIdentitySupply, supplyDecision, supplyModel, supplyReady, supplySelection } from './market-supply-match.js';
import { applySupplyBinding, dependencyId, dependencyOption, identityRequirements } from './market-upgrade-dependencies.js';
import { checkTemplateFallbacks, secretaryTemplateCompatibility } from './market-template-bindings.js';
import { unsafeContributionText } from '@shiko-ai/system-shared';

const CORE = 'vortex.core';
const HOSTED_RESOURCES = ['harness', 'identity', 'skill', 'mcp', 'combination', 'gateway'] as const;
type RemoteSnapshot = { revision: string; document: Document };
type Mutation = (tx: MarketInstallTransaction) => Promise<unknown>;
type CatalogReader = Pick<MarketCatalog, 'list' | 'resolve'>;

function safeIssue(e: unknown, packageId?: string, secrets: string[] = []): MarketIssue {
  if (packageId?.startsWith('secretary-templates/') && isVortexError(e) &&
      (e.code === 'NOT_SUPPORTED' || e.code === 'NOT_FOUND' && e.details?.capability === 'groups')) {
    return { code: 'SECRETARY_MODULE_REQUIRED', packageId, retryable: true,
      message: '请在 Shiko「设置 → 插件管理」安装或启用支持市场秘书模板的「如AI所书」，然后返回重新预览。' };
  }
  const code = e instanceof MarketInstallError || isVortexError(e) ? e.code : 'INSTALL_FAILED';
  let message = e instanceof Error ? e.message : '市场安装失败，请重试。';
  for (const secret of secrets) message = message.replaceAll(secret, '[密钥]');
  return { code, message, packageId, retryable: !['INVALID_ARGUMENT', 'RESOURCE_NOT_SUPPORTED', 'LOCAL_RESOURCE_UNSAFE'].includes(code) };
}

function formatResolveIssue(issue: { code: string; details?: Record<string, unknown> }): string {
  const details = issue.details ?? {};
  const id = typeof details.id === 'string' && details.id.trim() ? details.id.trim() : '';
  const field = typeof details.field === 'string' && details.field.trim() ? details.field.trim() : '';
  switch (issue.code) {
    case 'HARNESS_NOT_FOUND':
      return id ? `引用的引擎「${id}」尚未在本机登记。请先在「AI 的命路」登记引擎或改绑其他引擎。` : '所选引擎尚未在本机登记，请先绑定可用引擎。';
    case 'TOOL_NOT_FOUND':
      return id ? `引用的工具「${id}」未在本机找到。` : '存在未在本机找到的工具引用。';
    case 'TOOL_CONFLICT':
      return '工具引用存在同名冲突，请检查 Skill / MCP 名称配置。';
    case 'GATEWAY_NOT_FOUND':
      return id ? `引用的网关「${id}」未在本机找到。` : '所选网关未在本机找到。';
    case 'FIELD_INVALID':
      return field ? `字段「${field}」配置无效，请检查关联依赖是否已就绪。` : '模板中存在格式无效的字段。';
    default:
      return `${issue.code} · ${JSON.stringify(details)}`;
  }
}

function withoutTime(document: Document | undefined) {
  if (!document) return;
  const { updatedAt: _time, ...portable } = document;
  return portable;
}

function sameInstall(row: Pick<MarketPreviewPackage, 'version' | 'commit' | 'content_sha256'> | undefined, pkg: Pick<MarketPreviewPackage, 'version' | 'commit' | 'content_sha256'>) {
  return row?.version === pkg.version && row.commit === pkg.commit && row.content_sha256 === pkg.content_sha256;
}

function effectiveOptions(adopted: Installed, packages: VerifiedMarketPackage[], supplied: MarketInstallOptions = {}): MarketInstallOptions {
  const harnesses = { ...supplied.harnesses }, identities = { ...supplied.identities }, providers = { ...supplied.providers }, routes = { ...supplied.routes };
  for (const pkg of packages) {
    const record = adopted[pkg.id];
    if (!sameInstall(record, { version: pkg.version, commit: pkg.commit_sha, content_sha256: pkg.content_sha256 }) || !record.choices) continue;
    const localId = supplied.localIds?.[pkg.id];
    if (localId && (pkg.manifest.type === 'identity_template' || pkg.manifest.type === 'provider_preset') &&
      !record.targets.some(ref => ref.id === localId)) continue;
    const saved = record.choices;
    for (const [key, id] of Object.entries(saved.harnesses ?? {})) harnesses[key] ??= id;
    if (saved.identity) identities[pkg.id] = { ...saved.identity, ...identities[pkg.id] };
    if (saved.provider) providers[pkg.id] = { ...saved.provider, ...providers[pkg.id] };
    if (saved.routes) routes[pkg.id] ??= saved.routes;
  }
  return { ...supplied, harnesses, identities, providers, routes };
}

export class MarketInstallPlan {
  readonly packages: MarketPreviewPackage[] = [];
  readonly harnesses: MarketHarnessRequirement[] = [];
  readonly reviews: MarketReview[] = [];
  readonly changes: MarketChange[] = [];
  readonly issues: MarketIssue[] = [];
  readonly mutations: Mutation[] = [];
  writeReceipt?: Mutation;
  committedPlugin = false;
  readonly states: unknown[] = [];
  readonly skillReceipts: Record<string, SkillInstanceReceipt> = {};
  readonly mcpReceipts: Record<string, McpInstanceReceipt> = {};
  readonly identityReceipts: Record<string, StoredIdentityInstance> = {};
  readonly templateReceipts: Record<string, TemplateInstanceReceipt> = {};
  readonly keptPackages = new Set<string>();
  readonly providerSelections: NonNullable<MarketEffectiveOptions['providers']> = {};
  private readonly targetOwners = new Map<string, string>();
  private readonly confirmed: Set<string>;
  private readonly unresolvedCombinations = new Set<string>();
  readonly secrets: string[];

  constructor(
    private readonly home: string,
    private readonly host: PluginHostBridge,
    readonly options: MarketInstallOptions,
    private readonly inventory: SupplyInventory,
    private readonly resources: Resource[],
    readonly subscriptionTargets: SubscriptionTarget[],
    private readonly adopted: Installed,
    private readonly instances: Pick<Installations, 'skillInstances' | 'mcpInstances' | 'identityInstances' | 'templateInstances'>,
    private readonly requestedOptions: MarketInstallOptions,
    private readonly communityEnabled: boolean,
    private readonly token: (scope: unknown) => string,
  ) {
    this.confirmed = new Set(options.confirmations ?? []);
    this.secrets = Object.values(options.providers ?? {}).flatMap(config => config.apiKey?.trim() ? [config.apiKey.trim()] : []);
  }

  private get registered() { return this.inventory.harnesses; }
  get gatewayRows(): GatewayChoiceSource[] { return this.inventory.gateways; }

  issue(pkg: MarketPreviewPackage, code: string, message: string, field?: string) {
    this.issues.push({ code, message, packageId: pkg.id, field, retryable: code !== 'RESOURCE_NOT_SUPPORTED' });
  }

  claim(pkg: MarketPreviewPackage, target: MarketResourceRef) {
    const key = `${target.kind}:${target.id}`;
    const author = this.targetOwners.get(key);
    if (author) throw error('LOCAL_ID_COLLISION', `${pkg.id} 与 ${author} 选了同一本机 ID ${target.id}。`);
    this.targetOwners.set(key, pkg.id);
    pkg.targets.push(target);
  }

  private async plugin(pkg: MarketPreviewPackage, release: VerifiedMarketPackage, type: 'channel' | 'harness_adapter') {
    if (release.community && !this.communityEnabled) {
      this.issue(pkg, 'COMMUNITY_MARKET_HIDDEN', '请在桌面设置中开启显示社区可执行插件后再预览。');
      return;
    }
    const native = await prepareMarketPlugin(this.home, this.host, release, type), info = native.release;
    pkg.pluginRelease = info;
    if (native.community) pkg.communityPluginRelease = native.community;
    const target = { kind: 'plugin', id: info.pluginId } as const;
    this.claim(pkg, target);
    this.states.push({ target, active: native.expectedActive, archiveSha256: info.archiveSha256,
      recoveryPending: native.recoveryPending });
    if (!native.accepted) {
      const code = native.community?.revocationStatus === 'critical' ? 'RELEASE_REVOKED_CRITICAL'
        : native.community?.revocationStatus === 'yank' ? 'RELEASE_YANKED'
        : native.community && native.community.publisherKeyStatus !== 'active' ? 'PUBLISHER_KEY_INACTIVE'
        : native.community?.isolationSupport === 'unsupported' ? 'COMMUNITY_SANDBOX_UNSUPPORTED'
          : native.community?.trustIntent ? 'COMMUNITY_TRUST_REQUIRED'
            : info.action === 'downgrade-blocked' ? 'PLUGIN_ROLLBACK_REQUIRED' : 'PLUGIN_VERIFICATION_FAILED';
      this.issue(pkg, code, native.reasons.join(' ') || 'Throne 未接受该官方归档。');
      return;
    }
    const action = native.same ? 'reuse' : native.expectedActive ? 'replace' : 'create';
    this.changes.push({ packageId: pkg.id, target, action, confirmed: true, fields: native.same ? [] : [
      { path: 'version', before: info.activeVersion, after: info.version },
      { path: 'target', before: info.activeTarget, after: info.target },
    ] });
    if (native.same) {
      if (native.recoveryPending) this.mutations.push(async () => { await native.install(false); });
      return;
    }
    if (native.community) {
      const proof = native.community.catalogPublisherSpkiSha256;
      const executionId = this.token([pkg.id, pkg.commit, 'community-execution', native.expectedActive, info.archiveSha256, proof]);
      this.reviews.push({ confirmationId: executionId, packageId: pkg.id, kind: 'auth', label: '允许执行该社区插件',
        value: info.pluginId + ' @ ' + info.version, confirmed: this.confirmed.has(executionId) });
    }
    const confirmationId = this.token([pkg.id, pkg.commit, 'harness-plugin', native.expectedActive, info.archiveSha256]);
    if (type === 'harness_adapter') {
      this.reviews.push({ confirmationId, packageId: pkg.id, kind: 'tools', label: '允许安装并运行此 Harness 适配器',
        value: info.pluginId + ' @ ' + info.version, confirmed: this.confirmed.has(confirmationId) });
    }
    this.mutations.push(async tx => {
      const undo = await native.install(type === 'harness_adapter' && this.confirmed.has(confirmationId));
      this.committedPlugin = true;
      tx.defer(undo);
    });
  }

  private nextId(pkg: MarketPreviewPackage): string {
    return checkId(this.options.localIds?.[pkg.id] ?? this.adopted[pkg.id]?.targets?.[0]?.id ?? localSlug(pkg.id));
  }

  private async skill(pkg: MarketPreviewPackage, release: VerifiedMarketPackage, manifest: Document) {
    const skillFile = release.files.find(f => f.path === 'SKILL.md' || f.path.endsWith('/SKILL.md'));
    const rawBody = skillFile ? skillFile.bytes.toString('utf8') : undefined;
    const bodyWithoutFm = rawBody?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    const fileList = release.files
      .map(f => f.path)
      .filter(p => p !== 'manifest.json' && !p.endsWith('/.shiko-skill.json'));
    pkg.skillSource = {
      description: text(manifest.summary),
      ...(bodyWithoutFm ? { body: bodyWithoutFm.slice(0, 12_000) } : {}),
      ...(fileList.length ? { files: fileList.slice(0, 32) } : {}),
    };
    const rawCopies = Object.values(this.instances.skillInstances).filter(row => row.marketId === pkg.id);
    const copies: SkillInstanceReceipt[] = [];
    for (const row of rawCopies) {
      if (await isLocalResourceFile(this.home, join(this.home, directories.skill, row.localId, 'SKILL.md')).catch(() => false)) {
        copies.push(row);
      }
    }
    pkg.skillInstances = copies;
    const explicit = this.options.localIds?.[pkg.id];
    if (!explicit && copies.length > 1) {
      this.issue(pkg, 'SKILL_TARGET_REQUIRED', '请选择要操作的 Skill 副本，或填写一个新的本机 ID。', 'localId');
      return;
    }
    const id = checkId(explicit ?? copies[0]?.localId ?? localSlug(pkg.id)), ref = { kind: 'skill', id } as const;
    this.claim(pkg, ref);
    const path = join(this.home, directories.skill, id), previous = await resourceSnapshot(this.home, path, true);
    const registered = previous ? this.instances.skillInstances[id] : undefined;
    if (registered && registered.marketId !== pkg.id) throw error('LOCAL_ID_COLLISION', '该本机 ID 已映射到另一 Skill，请选择新 ID。');
    const same = registered && sameInstall(registered.base, pkg);
    if (previous && registered && !same) {
      if (compareVersion(pkg.version, registered.base.version) > 0) pkg.skillUpgrade = id;
      this.issue(pkg, 'SKILL_MERGE_REQUIRED', '此副本已有另一封存版本。请先预览合并，或另装一个副本。', 'localId');
      return;
    }
    const { skill, snapshot } = await prepareSkill(release, manifest, id);
    if (previous && !same && fileFingerprint(previous) !== fileFingerprint(snapshot)) {
      pkg.skillUpgrade = id;
      this.issue(pkg, 'SKILL_BASE_REQUIRED', '该副本缺少可用安装基线。可逐文件比较，或另装一个副本。', 'localId');
      return;
    }
    const fresh = skillReceipt(release, id, snapshot);
    this.skillReceipts[id] = registered && fingerprint(registered.base) === fingerprint(fresh.base)
      ? registered : { ...fresh, updatedAt: new Date().toISOString() };
    if (previous) {
      this.addResource(await readSkill(path, id));
      this.change(pkg, ref, fileFingerprint(previous), [], fileFingerprint(snapshot));
    } else {
      this.addResource(skill);
      this.change(pkg, ref, null, skillDifferences(undefined, snapshot), fileFingerprint(snapshot));
      this.mutations.push(tx => tx.write(path, previous, snapshot));
    }
  }

  private async mcp(pkg: MarketPreviewPackage, release: VerifiedMarketPackage, manifest: Document) {
    const rawForPreview = (() => {
      try { return packageDocument(release, manifest, 'mcp'); } catch { return undefined; }
    })();
    if (rawForPreview) {
      const envKeys = Object.keys(fields(rawForPreview.env));
      const headerKeys = Object.keys(fields(rawForPreview.headers));
      const args = Array.isArray(rawForPreview.args)
        ? rawForPreview.args.filter((v): v is string => typeof v === 'string')
        : undefined;
      pkg.mcpSource = {
        description: text(rawForPreview.description) ?? text(manifest.summary),
        transport: text(rawForPreview.transport) ?? text(rawForPreview.type),
        command: text(rawForPreview.command),
        ...(args?.length ? { args } : {}),
        url: text(rawForPreview.url),
        ...(envKeys.length ? { envKeys } : {}),
        ...(headerKeys.length ? { headerKeys } : {}),
      };
    }
    const rawCopies = Object.values(this.instances.mcpInstances).filter(row => row.marketId === pkg.id);
    const copies: McpInstanceReceipt[] = [];
    for (const row of rawCopies) {
      if (await isLocalResourceFile(this.home, join(this.home, directories.mcp, row.localId + '.json')).catch(() => false)) {
        copies.push(row);
      }
    }
    pkg.mcpInstances = copies;
    const explicit = this.options.localIds?.[pkg.id];
    if (!explicit && copies.length > 1) {
      this.issue(pkg, 'MCP_TARGET_REQUIRED', '请选择要操作的 MCP 副本，或填写一个新的本机 ID。', 'localId');
      return;
    }
    const id = checkId(explicit ?? copies[0]?.localId ?? localSlug(pkg.id)), ref = { kind: 'mcp', id } as const;
    this.claim(pkg, ref);
    const path = join(this.home, directories.mcp, id + '.json');
    const previous = await resourceSnapshot(this.home, path), registered = previous ? this.instances.mcpInstances[id] : undefined;
    if (previous && previous.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '同名 MCP 目标须为普通文件。');
    if (registered && registered.marketId !== pkg.id) throw error('LOCAL_ID_COLLISION', '该本机 ID 已映射到另一 MCP，请选择新 ID。');
    const raw = packageDocument(release, manifest, 'mcp');
    pkg.requiresWorkspace = requiresWorkspace(raw);
    pkg.requiresAuthorization = Object.entries(fields(raw.headers)).some(([key, value]) => key.toLowerCase() === 'authorization'
      && value !== null && typeof value === 'object' && Object.hasOwn(value, '$secret'));
    const same = registered && sameInstall(registered.base, pkg);
    if (previous && registered && !same) {
      if (compareVersion(pkg.version, registered.base.version) > 0) pkg.mcpUpgrade = id;
      this.issue(pkg, 'MCP_MERGE_REQUIRED', '此副本已有另一封存版本。请先预览字段升级，或另装一个副本。', 'localId');
      return;
    }
    const old = previous && object(JSON.parse(previous.bytes.toString('utf8')), '本机 MCP');
    const legacyWorkspace = this.adopted[pkg.id]?.targets?.[0]?.id === id ? this.adopted[pkg.id].choices?.workspace : undefined;
    const savedWorkspace = registered?.resolvedWorkspace ?? (legacyWorkspace && pkg.requiresWorkspace
      ? await mcpWorkspace(legacyWorkspace).catch(() => undefined) : undefined);
    const workspace = this.options.workspace ?? savedWorkspace;
    if (old && same) {
      const resolved = pkg.requiresWorkspace && this.options.workspace ? await mcpWorkspace(this.options.workspace) : savedWorkspace;
      if (resolved && savedWorkspace && resolved !== savedWorkspace) {
        const portable = normalizeMcpForMarket(raw, old, localSlug(pkg.id), id, savedWorkspace);
        const { document } = await mcpDocument(portable, id, resolved);
        if (Object.hasOwn(old, 'targetId')) document.targetId = old.targetId;
        else delete document.targetId;
        const next = jsonFile(document);
        const nextResource = parseJson('mcp', id, document);
        const action = this.change(pkg, ref, fileFingerprint(previous), [{ path: 'workspace', before: savedWorkspace, after: resolved }], fileFingerprint(next));
        if (action === 'replace') this.mutations.push(tx => tx.write(path, previous, next));
        this.addResource(nextResource);
      } else {
        this.addResource(parseJson('mcp', id, old));
        this.change(pkg, ref, fileFingerprint(previous), [], fileFingerprint(previous));
      }
      const fresh = mcpReceipt(release, id, raw, savedWorkspace ? resolved : undefined);
      this.mcpReceipts[id] = fingerprint(registered.base) === fingerprint(fresh.base) && registered.resolvedWorkspace === fresh.resolvedWorkspace
        ? registered : { ...fresh, updatedAt: new Date().toISOString() };
      return;
    }
    const { document, resolvedWorkspace } = await mcpDocument(raw, id, workspace);
    if (old && !isDeepStrictEqual(old, document)) {
      pkg.mcpUpgrade = id;
      this.issue(pkg, 'MCP_BASE_REQUIRED', '该副本缺少安装基线。可逐字段比较，或另装一个副本。', 'localId');
      return;
    }
    const next = jsonFile(document);
    this.addResource(parseJson('mcp', id, document));
    this.change(pkg, ref, previous ? fileFingerprint(previous) : null, documentDifferences(old, document), fileFingerprint(next));
    if (!previous) this.mutations.push(tx => tx.write(path, previous, next));
    this.mcpReceipts[id] = { ...mcpReceipt(release, id, raw, resolvedWorkspace), updatedAt: new Date().toISOString() };
  }

  savedTarget(packageId: string, index: number) { return this.adopted[packageId]?.targets?.[index]?.id; }

  choices(pkg: MarketPreviewPackage): InstalledChoices {
    const registered = this.harnesses.filter(row => row.packageId === pkg.id && row.harnessId);
    const provider = this.providerSelections[pkg.id];
    const identity = pkg.identity;
    return {
      ...(registered.length ? { harnesses: Object.fromEntries(registered.map(row => [row.key, row.harnessId!])) } : {}),
      ...(identity ? { identity: { model: identity.model ?? '', reasoningEffort: identity.reasoningEffort ?? '', login: identity.login, gatewayId: identity.gatewayId ?? null } } : {}),
      ...(provider ? { provider } : {}),
      ...(this.options.routes?.[pkg.id] ? { routes: this.options.routes[pkg.id] } : {}),
      ...(pkg.requiresWorkspace ? { workspace: this.mcpReceipts[pkg.targets[0]?.id]?.resolvedWorkspace ?? this.options.workspace } : {}),
    };
  }

  displayOptions(): MarketEffectiveOptions {
    const routes = Object.fromEntries(this.packages.flatMap(pkg => {
      const selection = pkg.tiers && this.options.routes?.[pkg.id];
      return selection ? [[pkg.id, selection]] : [];
    }));
    return {
      workspace: this.packages.some(pkg => pkg.requiresWorkspace)
        ? this.options.workspace ?? Object.values(this.mcpReceipts).find(row => row.resolvedWorkspace)?.resolvedWorkspace : undefined,
      providers: Object.keys(this.providerSelections).length ? this.providerSelections : undefined,
      routes: Object.keys(routes).length ? routes : undefined,
    };
  }

  callGroup<T>(method: string, params: Document) { return this.host.callCapability<T>('groups', method, params); }
  callGate<T>(method: string, params: Document) { return this.host.callCapability<T>('gateway', method, params); }

  change(
    pkg: MarketPreviewPackage,
    target: MarketResourceRef,
    revision: string | null,
    updates: MarketChange['fields'],
    next: unknown,
    replaceable = true,
    meta?: { canKeepExisting?: boolean; suggestedLocalId?: string },
  ) {
    const action = revision === null ? 'create' : updates.length ? 'replace' : 'reuse';
    const confirmationId = action === 'replace' && replaceable ? this.token([pkg.id, pkg.commit, target, revision, next]) : undefined;
    const confirmed = action !== 'replace' || (confirmationId !== undefined && this.confirmed.has(confirmationId));
    this.changes.push({
      packageId: pkg.id,
      target,
      action,
      fields: updates,
      confirmationId,
      confirmed,
      ...(action === 'replace' && meta?.canKeepExisting ? { canKeepExisting: true } : {}),
      ...(action === 'replace' && meta?.suggestedLocalId ? { suggestedLocalId: meta.suggestedLocalId } : {}),
    });
    this.states.push({ target, revision, next });
    const receipt = this.adopted[pkg.id];
    if (action === 'reuse' && sameInstall(receipt, pkg) && fingerprint(receipt.choices) === fingerprint(this.choices(pkg))
      && receipt.targets.some(ref => ref.id === target.id && ref.kind === target.kind)) {
      for (const review of this.reviews) if (review.packageId === pkg.id) review.confirmed = true;
    }
    return action;
  }

  addResource(resource: Resource) {
    const index = this.resources.findIndex(row => row.kind === resource.kind && row.id === resource.id);
    if (index === -1) this.resources.push(resource);
    else this.resources[index] = resource;
  }

  private mappedOptional(owner: MarketPreviewPackage, marketId: string, kind: MarketResourceRef['kind']): string | undefined {
    if (!owner.dependency_lock.some(dep => dep.id === marketId)) throw error('DEPENDENCY_NOT_LOCKED', `${marketId} 未出现在依赖锁中。`);
    const target = this.packages.find(p => p.id === marketId)?.targets.find(ref => ref.kind === kind);
    const resolved = target && (kind !== 'identity' || this.resources.some(row => row.kind === 'identity' && row.id === target.id));
    if (!resolved) {
      if (this.issues.some(issue => issue.packageId === marketId)) return undefined;
      throw error('DEPENDENCY_NOT_READY', `请先完成依赖 ${marketId} 的本机设置。`);
    }
    return target.id;
  }

  private mapped(owner: MarketPreviewPackage, marketId: string, kind: MarketResourceRef['kind']) {
    const id = this.mappedOptional(owner, marketId, kind);
    if (!id) throw error('DEPENDENCY_NOT_READY', `请先完成依赖 ${marketId} 的本机设置。`);
    return id;
  }

  private async allocateCleanIdentityId(baseId: string): Promise<string> {
    const stem = baseId.replace(/-\d+$/, '') || baseId;
    for (let index = 2; index < 1000; index++) {
      const suffix = `-${index}`;
      const maxStem = Math.max(1, 64 - suffix.length);
      const prefix = stem.slice(0, maxStem).replace(/-+$/, '') || 'id';
      const candidate = checkId(`${prefix}${suffix}`);
      if (this.targetOwners.has(`identity:${candidate}`)) continue;
      if (await resourceSnapshot(this.home, join(this.home, directories.identity, candidate + '.json'))) continue;
      const profile = await identityProfileState(this.home, candidate);
      if (profile !== 'none' && profile !== 'empty') continue;
      return candidate;
    }
    throw error('LOCAL_ID_COLLISION', `无法为 ${baseId} 自动分配可用的新本机 ID，请手动填写。`);
  }

  private tools(owner: MarketPreviewPackage, value: unknown, bindings?: Record<string, string>): Selection[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw error('INVALID_PACKAGE_ENTRY', 'tools 必须是列表。');
    return value.flatMap(raw => {
      const selection = object(raw, 'Market tool');
      const kind = selection.kind;
      if (kind !== 'skill' && kind !== 'mcp' && kind !== 'combination') throw error('INVALID_PACKAGE_REF', '工具引用类型无效。');
      const marketId = dependencyId(kind, selection.id);
      const id = kind === 'combination' ? localSlug(marketId) : this.mapped(owner, marketId, kind);
      if (kind === 'combination' && !this.resources.some(row => row.kind === 'combination' && row.id === id)) {
        if (this.options.keepExisting?.includes(marketId)) return [];
        this.unresolvedCombinations.add(id);
        this.review(owner, id, 'tools', '保留本机尚未创建的工具组合', id, ['combination', marketId]);
      }
      if (bindings) bindings[marketId] = id;
      return [{ kind, id, ...(typeof selection.version === 'string' && { version: selection.version }) }];
    });
  }

  private deferredCombination(issue: { code: string; details?: Record<string, unknown> }) {
    return issue.code === 'TOOL_NOT_FOUND' && issue.details?.kind === 'combination'
      && this.unresolvedCombinations.has(String(issue.details.id));
  }

  private selection(pkg: MarketPreviewPackage, targetId: string, currentHarness?: string, selectedHarness?: string) {
    const key = `${pkg.id}::${targetId}`;
    const eligible = this.registered.harnesses.filter(row => row.available === true && row.granted !== false);
    const matching = eligible.filter(row => row.targetId === targetId);
    const requested = selectedHarness ?? (currentHarness ? this.requestedOptions.harnesses?.[key] ?? currentHarness : this.options.harnesses?.[key]);
    const harness = requested ? eligible.find(row => row.id === requested) : matching.length === 1 ? matching[0] : undefined;
    if (!this.harnesses.some(row => row.key === key)) {
      const choices = (list: SupplyHarness[]) => list.map(({ id, targetId, name }) => ({ id, targetId, name }));
      this.harnesses.push({ key, packageId: pkg.id, targetId, harnessId: harness?.id, matches: choices(matching),
        alternatives: choices(eligible.filter(row => row.targetId !== targetId)) });
    }
    if (!harness) {
      const message = requested
        ? `本机引擎 ${requested} 当前不可用，请重新检查或改选其他引擎。`
        : !matching.length
          ? eligible.length === 0
            ? `本机尚未安装并登记任何可用引擎（模板推荐 ${targetId}）。请先下载安装引擎并在「AI 的命路」扫描登记。`
            : `本机未登记推荐引擎 ${targetId}。请在上方下拉框直接改绑到本机已有引擎，或先安装登记 ${targetId}。`
          : `请选择一个已登记的 ${targetId} 引擎。`;
      this.issue(pkg, !requested && matching.length > 1 ? 'HARNESS_CHOICE_REQUIRED' : 'HARNESS_UNAVAILABLE', message, key);
      return;
    }
    const caps = this.registered.adapters?.find(row => row.targetId === harness.targetId)?.capabilities;
    this.states.push({ key, id: harness.id, targetId: harness.targetId, digest: harness.digest, caps });
    return { harness, caps };
  }

  private review(pkg: MarketPreviewPackage, target: string, kind: MarketReview['kind'], label: string, value: string, scope: unknown) {
    const confirmationId = this.token([pkg.id, pkg.commit, target, kind, value, scope]);
    if (!this.reviews.some(row => row.confirmationId === confirmationId)) {
      this.reviews.push({ confirmationId, packageId: pkg.id, kind, label, value, confirmed: this.confirmed.has(confirmationId) });
    }
    return confirmationId;
  }

  private async identity(pkg: MarketPreviewPackage, release: VerifiedMarketPackage) {
    const rawCopies = Object.values(this.instances.identityInstances).filter(row => row.marketId === pkg.id);
    const copies: IdentityInstanceReceipt[] = [];
    for (const row of rawCopies) {
      if (await isLocalResourceFile(this.home, join(this.home, directories.identity, row.localId + '.json')).catch(() => false)) {
        copies.push(row);
      }
    }
    pkg.identityInstances = copies;
    const explicit = this.options.localIds?.[pkg.id];
    if (!explicit && copies.length > 1) {
      this.issue(pkg, 'IDENTITY_TARGET_REQUIRED', '请选择本机身份副本，或填写一个新的本机 ID。', 'localId');
      return;
    }
    const candidateId = checkId(explicit ?? copies[0]?.localId ?? this.nextId(pkg));
    let refId = candidateId;
    const candidatePath = join(this.home, directories.identity, candidateId + '.json');
    const previous = await resourceSnapshot(this.home, candidatePath);
    const priorInstance = Object.hasOwn(this.instances.identityInstances, candidateId) ? this.instances.identityInstances[candidateId] : undefined;
    const registered = previous ? priorInstance : undefined;
    if (registered && registered.marketId !== pkg.id) throw error('LOCAL_ID_COLLISION', '该本机 ID 已映射到另一身份模板，请选择新 ID。');
    if (previous && previous.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '同名身份不是普通配置文件，请选择另一个 ID。');
    if (!previous) {
      const profileState = await identityProfileState(this.home, candidateId);
      if (profileState === 'unsafe') {
        throw error('LOCAL_RESOURCE_UNSAFE', '同名身份的浏览器资料目录不是普通目录，请选择另一个本机 ID。');
      }
      if (profileState === 'populated') {
        if (priorInstance?.marketId === pkg.id) {
          const suggestedLocalId = await this.allocateCleanIdentityId(candidateId);
          pkg.browserProfile = { localId: candidateId, status: 'reused-same-origin', suggestedLocalId, priorMarketId: pkg.id };
          this.states.push({ browserProfile: { id: candidateId, state: profileState, status: 'reused-same-origin' } });
        } else if (!explicit) {
          refId = await this.allocateCleanIdentityId(candidateId);
          pkg.browserProfile = {
            localId: refId,
            status: 'auto-isolated',
            collidedLocalId: candidateId,
            ...(priorInstance?.marketId ? { priorMarketId: priorInstance.marketId } : {}),
          };
          this.states.push({ browserProfile: { id: refId, collidedLocalId: candidateId, state: profileState, status: 'auto-isolated', priorMarketId: priorInstance?.marketId ?? null } });
        } else {
          const suggestedLocalId = await this.allocateCleanIdentityId(candidateId);
          const priorLabel = priorInstance?.marketId ? `原属模板 ${priorInstance.marketId}` : '来源未知或为本机自建身份';
          const reviewId = this.review(
            pkg,
            candidateId,
            'auth',
            '确认复用已有浏览器资料',
            `${candidateId}（${priorLabel}，将沿用原网页登录态与 Cookie）`,
            ['browser-profile-reuse', candidateId, priorInstance?.marketId ?? null],
          );
          const status = this.confirmed.has(reviewId) ? 'reused-confirmed' : 'collision-confirm-required';
          pkg.browserProfile = {
            localId: candidateId,
            status,
            suggestedLocalId,
            ...(priorInstance?.marketId ? { priorMarketId: priorInstance.marketId } : {}),
          };
          this.states.push({ browserProfile: { id: candidateId, state: profileState, status, priorMarketId: priorInstance?.marketId ?? null } });
        }
      } else {
        this.states.push({ browserProfile: { id: candidateId, state: profileState } });
      }
    }
    const ref = { kind: 'identity', id: refId } as const;
    const path = join(this.home, directories.identity, ref.id + '.json');
    this.claim(pkg, ref);
    const same = registered && sameInstall(registered.base, pkg);
    const old = previous && object(JSON.parse(previous.bytes.toString('utf8')), '本机身份');
    const manifest = release.manifest, sourceDoc = packageDocument(release, manifest, 'identity');
    const sourceTools = Array.isArray(sourceDoc.tools)
      ? sourceDoc.tools.flatMap((raw) => {
          const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
          return item && typeof item.kind === 'string' && typeof item.id === 'string'
            ? [{ kind: item.kind, id: item.id }]
            : [];
        })
      : undefined;
    pkg.identitySource = {
      description: text(sourceDoc.description),
      ...(text(sourceDoc.avatar) ? { avatar: text(sourceDoc.avatar) } : {}),
      systemPrompt: text(sourceDoc.systemPrompt),
      ...(sourceTools?.length ? { tools: sourceTools } : {}),
    };
    if (previous && old && this.options.keepExisting?.includes(pkg.id)) {
      this.keptPackages.add(pkg.id);
      pkg.identity = {
        model: text(old.model),
        reasoningEffort: text(old.reasoningEffort),
        login: 'harness',
        gatewayId: text(old.gateway),
        loginModes: ['harness'],
        canOverrideModel: true,
      };
      const native = parseJson('identity', ref.id, old);
      this.addResource(native);
      for (const issue of resolveIdentity(this.resources, { identity: ref.id }).issues) {
        if (issue.severity === 'error' && !this.issues.some(row => row.packageId === pkg.id && row.code === issue.code)) {
          this.issue(pkg, issue.code, formatResolveIssue(issue));
        }
      }
      this.change(pkg, ref, fileFingerprint(previous), [], fileFingerprint(previous));
      if (registered) this.identityReceipts[ref.id] = registered;
      return;
    }
    if (previous && registered && !same) {
      if (compareVersion(pkg.version, registered.base.version) > 0) pkg.identityUpgrade = ref.id;
      this.issue(pkg, 'IDENTITY_MERGE_REQUIRED', '此副本已有另一封存版本。请预览字段升级，或另装一个副本。', 'localId');
      return;
    }
    const current = same ? old : undefined;
    const document = current ?? sourceDoc;
    const requirements = identityRequirements(release);
    const recommended = checkId(requirements.recommendedTargetId);
    const chosen = (current ? this.requestedOptions : this.options).identities?.[pkg.id];
    const chosenHarness = (current ? this.requestedOptions : this.options).harnesses?.[`${pkg.id}::${recommended}`];
    const requestedSupply = dependencyOption(this.options.supplyChoices, pkg.id);
    const recommendedConfig = text(fields(manifest.model_tier_binding).recommended_config);
    const inheritedGateway = recommendedConfig && pkg.dependency_lock.some(dep => dep.id === recommendedConfig)
      ? this.packages.find(p => p.id === recommendedConfig)?.defaultGatewayId : undefined;
    const currentBinding = {
      harnessId: text(current?.harness) ?? chosenHarness ?? this.registered.harnesses.find(harness => harness.targetId === recommended && harness.available)?.id,
      gatewayId: current ? text(current.gateway) : inheritedGateway,
      accountId: text(current?.accountId),
    };
    const model = text(chosen?.model ?? document.model), reasoningEffort = text(chosen?.reasoningEffort ?? document.reasoningEffort);
    if ((model && unsafeContributionText(model)) || (reasoningEffort && unsafeContributionText(reasoningEffort)))
      throw error('INVALID_IDENTITY_FIELD', '模型能力含有本机路径或凭据。');
    const prior = current && parseJson('identity', ref.id, current);
    const bindings = { ...registered?.bindings };
    const tools = prior?.kind === 'identity' ? prior.tools : this.tools(pkg, document.tools, bindings);
    const unchanged = !!current && !requestedSupply && (!chosenHarness || chosenHarness === currentBinding.harnessId)
      && (chosen?.gatewayId === undefined || (chosen.gatewayId ?? undefined) === currentBinding.gatewayId)
      && model === text(current.model) && reasoningEffort === text(current.reasoningEffort);
    const userChoice = unchanged ? undefined : requestedSupply ?? { harnessId: chosenHarness,
      gatewayId: chosen?.gatewayId };
    const supply = evaluateIdentitySupply({
      mode: 'install', subjectId: pkg.id, targetCommit: pkg.commit, ...requirements,
      targetModel: model, targetReasoningEffort: reasoningEffort, recommendedGatewayId: inheritedGateway ?? text(sourceDoc.gateway),
      currentBinding: current ? currentBinding : undefined, userChoice,
      confirmations: this.options.confirmations, unchangedModelAndRequirements: unchanged,
      requiresSkills: tools?.some(tool => tool.kind === 'skill'), requiresMcp: tools?.some(tool => tool.kind === 'mcp'),
    }, this.inventory, this.token);
    pkg.supplyPlan = supply;
    this.states.push(supplyDecision(supply, this.inventory));
    const candidate = supplySelection(supply), selectedId = unchanged ? currentBinding.harnessId : candidate?.harnessId;
    const selection = this.selection(pkg, recommended, text(current?.harness), selectedId);
    const caps = selection?.caps;
    const recommendedPermissionMode = sourceDoc.recommendedPermissionMode === 'read-only'
      || sourceDoc.recommendedPermissionMode === 'edits'
      || sourceDoc.recommendedPermissionMode === 'full-access'
      ? sourceDoc.recommendedPermissionMode
      : undefined;
    const applyRecommendedPermission = Boolean(chosen?.applyRecommendedPermission);
    const effectivePermissionMode = current?.permissionMode ?? old?.permissionMode ?? (
      recommendedPermissionMode === 'read-only' || applyRecommendedPermission ? recommendedPermissionMode : undefined
    );
    const gatewayId = unchanged ? currentBinding.gatewayId : candidate?.gatewayId;
    const accountId = unchanged ? currentBinding.accountId : candidate?.accountId;
    const gatewayProtocol = candidate?.protocol;
    pkg.identity = { model, reasoningEffort, login: 'harness', gatewayId, protocol: gatewayProtocol,
      loginModes: ['harness'], canOverrideModel: caps?.modelOverride ?? true,
      ...(caps?.reasoningEfforts && { reasoningEfforts: [...caps.reasoningEfforts] }),
      ...(recommendedPermissionMode ? { recommendedPermissionMode, applyRecommendedPermission } : {}) };
    if (supply.status === 'no-supply') {
      this.issue(pkg, supply.guardCode ?? 'SUPPLY_REQUIRED', supply.summaryMessage, 'model');
      return;
    }
    if (!selection || !unchanged && !candidate) return;
    if (this.requestedOptions.identities?.[pkg.id]?.login === 'identity') {
      this.issue(pkg, 'IDENTITY_LOGIN_UNSUPPORTED', '请使用供给选项选择已授权的 Harness 账号。', 'login');
    }
    const { harness } = selection;
    const cross = harness.targetId !== recommended;
    if (cross && !caps) this.issue(pkg, 'HARNESS_CAPABILITIES_UNKNOWN', `无法核实 ${harness.targetId} 的适配器能力。`);
    if (candidate?.confirmationId && !unchanged) {
      const review = (kind: MarketReview['kind'], label: string, value: string) => this.reviews.push({
        packageId: pkg.id, confirmationId: candidate.confirmationId!, confirmed: candidate.confirmed, kind, label, value,
      });
      review(cross ? 'engine' : 'auth', cross ? '跨引擎改绑' : '确认模型供给',
        [harness.name, candidate.gatewayName ?? candidate.accountLabel, model, reasoningEffort, gatewayProtocol].filter(Boolean).join(' · '));
      if (cross && tools?.length) review('tools', '工具', tools.map(tool => tool.id).join('、'));
    }
    const { gateway: _gateway, accountId: _account, permissionMode: _permissionMode, recommendedPermissionMode: _recommended, userTags: _tags, ...localFields } = document;
    const portable = current ? localFields : Object.fromEntries(['specVersion', 'name', 'description', 'systemPrompt', 'categories', 'tags']
      .filter(key => sourceDoc[key] !== undefined).map(key => [key, sourceDoc[key]]));
    const nativeDocument = { ...portable, id: ref.id, model: unchanged ? model : supplyModel(supply), reasoningEffort, tools,
      avatar: current?.avatar ?? old?.avatar ?? sourceDoc.avatar, permissionMode: effectivePermissionMode };
    applySupplyBinding(nativeDocument, { harnessId: harness.id, gatewayId: gatewayId ?? undefined, accountId: accountId ?? undefined });
    const next = identityDocument(ref.id, nativeDocument, { preservePublicLabels: true });
    if (old && Object.hasOwn(old, 'userTags')) next.userTags = old.userTags;
    const native = parseJson('identity', ref.id, next);
    this.addResource(native);
    for (const issue of resolveIdentity(this.resources, { identity: ref.id }).issues) {
      if (issue.severity === 'error' && !this.deferredCombination(issue) && !this.issues.some(row => row.packageId === pkg.id && row.code === issue.code)) {
        this.issue(pkg, issue.code, formatResolveIssue(issue));
      }
    }
    const replacement = { ...jsonFile(next), ...(previous ? { mode: previous.mode } : {}) };
    const updates = documentDifferences(old && identityComparable(old), identityComparable(next));
    const suggestedLocalId = previous && updates.length
      ? await this.allocateCleanIdentityId(ref.id).catch(() => undefined)
      : undefined;
    const action = this.change(
      pkg,
      ref,
      previous ? fileFingerprint(previous) : null,
      updates,
      fileFingerprint(replacement),
      true,
      previous && updates.length ? { canKeepExisting: true, suggestedLocalId } : undefined,
    );
    if (action !== 'reuse') this.mutations.push(tx => tx.write(path, previous, replacement));
    this.identityReceipts[ref.id] = same ? registered : { ...identityReceipt(release, ref.id), bindings, updatedAt: new Date().toISOString() };
  }

  private binding(pkg: MarketPreviewPackage, bindings: Record<string, string>, identity: unknown) {
    const marketId = dependencyId('identity', identity), mapped = this.mappedOptional(pkg, marketId, 'identity');
    if (mapped) bindings[marketId] = mapped;
    return mapped;
  }

  private fallbacks(pkg: MarketPreviewPackage, bindings: Record<string, string>, value: unknown) {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length > 8) throw error('INVALID_TEMPLATE_FIELD', '备选身份须为最多 8 项的列表。');
    return value.map(id => this.binding(pkg, bindings, id));
  }

  private async suggestedTemplateId(type: 'group_template' | 'secretary_template', base: string) {
    const stem = base.replace(/-\d+$/, '') || base;
    for (let index = 2; index < 1000; index++) {
      const suffix = `-${index}`;
      const id = checkId(stem.slice(0, 64 - suffix.length).replace(/-+$/, '') + suffix);
      if (this.targetOwners.has(`${templateTargets[type]}:${id}`)) continue;
      if (await resourceSnapshot(this.home, templateDraftPath(this.home, type, id))) continue;
      try {
        if (!(await nativeTemplateSnapshot(this.home, this.host, { resourceType: type, localId: id }))) return id;
      } catch (e) {
        if (!isVortexError(e) || e.code !== 'CONFLICT') throw e;
      }
    }
    throw error('LOCAL_ID_COLLISION', '无法自动分配新的本机模板 ID。');
  }

  private async group(pkg: MarketPreviewPackage, document: Document, ref: MarketResourceRef, bindings: Record<string, string>): Promise<boolean> {
    if (!Array.isArray(document.members)) throw error('INVALID_PACKAGE_ENTRY', '项目组模板缺少成员列表。');
    const members = document.members.map(raw => {
      const member = object(raw, 'Market group member');
      const identity = member.identity ? this.binding(pkg, bindings, member.identity) : undefined;
      const toolRefs = this.tools(pkg, member.tools, bindings);
      const fallbackIdentities = this.fallbacks(pkg, bindings, member.fallbackIdentities);
      if (fallbackIdentities?.some(id => id === undefined)) return;
      if (member.identity) return identity ? { ...member, identity, tools: toolRefs, fallbackIdentities } : undefined;
      const targetId = checkId(member.harness), selected = this.selection(pkg, targetId);
      if (selected && selected.harness.targetId !== targetId) {
        const { harness } = selected;
        this.review(pkg, harness.id, 'engine', '项目组成员改绑', `${targetId} → ${harness.targetId} (${harness.id})`, harness.digest);
        this.review(pkg, harness.id, 'auth', '登录与认证', 'Harness 原生登录', harness.digest);
      }
      return selected ? { ...member, harness: selected.harness.id, tools: toolRefs, fallbackIdentities } : undefined;
    });
    if (members.some(member => member === undefined)) return false;
    checkTemplateFallbacks(members.flatMap(member => member ? [member] : []));
    const sharedTools = this.tools(pkg, document.sharedTools, bindings);
    for (const member of members) {
      if (!member) continue;
      const layers = [...(sharedTools ?? []), ...(member.tools ?? [])];
      const report = 'identity' in member ? resolveIdentity(this.resources, { identity: member.identity }, { tools: layers })
        : resolveTools(this.resources, layers);
      for (const issue of report.issues) if (issue.severity === 'error' && !this.deferredCombination(issue)) this.issue(pkg, issue.code, formatResolveIssue(issue));
    }
    const group = { ...document, members, sharedTools }, description = text(document.description), id = ref.id;
    const { current, proposed } = await this.callGroup<{ current: RemoteSnapshot | null; proposed: Document }>('market.templates.inspect', { id, group, description });
    const changes = documentDifferences(withoutTime(current?.document), proposed);
    const suggestedLocalId = current && changes.length ? await this.suggestedTemplateId('group_template', id) : undefined;
    const action = this.change(pkg, ref, current?.revision ?? null, changes, proposed, true, { suggestedLocalId });
    if (action !== 'reuse') this.mutations.push(async tx => {
      const applied = await this.callGroup<{ revision: string; previous: unknown }>('market.templates.save', { id, group, description, expectedRevision: current?.revision ?? null });
      tx.defer(() => this.callGroup('market.templates.rollback', { id, expectedRevision: applied.revision, previous: applied.previous }));
    });
    return true;
  }

  private async secretary(pkg: MarketPreviewPackage, document: Document, ref: MarketResourceRef, bindings: Record<string, string>): Promise<boolean> {
    const id = ref.id;
    const identity = this.binding(pkg, bindings, document.identity);
    if (!identity) return false;
    const fallbackIdentities = this.fallbacks(pkg, bindings, document.fallbackIdentities);
    if (fallbackIdentities?.some(id => id === undefined)) return false;
    const rawGov = document.recommendedGovernance && typeof document.recommendedGovernance === 'object' && !Array.isArray(document.recommendedGovernance)
      ? document.recommendedGovernance as { approvalMode?: 'manual' | 'auto-routine' | 'auto-all'; permissions?: { workspaceAndRepos?: boolean; groupOperations?: boolean; channelsAndPlugins?: boolean } }
      : undefined;
    const govElevated = Boolean(
      rawGov?.approvalMode === 'auto-routine'
      || rawGov?.approvalMode === 'auto-all'
      || rawGov?.permissions?.workspaceAndRepos
      || rawGov?.permissions?.groupOperations
      || rawGov?.permissions?.channelsAndPlugins,
    );
    const applyGov = Boolean(this.options.secretaries?.[pkg.id]?.applyRecommendedGovernance);
    const allowGov = Boolean(rawGov && (!govElevated || applyGov));
    const settings = { name: text(document.name), identity, avatar: text(document.avatar), bio: text(document.bio),
      tags: document.tags, soul: typeof document.soul === 'string' ? document.soul : '', memory: typeof document.memory === 'string' ? document.memory : '',
      ...(fallbackIdentities !== undefined && { fallbackIdentities }),
      ...(typeof document.dispatchOnly === 'boolean' ? { dispatchOnly: document.dispatchOnly } : {}),
      ...(typeof document.patrolIntervalMinutes === 'number' && Number.isInteger(document.patrolIntervalMinutes) && document.patrolIntervalMinutes >= 0 && document.patrolIntervalMinutes <= 1440
        ? { patrolIntervalMinutes: document.patrolIntervalMinutes } : {}),
      ...(allowGov && rawGov?.approvalMode ? { approvalMode: rawGov.approvalMode } : {}),
      ...(allowGov && rawGov?.permissions ? { permissions: rawGov.permissions } : {}),
    };
    checkTemplateFallbacks([settings]);
    const current = await this.callGroup<RemoteSnapshot | null>('market.secretaries.inspect', { id }).catch(e => {
      if (isVortexError(e) && e.code === 'CONFLICT') return { revision: 'occupied', document: {} };
      throw e;
    });
    const changes = documentDifferences(current ? { ...current.document, memory: undefined } : undefined,
      { ...settings, memory: undefined, ...(current && { marketSource: pkg.id }) });
    const suggestedLocalId = current && changes.length ? await this.suggestedTemplateId('secretary_template', id) : undefined;
    const action = this.change(pkg, ref, current?.revision ?? null, changes, settings, false, { suggestedLocalId });
    if (action === 'replace') {
      this.issue(pkg, 'SECRETARY_ID_OCCUPIED', '同名秘书已有配置或记忆。请填写另一个本机 ID。', 'localId');
    } else if (action === 'create') {
      this.mutations.push(async tx => {
        const applied = await this.callGroup<{ revision: string }>('market.secretaries.create', { id, ...settings }).catch(cause => {
          throw secretaryTemplateCompatibility(cause) ?? cause;
        });
        tx.defer(() => this.callGroup('market.secretaries.rollback', { id, expectedRevision: applied.revision }));
      });
    }
    return true;
  }

  private async providerPreset(pkg: MarketPreviewPackage, release: VerifiedMarketPackage, document: Document, id: string) {
    const prior = this.adopted[pkg.id];
    const copies = new Map(Object.values(this.instances.templateInstances).filter(row =>
      row.resourceType === 'provider_preset' && row.marketId === pkg.id).map(row => [row.localId, row.base]));
    const priorTargets = prior?.targets.filter(ref => ref.kind === 'gateway').map(ref => ref.id) ?? [];
    const explicit = this.options.localIds?.[pkg.id];
    const tiers = Array.isArray(document.tiers) ? document.tiers : [];
    const recorded = explicit && (copies.has(explicit) || priorTargets.includes(explicit));
    const tierIds = tiers.map(tier => checkId(tier?.id));
    const selectedTier = recorded && (tierIds.find(tier => explicit === tier)
      ?? [...tierIds].sort((a, b) => b.length - a.length).find(tier => explicit.endsWith(`-${tier}`)));
    const prefix = selectedTier ? explicit.slice(0, -(selectedTier.length + 1)) : explicit;
    const targets = explicit ? tierIds.length && (!recorded || selectedTier)
      ? tierIds.map(tier => prefix ? `${prefix}-${tier}` : tier) : [explicit]
      : priorTargets.length ? priorTargets : [id];
    const origins = targets.map(target => copies.get(target) ?? (priorTargets.includes(target) ? prior : undefined));
    const live = targets.map(target => this.gatewayRows.some(row => row.id === target));
    if (origins.some((origin, index) => origin && live[index])) {
      if (targets.length === (tierIds.length || 1) && origins.every(origin => sameInstall(origin, pkg)) && live.every(Boolean)) {
        for (const target of targets) {
          const gateway = this.gatewayRows.find(row => row.id === target)!;
          const ref = { kind: 'gateway', id: target } as const;
          this.claim(pkg, ref);
          this.change(pkg, ref, gateway.diskDigest ?? target, [], gateway.diskDigest);
        }
        const defaultIndex = tiers.findIndex(tier => tier?.id === document.default_tier || tier?.name === document.default_tier);
        pkg.defaultGatewayId = targets[Math.max(0, defaultIndex)];
        if (text(this.options.providers?.[pkg.id]?.apiKey)) this.issue(pkg, 'GATEWAY_KEY_USE_OWNER', '请在万径通AI管理已安装网关的凭据。', 'apiKey');
        this.keptPackages.add(pkg.id);
      } else {
        this.issue(pkg, 'PROVIDER_PRESET_LOCAL_OWNED', '请前往万径通AI调整现有网关，或填写新的本机 ID 另装新版。', 'localId');
      }
      return;
    }
    preparePreset(this, pkg, document, id);
    for (const target of pkg.targets) {
      const key = templateReceiptKey('provider_preset', target.id);
      const path = templateDraftPath(this.home, 'provider_preset', target.id), previous = await resourceSnapshot(this.home, path);
      const draft = jsonFile(templateDraft('provider_preset', document));
      this.states.push([key, fileFingerprint(previous), fileFingerprint(draft)]);
      this.mutations.push(tx => tx.write(path, previous, draft));
      this.templateReceipts[key] = templateReceipt(release, 'provider_preset', target.id, {});
    }
  }

  private async template(pkg: MarketPreviewPackage, release: VerifiedMarketPackage, type: TemplateType) {
    const document = templateSource(release, type), id = this.nextId(pkg);
    if (type === 'secretary_template') {
      const { name, description, avatar, soul, memory } = document;
      const depMarketId = typeof document.identity === 'string' && document.identity.trim()
        ? qualify('identity-templates', document.identity)
        : undefined;
      const depPkg = depMarketId ? this.packages.find(item => item.id === depMarketId) : undefined;
      const depLocalId = depPkg?.targets.find(target => target.kind === 'identity')?.id;
      const depResource = depLocalId ? this.resources.find(row => row.kind === 'identity' && row.id === depLocalId) : undefined;
      const ownAvatar = typeof avatar === 'string' && avatar.trim() ? avatar.trim() : undefined;
      const inheritedAvatar = (depResource?.kind === 'identity' ? depResource.avatar?.trim() : undefined)
        || depPkg?.identitySource?.avatar?.trim();
      const previewAvatar = ownAvatar || inheritedAvatar || undefined;
      const rawName = typeof name === 'string' && name.trim() ? name.trim() : undefined;
      const depIdentityName = (depResource?.kind === 'identity' ? depResource.name : undefined) ?? depPkg?.name;
      const resolvedName = rawName && rawName.includes('{identity}')
        ? (() => {
            const cleaned = depIdentityName?.replaceAll('{identity}', '').trim();
            const rendered = cleaned
              ? rawName.replaceAll('{identity}', () => cleaned).trim()
              : rawName.replaceAll('{identity}', '').replace(/\s+/gu, ' ').trim();
            return rendered || depLocalId || undefined;
          })()
        : rawName;
      const rawGov = document.recommendedGovernance && typeof document.recommendedGovernance === 'object' && !Array.isArray(document.recommendedGovernance)
        ? document.recommendedGovernance as NonNullable<NonNullable<MarketPreviewPackage['secretarySource']>['recommendedGovernance']>
        : undefined;
      pkg.secretarySource = {
        ...(rawName ? { name: rawName } : {}),
        ...(resolvedName ? { resolvedName } : {}),
        description: typeof description === 'string' ? description : undefined,
        ...(previewAvatar ? { avatar: previewAvatar } : {}),
        soul: typeof soul === 'string' ? soul : undefined,
        memory: typeof memory === 'string' ? memory : undefined,
        ...(typeof document.dispatchOnly === 'boolean' ? { dispatchOnly: document.dispatchOnly } : {}),
        ...(typeof document.patrolIntervalMinutes === 'number' ? { patrolIntervalMinutes: document.patrolIntervalMinutes } : {}),
        ...(rawGov ? { recommendedGovernance: rawGov, applyRecommendedGovernance: Boolean(this.options.secretaries?.[pkg.id]?.applyRecommendedGovernance) } : {}),
      };
    }
    if (type === 'group_template') {
      const readToolList = (raw: unknown) => Array.isArray(raw)
        ? raw.flatMap((entry) => {
            const rec = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
            return rec && typeof rec.kind === 'string' && typeof rec.id === 'string'
              ? [{ kind: rec.kind, id: rec.id }]
              : [];
          })
        : undefined;
      const rawMembers = Array.isArray(document.members) ? document.members : [];
      const members = rawMembers.flatMap((raw) => {
        const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
        if (!rec || typeof rec.id !== 'string' || typeof rec.name !== 'string') return [];
        const tools = readToolList(rec.tools);
        return [{
          id: rec.id,
          name: rec.name,
          role: text(rec.role),
          identity: text(rec.identity),
          harness: text(rec.harness),
          instructions: text(rec.instructions),
          ...(tools?.length ? { tools } : {}),
        }];
      });
      const sharedTools = readToolList(document.sharedTools);
      const rawPatrol = document.patrol && typeof document.patrol === 'object'
        ? document.patrol as Record<string, unknown>
        : undefined;
      const patrol = rawPatrol
        ? {
            enabled: typeof rawPatrol.enabled === 'boolean' ? rawPatrol.enabled : undefined,
            memberId: text(rawPatrol.memberId),
            intervalMinutes: typeof rawPatrol.intervalMinutes === 'number' ? rawPatrol.intervalMinutes : undefined,
          }
        : undefined;
      const rawIdleWatch = document.idleWatch && typeof document.idleWatch === 'object'
        ? document.idleWatch as Record<string, unknown>
        : undefined;
      const lanes = rawIdleWatch && Array.isArray(rawIdleWatch.lanes)
        ? rawIdleWatch.lanes.flatMap((entry) => {
            const rec = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
            if (!rec || typeof rec.id !== 'string' || !Array.isArray(rec.memberIds)) return [];
            const memberIds = rec.memberIds.filter((mid): mid is string => typeof mid === 'string');
            if (!memberIds.length) return [];
            return [{ id: rec.id, ...(typeof rec.name === 'string' ? { name: rec.name } : {}), memberIds }];
          })
        : undefined;
      const idleWatch = rawIdleWatch
        ? {
            mode: text(rawIdleWatch.mode),
            ...(lanes?.length ? { lanes } : {}),
          }
        : undefined;
      const orgChart = document.orgChart && typeof document.orgChart === 'object' && !Array.isArray(document.orgChart)
        ? document.orgChart
        : undefined;
      pkg.groupSource = {
        description: text(document.description),
        leadMemberId: text(document.leadMemberId),
        rules: text(document.rules),
        ...(sharedTools?.length ? { sharedTools } : {}),
        ...(patrol ? { patrol } : {}),
        ...(idleWatch ? { idleWatch } : {}),
        ...(orgChart ? { orgChart } : {}),
        members,
      };
    }
    if (type === 'provider_preset') {
      const capsRaw = document.capabilities && typeof document.capabilities === 'object'
        ? document.capabilities as Record<string, unknown>
        : undefined;
      const supportedProtocols = Array.isArray(document.supportedProtocols)
        ? document.supportedProtocols.filter((v): v is string => typeof v === 'string')
        : undefined;
      pkg.providerSource = {
        description: text(document.description) ?? text(release.manifest.summary),
        ...(supportedProtocols?.length ? { supportedProtocols } : {}),
        defaultUpstreamUrl: text(document.defaultUpstreamUrl),
        defaultAuthMode: text(document.defaultAuthMode),
        defaultModel: text(document.defaultModel),
        ...(capsRaw ? {
          capabilities: {
            ...(typeof capsRaw.listModels === 'boolean' ? { listModels: capsRaw.listModels } : {}),
            ...(typeof capsRaw.queryQuota === 'boolean' ? { queryQuota: capsRaw.queryQuota } : {}),
            ...(typeof capsRaw.classifyError === 'boolean' ? { classifyError: capsRaw.classifyError } : {}),
          },
        } : {}),
      };
      await this.providerPreset(pkg, release, document, id);
      return;
    }
    const rawCopies = Object.values(this.instances.templateInstances).filter(row => row.resourceType === type && row.marketId === pkg.id);
    const copies: TemplateInstanceReceipt[] = [];
    for (const row of rawCopies) {
      const snap = await nativeTemplateSnapshot(this.home, this.host, { resourceType: type, localId: row.localId }).catch(() => null);
      if (snap) copies.push(row);
    }
    pkg.templateInstances = copies.map(({ bindings: _bindings, ...view }) => view);
    if (copies.length > 1 && !this.options.localIds?.[pkg.id]) {
      this.issue(pkg, 'TEMPLATE_INSTANCE_CHOICE_REQUIRED', '请选择要采用、升级或回传的本机副本。', 'localId');
      return;
    }
    const key = templateReceiptKey(type, id);
    const liveCurrent = await nativeTemplateSnapshot(this.home, this.host, { resourceType: type, localId: id }).catch(() => null);
    const registered = liveCurrent ? this.instances.templateInstances[key] : undefined;
    const ref = { kind: templateTargets[type], id } as const;
    if (registered) {
      if (registered.marketId !== pkg.id) throw error('TEMPLATE_ID_OCCUPIED', '此本机 ID 已用于另一份模板。');
      if (!sameInstall(registered.base, pkg)) {
        if (compareVersion(pkg.version, registered.base.version) > 0) {
          pkg.templateUpgrade = id;
          this.issue(pkg, 'TEMPLATE_UPGRADE_REVIEW_REQUIRED', '请查看所选副本的字段升级。', 'localId');
        } else this.issue(pkg, 'TEMPLATE_DOWNGRADE_BLOCKED', '请选择较新的发行或另装一个副本。', 'localId');
        return;
      }
      this.claim(pkg, ref);
      this.change(pkg, ref, liveCurrent!.revision, [], liveCurrent!.revision);
      return;
    }
    const draftPath = templateDraftPath(this.home, type, id);
    const previousDraft = await resourceSnapshot(this.home, draftPath);
    if (previousDraft && liveCurrent) throw error('TEMPLATE_ID_OCCUPIED', '本机已有同名公开模板，请使用另一个 ID。');
    const bindings: Record<string, string> = {};
    this.claim(pkg, ref);
    const ready = type === 'group_template' ? await this.group(pkg, document, ref, bindings) : await this.secretary(pkg, document, ref, bindings);
    if (!ready) return;
    const draft = jsonFile(templateDraft(type, document));
    this.states.push([key, fileFingerprint(draft)]);
    this.mutations.push(tx => tx.write(draftPath, previousDraft, draft));
    this.templateReceipts[key] = { ...templateReceipt(release, type, id, bindings), updatedAt: new Date().toISOString() };
  }

  async add(release: VerifiedMarketPackage) {
    const manifest = object(release.manifest, 'Market manifest');
    const type = packageTypes.find(value => manifest.type === value);
    if (!type) throw error('RESOURCE_NOT_SUPPORTED', `无法采用 ${release.id} 的资源类型。`);
    const pkg: MarketPreviewPackage = { id: release.id, version: release.version, commit: release.commit_sha,
      type, name: text(manifest.name) ?? release.id, content_sha256: release.content_sha256, dependency_lock: release.dependency_lock, targets: [] };
    this.packages.push(pkg);
    try {
      if (type === 'harness_adapter' || type === 'channel') {
        await this.plugin(pkg, release, type);
        return;
      }
      if (type === 'skill') { await this.skill(pkg, release, manifest); return; }
      if (type === 'mcp') { await this.mcp(pkg, release, manifest); return; }
      if (type === 'identity_template') { await this.identity(pkg, release); return; }
      await this.template(pkg, release, type);
    } catch (e) { this.issues.push(safeIssue(e, pkg.id, this.secrets)); }
  }
}

export class MarketInstaller {
  private readonly secret = randomBytes(32);
  private readonly receipts: string;

  constructor(
    private readonly home: string,
    private readonly catalog: CatalogReader,
    private readonly host: PluginHostBridge,
    private readonly send: typeof fetch = fetch,
    private readonly refresher = new MarketSupplyRefresher(host),
  ) {
    this.receipts = receiptPath(home);
  }

  async adopted(refresh: boolean): Promise<MarketAdoptedView> {
    const state = receiptState(await resourceSnapshot(this.home, this.receipts));
    const copies = await localAdoptedCopies(this.home, state, this.host);
    if (!copies.length) return { copies: [] };
    const catalog = await this.catalog.list(refresh).catch(() => undefined);
    return { copies: adoptedVersions(copies, catalog), ...(!catalog ? { catalogUnavailable: true } : {}) };
  }

  async list(refresh?: boolean, scope?: MarketCaller, types?: MarketPackageType[]): Promise<MarketCatalogView> {
    const all = await this.catalog.list(refresh);
    const adoptedStatus = new Map<string, { copies: number; updates: number }>();
    try {
      const state = receiptState(await resourceSnapshot(this.home, this.receipts));
      const copies = adoptedVersions(await localAdoptedCopies(this.home, state, this.host), all);
      for (const copy of copies) {
        const entry = adoptedStatus.get(copy.base.id) ?? { copies: 0, updates: 0 };
        entry.copies += 1;
        if (copy.update) entry.updates += 1;
        adoptedStatus.set(copy.base.id, entry);
      }
    } catch {
      // Keep remote catalog browsing available even if a sibling plugin cannot be queried.
    }
    const notice = <T extends Pick<CatalogRelease, 'id' | 'version' | 'community'>>(row: T) => {
      const match = row.community && all.revocations && matchCommunityRevocation(all.revocations.revoked_releases,
        all.revocations.revoked_publishers, row.id, row.version, 'any', row.community);
      return { ...row, revocation: match ? { severity: match.severity, reason: match.reason,
        ...('fixed_version' in match && match.fixed_version ? { fixedVersion: match.fixed_version } : {}) } : undefined };
    };
    const annotateItem = <T extends Pick<CatalogRelease, 'id' | 'version' | 'community'>>(row: T) => {
      const base = notice(row);
      const local = adoptedStatus.get(row.id);
      if (!local) return base;
      return {
        ...base,
        local_status: (local.updates > 0 ? 'updatable' : 'installed') as 'installed' | 'updatable',
        local_copies: local.copies,
      };
    };
    const hasCommunityExecutables = all.items.some(row => row.source === 'community' && (row.type === 'channel' || row.type === 'harness_adapter'));
    const show = !hasCommunityExecutables || await marketHost<boolean>(this.host, 'preferences.community');
    if (show && !scope && !types) return { ...all, items: all.items.map(annotateItem), releases: all.releases.map(notice) };
    const root = scope ? marketPolicies[scope.page].root : undefined;
    const items = all.items.filter(item => (!root || root.includes(item.type)) && (!types || types.includes(item.type)) &&
      (show || item.source !== 'community' || item.type !== 'channel' && item.type !== 'harness_adapter'));
    const ids = new Set(items.map(item => item.id));
    const visible = items.map(annotateItem);
    return { ...all, items: visible, releases: all.releases.filter(row => ids.has(row.id)).map(notice),
      rollbacks: all.rollbacks.filter(row => typeof row === 'object' && row !== null && 'id' in row && typeof row.id === 'string' && ids.has(row.id)) };
  }

  private token = (value: unknown) => createHmac('sha256', this.secret).update(fingerprint(value)).digest('hex');

  private async plan(request: MarketPreviewRequest, scope?: MarketCaller) {
    const pin: MarketPin = { id: request.id, version: request.version, commit: request.commit };
    const { catalog_revision, packages } = await this.catalog.resolve(pin);
    const locked = packages.at(-1);
    if (!locked || locked.id !== pin.id || locked.version !== pin.version || locked.commit_sha !== pin.commit) {
      throw error('PIN_MISMATCH', '市场解析结果与请求中的 id、version 或 commit 不同。');
    }
    if (scope) {
      const policy = marketPolicies[scope.page];
      if (!policy.root.includes(locked.manifest.type) || packages.some(pkg => !policy.effects.includes(pkg.manifest.type))) {
        throw forbidden('当前市场书签无权采用该资源或其锁定依赖。');
      }
    }
    const types = packages.map(p => fields(p.manifest).type);
    const usesHarness = types.includes('identity_template') || types.includes('group_template');
    const usesPreset = types.includes('provider_preset');
    const requiredProtocols = packages.flatMap(pkg => pkg.manifest.type === 'identity_template' ? identityRequirements(pkg).requiredProtocol ?? [] : []);
    const [receipt, existing, supply, adapters] = await Promise.all([
      resourceSnapshot(this.home, this.receipts),
      readIdentityCatalog(this.home, [...HOSTED_RESOURCES]),
      usesHarness || usesPreset ? this.refresher.refreshInventory({ forceRefresh: request.options?.forceRefresh, requiredProtocols, gatewayOnly: !usesHarness })
        : emptySupplyInventory(),
      usesPreset ? this.host.callCapability<{ subscriptionTargets: SubscriptionTarget[] }>('gateway', 'gateways.adapters', {})
        : { subscriptionTargets: [] },
    ]);
    const receipts = receiptState(receipt), adopted = receipts.packages;
    const showCommunity = packages.some(pkg => !!pkg.community) && await marketHost<boolean>(this.host, 'preferences.community');
    const plan = new MarketInstallPlan(this.home, this.host, effectiveOptions(adopted, packages, request.options), supply, existing.resources,
      adapters.subscriptionTargets ?? [], adopted, receipts, request.options ?? {}, showCommunity, value => this.token([scope, value]));
    for (const pkg of packages) await plan.add(pkg);
    const target = plan.packages.at(-1)!;
    const purpose = publishedPurpose(locked);
    if (purpose) target.publishedPurpose = purpose.summary;
    const ready = !plan.issues.length && plan.reviews.every(row => row.confirmed) && plan.changes.every(row => row.confirmed)
      && plan.packages.every(row => !row.supplyPlan || supplyReady(row.supplyPlan));
    const preview: MarketPreview = { pin, catalog_revision, target, packages: plan.packages, harnesses: plan.harnesses,
      reviews: plan.reviews, changes: plan.changes, issues: plan.issues, ready, previewId: '', effectiveOptions: plan.displayOptions(),
      gateways: plan.gatewayRows.map(row => ({ id: row.id, name: row.name, protocol: row.protocol,
        supportedProtocols: getGatewaySupportedProtocols(row), entryKind: row.entryKind ?? 'provider',
        authMode: gatewayAuthMode(row), authorized: gatewayAuthorized(row, plan.gatewayRows) })),
      supplyRefresh: usesHarness ? supply.summary : undefined,
    };
    const { forceRefresh: _force, ...stableOptions } = request.options ?? {};
    const { target: _target, supplyRefresh: _refresh, packages: _packages, ...stablePreview } = preview;
    preview.previewId = this.token([stablePreview, plan.packages.map(({ supplyPlan: _supply, ...rest }) => rest),
      stableOptions, scope, plan.states, fileFingerprint(receipt)]);
    if (ready) {
      const next = { ...adopted };
      for (const pkg of plan.packages) {
        if (plan.keptPackages.has(pkg.id)) continue;
        const { id, version, commit, content_sha256, targets } = pkg;
        next[id] = { version, commit, content_sha256, targets, choices: plan.choices(pkg) };
      }
      const saved = jsonFile({ ...receipts, packages: next, skillInstances: { ...receipts.skillInstances, ...plan.skillReceipts },
        mcpInstances: { ...receipts.mcpInstances, ...plan.mcpReceipts },
        identityInstances: { ...receipts.identityInstances, ...plan.identityReceipts },
        templateInstances: { ...receipts.templateInstances, ...plan.templateReceipts } });
      if (fileFingerprint(receipt) !== fileFingerprint(saved)) plan.writeReceipt = tx => tx.write(this.receipts, receipt, saved);
    }
    return { preview, plan };
  }

  async preview(request: MarketPreviewRequest, scope?: MarketCaller) { return (await this.plan(request, scope)).preview; }

  async install(request: MarketInstallRequest, scope?: MarketCaller): Promise<MarketInstallResult> {
    const tx = new MarketInstallTransaction(this.home);
    let secrets: string[] = [];
    try {
      const { preview, plan } = await this.plan({ ...request, options: { ...request.options, forceRefresh: false } }, scope);
      secrets = plan.secrets;
      if (preview.previewId !== request.previewId) throw error('PREVIEW_CHANGED', '安装预览或本机配置已变化，请重新预览。');
      if (!preview.ready) return { ok: false, error: preview.issues[0] ?? { code: 'CONFIRMATION_REQUIRED', message: '请处理安装预览中的待确认项。', retryable: true } };
      for (const run of plan.mutations) await run(tx);
      if (plan.writeReceipt && plan.committedPlugin) {
        const receiptTx = new MarketInstallTransaction(this.home);
        try {
          await plan.writeReceipt(receiptTx);
          await receiptTx.cleanup();
        } catch (cause) {
          await tx.cleanup();
          try { await receiptTx.rollback(); }
          catch (failure) { return { ok: false, error: { ...safeIssue(failure, request.id, secrets), code: 'RECEIPT_RECOVERY_FAILED', retryable: true } }; }
          return { ok: false, error: { ...safeIssue(cause, request.id, secrets), code: 'RECEIPT_COMMIT_FAILED',
            message: '插件已在 Throne 生效。请重新预览相同发行以补记本机收据。', retryable: true } };
        }
      } else if (plan.writeReceipt) await plan.writeReceipt(tx);
      await tx.cleanup();
      if (!plan.keptPackages.has(preview.target.id) && (plan.mutations.length > 0 || Boolean(plan.writeReceipt))) {
        void this.reportInstall(preview.target.id);
      }
      return { ok: true, target: preview.target, packages: preview.packages };
    } catch (e) {
      try { await tx.rollback(); }
      catch (rollback) { return { ok: false, error: { ...safeIssue(rollback, request.id, secrets), code: 'ROLLBACK_INCOMPLETE', retryable: false } }; }
      return { ok: false, error: safeIssue(e, request.id, secrets) };
    }
  }

  private async reportInstall(id: string): Promise<void> {
    const [category, slug, ...rest] = id.split('/');
    if (!category || !slug || rest.length) return;
    try {
      const status = await this.host.callCapability<{ origin?: unknown }>('shiko.core', 'platform.account.status', {}, { pluginId: CORE });
      const rawOrigin = typeof status?.origin === 'string' ? status.origin.trim() : '';
      if (!rawOrigin) return;
      const base = new URL(rawOrigin);
      if (base.protocol !== 'https:' && base.protocol !== 'http:') return;
      const endpoint = new URL(
        `/api/market/items/${encodeURIComponent(category)}/${encodeURIComponent(slug)}/install-ping`,
        base.origin,
      );
      await this.send(endpoint, { method: 'POST', signal: AbortSignal.timeout(5_000) });
    } catch {
      // Best-effort telemetry: never fail or retry a completed local install.
    }
  }
}
