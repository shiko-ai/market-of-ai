import { join } from 'node:path';
import { checkId, directories, identityDocument, object, parseJson, readCatalog, resolveTools } from '@vortex-of-ai/ai-scroll-spec';
import type { Document, Resource, Selection } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketCatalog, VerifiedMarketPackage } from './market-catalog.js';
import { compareVersion } from '@shiko-ai/system-shared';
import { unsafeContributionText } from '@shiko-ai/system-shared';
import type { MarketIssue, MarketProtocol, MarketReview } from '@shiko-ai/system-shared';
import { MarketInstallError, fileFingerprint, fingerprint, jsonFile, resourceSnapshot } from '@shiko-ai/system-shared';
import type { MarketInstallTransaction, FileSnapshot } from '@shiko-ai/system-shared';
import { error, fields, identityProfileState, localSlug, mcpDocument, packageDocument, prepareSkill, qualify, requiresWorkspace, text } from '@shiko-ai/system-shared';
import { normalizeMcpForMarket } from './market-mcp-diff.js';
import { editableDigest, editableFiles, identityReceipt, localOnly, mcpReceipt, skillReceipt } from '@shiko-ai/system-shared';
import type { Installations } from '@shiko-ai/system-shared';
import { evaluateIdentitySupply, supplyDecision, supplyModel, supplyReady, supplySelection } from './market-supply-match.js';
import type { SupplyInventory } from './market-supply-refresh.js';
import type { DependencyChoice, DependencyDelta } from '@shiko-ai/system-shared';

const prefixes = { identity: 'identity-templates', skill: 'skills', mcp: 'mcps', combination: 'combinations' } as const;
const kinds = { identity: 'identity_template', skill: 'skill', mcp: 'mcp' } as const;
type Kind = keyof typeof prefixes;
type State = { path: string; previous?: FileSnapshot; next?: FileSnapshot; allowLinks: boolean };
type Reference = { kind: Kind; marketId: string; owner: VerifiedMarketPackage; binding?: string; added?: boolean; label?: string };

export function dependencyId(kind: Kind, value: unknown) {
  const id = qualify(prefixes[kind], value);
  if (id !== prefixes[kind] + '/' + localSlug(id)) throw error('INVALID_PACKAGE_REF', `引用 ${id} 与依赖类型不符。`);
  return id;
}

export function toolRefs(input: unknown, portable: boolean): Selection[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw error('INVALID_PACKAGE_ENTRY', 'tools 必须是列表。');
  return input.map(raw => {
    const { kind, id, version } = object(raw, '工具引用');
    if (kind !== 'skill' && kind !== 'mcp' && kind !== 'combination') throw error('INVALID_PACKAGE_REF', '工具类型无效。');
    return { kind, id: portable ? dependencyId(kind, id) : checkId(id), ...(typeof version === 'string' && { version }) };
  });
}

export function dependencyBindings(state: Installations, owner: VerifiedMarketPackage, saved?: Record<string, string>) {
  const bindings: Record<string, string> = {};
  for (const { id } of owner.dependency_lock) {
    const kind = Object.entries(prefixes).find(([, prefix]) => id.startsWith(prefix + '/'))?.[0];
    const target = state.packages[id]?.targets.find(ref => ref.kind === kind);
    if (target) bindings[id] = target.id;
  }
  return { ...bindings, ...saved };
}

export function identityRequirements(pkg: VerifiedMarketPackage) {
  const { protocol, authMode, auth_mode } = fields(pkg.manifest.gateway_requirements);
  const requiredProtocol: MarketProtocol | undefined = protocol === 'openai-chat' || protocol === 'openai-responses' || protocol === 'anthropic-messages'
    ? protocol : undefined;
  const mode = authMode ?? auth_mode;
  return { recommendedTargetId: text(pkg.manifest.compat?.target_id), requiredProtocol,
    recommendedAuthMode: mode === 'subscription' || mode === 'api-key' || mode === 'none' ? mode : undefined } as const;
}

export function applySupplyBinding(document: Document, candidate: { harnessId: string; gatewayId?: string; accountId?: string }) {
  document.harness = candidate.harnessId;
  delete document.gateway;
  delete document.accountId;
  if (candidate.gatewayId) document.gateway = candidate.gatewayId;
  else if (candidate.accountId) document.accountId = candidate.accountId;
}

export function dependencyOption<T>(options: Record<string, T> | undefined, id: string) {
  return options && Object.hasOwn(options, id) ? options[id] : undefined;
}

function describeTool(release: VerifiedMarketPackage, kind: 'skill' | 'mcp', reused?: { id: string; source: FileSnapshot }) {
  const pin = `${release.manifest.name} @ ${release.version} · ${release.commit_sha}`;
  const name = reused ? `${reused.id} · ${pin}` : pin;
  if (kind === 'skill') return `${name} · ${reused?.source.kind === 'directory' ? editableFiles(reused.source).length
    : release.files.filter(file => file.path !== 'manifest.json').length}`;
  const raw = reused?.source.kind === 'file' ? object(JSON.parse(reused.source.bytes.toString('utf8')), '本机 MCP')
    : packageDocument(release, release.manifest, 'mcp');
  const url = text(raw.url);
  const target = (url ? URL.canParse(url) ? new URL(url).origin : undefined : text(raw.command));
  return target && !unsafeContributionText(target) ? `${name} · ${target}` : name;
}

export class MarketUpgradeDependencies {
  readonly state: Installations;
  readonly issues: MarketIssue[] = [];
  readonly reviews: MarketReview[] = [];
  private readonly decisions = new Map<string, { delta?: DependencyDelta; id?: string; supply?: unknown }>();
  private readonly files = new Map<string, State>();
  private readonly claimed = new Map<string, string>();
  private readonly preparedTools = new Map<string, Resource>();
  private readonly combinations = new Map<string, { localId: string; added?: boolean; delta: DependencyDelta }>();
  private readonly confirmations: Set<string>;

  constructor(private readonly home: string, state: Installations, private readonly packages: VerifiedMarketPackage[],
    private readonly owner: VerifiedMarketPackage, private readonly inventory: SupplyInventory | undefined,
    private readonly options: Record<string, DependencyChoice> | undefined, confirmations: string[] | undefined,
    private readonly sign: (value: unknown) => string, private readonly mcpBase?: MarketCatalog['mcpBase']) {
    this.state = structuredClone(state);
    this.confirmations = new Set(confirmations);
  }

  issue(code: string, message: string, packageId = this.owner.id, params?: MarketIssue['params']) {
    this.issues.push({ code, message, packageId, params, retryable: true });
  }

  review(kind: MarketReview['kind'], label: string, value: string, scope: unknown, detail?: MarketReview['detail']) {
    const confirmationId = this.sign(['upgrade-review', this.owner.id, this.owner.commit_sha, kind, scope]);
    this.reviews.push({ confirmationId, kind, packageId: this.owner.id, label, value, detail, confirmed: this.confirmations.has(confirmationId) });
    return confirmationId;
  }

  get deltas() { return [...this.decisions.values()].flatMap(row => row.delta ? [row.delta] : []); }
  get ready() { return !this.issues.length && this.reviews.every(row => row.confirmed)
    && this.deltas.every(row => row.confirmed && (!row.supplyPlan || supplyReady(row.supplyPlan))); }

  decision() {
    return {
      dependencies: [...this.decisions].map(([key, { id, delta, supply }]) => [key, id, delta?.action, delta?.confirmationId, delta?.confirmed, supply]),
      reviews: this.reviews.map(row => [row.confirmationId, row.confirmed]),
      files: [...this.files.values()].map(row => [row.path, fileFingerprint(row.previous), row.next && fileFingerprint(row.next)]),
    };
  }

  async apply(tx: MarketInstallTransaction) {
    for (const row of this.files.values()) {
      if (fileFingerprint(await resourceSnapshot(this.home, row.path, row.allowLinks)) !== fileFingerprint(row.previous)) {
        throw error('LOCAL_RESOURCE_CHANGED', '依赖在预览后发生了变化。');
      }
    }
    for (const row of this.files.values()) if (row.next) await tx.write(row.path, row.previous, row.next);
  }

  async checkCombinations() {
    if (!this.combinations.size) return;
    const { resources } = await readCatalog(this.home, ['combination', 'skill', 'mcp']);
    const catalog = [...resources, ...this.preparedTools.values()];
    for (const [marketId, { localId, added, delta }] of this.combinations) {
      const { tools, issues } = resolveTools(catalog, [{ kind: 'combination', id: localId }]);
      for (const { code, details } of issues) {
        const id = text(details?.id) ?? localId;
        this.issue(code, `工具组合 ${localId} 的工具 ${id} 无法使用。`, marketId, { id, combination: localId });
      }
      const scope = tools.map(({ tool }) => [tool.kind, tool.id, tool.targetId, tool.digest]);
      const plan = this.decisions.get(marketId)!;
      plan.supply = scope;
      if (added && !issues.length) {
        plan.delta = delta;
        delta.confirmationId = this.review('tools', '确认挂载工具组合', localId, [marketId, localId, scope],
          { code: 'TOOL_COMBINATION_ATTACH', params: { id: localId } });
        delta.confirmed = this.confirmations.has(delta.confirmationId);
      }
    }
  }

  private locked(ref: Reference) {
    const { kind, marketId, owner } = ref;
    if (kind === 'combination') return;
    const pin = owner.dependency_lock.find(row => row.id === marketId);
    const release = pin && this.packages.find(row => row.id === marketId && row.version === pin.version &&
      row.commit_sha === pin.commit_sha && row.content_sha256 === pin.content_sha256 && row.manifest.type === kinds[kind]);
    if (!release) throw error('DEPENDENCY_NOT_LOCKED', `缺少 ${marketId} 的已校验锁定版本。`);
    return release;
  }

  private path(kind: Kind, id: string) { return join(this.home, directories[kind], kind === 'skill' ? id : id + '.json'); }

  private claim(path: string, marketId: string, localId: string) {
    const existing = this.claimed.get(path);
    if (existing && existing !== marketId) {
      this.issue('DEPENDENCY_TARGET_CONFLICT', `依赖 ${existing} 和 ${marketId} 都指向本机副本 ${localId}。请重新选择副本。`,
        marketId, { localId, packages: [existing, marketId] });
      return false;
    }
    this.claimed.set(path, marketId);
    return true;
  }

  async retain(kind: Kind, marketId: string, id: string) {
    const localId = checkId(id), path = this.path(kind, localId);
    if (!this.claim(path, marketId, localId)) return;
    if (!this.files.has(path)) {
      const allowLinks = kind === 'skill';
      this.files.set(path, { path, allowLinks, previous: await resourceSnapshot(this.home, path, allowLinks) });
    }
    return localId;
  }

  bindingEvidence(kind: Kind, localId: string) {
    const file = this.files.get(this.path(kind, localId));
    return [localId, fileFingerprint(file?.next ?? file?.previous)];
  }

  private async suggested(kind: Kind, base: string) {
    const stem = base.replace(/-\d+$/, '') || base;
    for (let index = 2; index < 1_000; index++) {
      const suffix = `-${index}`;
      const id = checkId(stem.slice(0, 64 - suffix.length).replace(/-+$/, '') + suffix);
      if (this.claimed.has(this.path(kind, id)) || await resourceSnapshot(this.home, this.path(kind, id), kind === 'skill')) continue;
      if (kind === 'identity' && !['none', 'empty'].includes(await identityProfileState(this.home, id))) continue;
      return id;
    }
    throw error('LOCAL_ID_COLLISION', `无法分配 ${base} 的本机副本 ID。`);
  }

  remove(kind: Kind, marketId: string, versionFrom?: string) {
    if (!this.decisions.has(marketId)) this.decisions.set(marketId, {
      delta: { marketId, kind, action: 'remove', name: localSlug(marketId), versionFrom, confirmed: true },
    });
  }

  async resolve(ref: Reference): Promise<string | undefined> {
    const existing = this.decisions.get(ref.marketId);
    if (existing) {
      if (ref.label && existing.delta && !existing.delta.referencedBy?.includes(ref.label)) {
        (existing.delta.referencedBy ??= []).push(ref.label);
      }
      return existing.id;
    }
    try {
      return await this.planReference(ref);
    } catch (e) {
      this.issue(e instanceof MarketInstallError ? e.code : 'DEPENDENCY_NOT_READY',
        e instanceof MarketInstallError ? e.message : `无法准备依赖 ${ref.marketId}。`, ref.marketId, { id: ref.marketId });
      return undefined;
    }
  }

  private async planReference(ref: Reference) {
    const { marketId, kind, binding, added } = ref;
    const release = this.locked(ref), choice = dependencyOption(this.options, marketId);
    const slug = localSlug(marketId), name = release?.manifest.name ?? slug;
    const plan: { id?: string; delta?: DependencyDelta; supply?: unknown } = {};
    const delta: DependencyDelta = { marketId, kind, action: 'add', name, confirmed: true, versionTo: release?.version,
      referencedBy: ref.label ? [ref.label] : undefined };
    this.decisions.set(marketId, plan);
    const copies = kind === 'identity' ? this.state.identityInstances : kind === 'skill' ? this.state.skillInstances
      : kind === 'mcp' ? this.state.mcpInstances : {};
    const allowLinks = kind === 'skill';
    const origins = Object.values(copies).filter(row => row.marketId === marketId).map(row => row.localId).sort();
    let candidate = checkId(choice?.localId ?? binding ?? origins[0] ?? slug);
    let path = this.path(kind, candidate), previous = await resourceSnapshot(this.home, path, allowLinks);
    if (!previous && !choice?.localId) {
      for (const id of origins) {
        const alternate = this.path(kind, id), snapshot = await resourceSnapshot(this.home, alternate, allowLinks);
        if (!snapshot) continue;
        candidate = id; path = alternate; previous = snapshot;
        break;
      }
    }
    const sameOrigin = !!previous && copies[candidate]?.marketId === marketId;
    if (kind === 'combination') {
      if (choice?.action === 'skip') {
        plan.delta = { ...delta, action: 'missing-local' };
        return;
      }
      if (!previous) {
        plan.delta = { ...delta, action: 'missing-local', confirmed: false };
        this.issue('COMBINATION_MISSING_LOCAL', `本机缺少工具组合 ${candidate}。请选择现有组合或跳过挂载。`, marketId, { id: candidate });
        return;
      }
      if (previous.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '同名工具组合必须为普通文件。');
      parseJson('combination', candidate, JSON.parse(previous.bytes.toString('utf8')));
      if (!this.claim(path, marketId, candidate)) return;
      plan.id = candidate;
      delta.targetLocalId = candidate;
      this.combinations.set(marketId, { localId: candidate, added, delta });
      this.files.set(path, { path, previous, allowLinks });
      return candidate;
    }
    const installed = sameOrigin ? copies[candidate] : undefined;
    const newer = !!installed && compareVersion(release!.version, installed.base.version) > 0;
    if (newer) {
      Object.assign(delta, { action: 'upgrade', targetLocalId: candidate, versionFrom: installed.base.version });
      plan.delta = delta;
    }
    if (choice?.action === 'skip' && (!previous || added && !newer)) {
      plan.delta = delta;
      return;
    }
    if (choice?.action === 'keep-existing' && !previous) throw error('DEPENDENCY_NOT_READY', `找不到要复用的本机依赖 ${candidate}。`);
    if (previous && choice?.action !== 'save-as-new' &&
      (choice?.action === 'keep-existing' || choice?.action === 'skip' || binding === candidate && !choice || sameOrigin && (!newer || !choice))) {
      if (kind === 'skill' && previous.kind !== 'directory' || kind !== 'skill' && previous.kind !== 'file')
        throw error('LOCAL_RESOURCE_UNSAFE', '已有依赖的文件类型无效。');
      if (previous.kind === 'file') parseJson(kind as 'mcp' | 'identity', candidate, JSON.parse(previous.bytes.toString('utf8')));
      if (!this.claim(path, marketId, candidate)) return;
      plan.id = candidate;
      delta.targetLocalId = candidate;
      if ((added || choice?.action === 'keep-existing') && kind !== 'identity') {
        plan.delta = delta;
        delta.confirmationId = this.review('tools', '确认挂载工具', describeTool(release!, kind, { id: candidate, source: previous }),
          [marketId, candidate, fileFingerprint(previous), release!.commit_sha],
          { code: 'TOOL_KEEP_EXISTING', params: { id: candidate, package: marketId } });
        delta.confirmed = this.confirmations.has(delta.confirmationId);
      }
      this.files.set(path, { path, previous, allowLinks });
      return candidate;
    }
    if (sameOrigin && kind === 'identity' && choice?.action !== 'save-as-new') {
      throw error('IDENTITY_MERGE_REQUIRED', '请单独复核已安装身份的字段升级，或另存新副本。');
    }
    const profile = kind === 'identity' ? await identityProfileState(this.home, candidate) : 'none';
    if (profile === 'unsafe') throw error('LOCAL_RESOURCE_UNSAFE', '身份浏览器资料目录不可安全复用。');
    const collision = !!previous && !sameOrigin;
    const requestedSave = choice?.action === 'save-as-new';
    if (collision || profile === 'populated') {
      const suggestedLocalId = await this.suggested(kind, candidate);
      if (collision) delta.collision = { existingLocalId: candidate, suggestedLocalId, canKeepExisting: !!previous };
      if (requestedSave || (!choice && !previous && profile === 'populated')) {
        candidate = suggestedLocalId; path = this.path(kind, candidate); previous = undefined;
      } else if (profile === 'populated') {
        this.review('auth', '确认复用已有浏览器资料', candidate, ['browser-profile', marketId, candidate, fileFingerprint(previous)],
          { code: 'BROWSER_PROFILE_REUSE', params: { id: candidate } });
      }
    }
    if (!this.claim(path, marketId, candidate)) return;
    plan.delta = delta;
    plan.id = candidate;
    delta.targetLocalId = candidate;
    const token = this.sign(['upgrade-dependency', this.owner.id, this.owner.commit_sha, marketId, release!.content_sha256,
      candidate, fileFingerprint(previous), choice?.action, choice?.workspace]);
    delta.confirmationId = token;
    delta.confirmed = this.confirmations.has(token) && (!collision || !previous || choice?.action === 'install');
    if (kind === 'mcp') {
      const raw = packageDocument(release!, release!.manifest, 'mcp');
      delta.requiresWorkspace = requiresWorkspace(raw);
      delta.requiresAuthorization = ['headers', 'env'].some(key => Object.values(fields(raw[key])).some(value =>
        value !== null && typeof value === 'object' && Object.hasOwn(value, '$secret')));
    }
    const next = kind === 'identity' ? await this.prepareIdentity(release!, candidate, previous, choice, plan, delta)
      : await this.prepareTool(release!, kind, candidate, previous, choice);
    if (kind !== 'identity') {
      const review = this.review('tools', '确认新增或替换工具', describeTool(release!, kind), [token, next && fileFingerprint(next)],
        { code: 'TOOL_INSTALL_OR_REPLACE', params: { id: candidate, package: marketId } });
      if (!collision || !previous) {
        delta.confirmationId = review;
        delta.confirmed = this.confirmations.has(review);
      }
    }
    if (next) {
      this.files.set(path, { path, previous, next, allowLinks });
      this.state.packages[marketId] = { version: release!.version, commit: release!.commit_sha, content_sha256: release!.content_sha256,
        targets: [{ kind, id: candidate }] };
    }
    return candidate;
  }

  private async prepareTool(release: VerifiedMarketPackage, kind: 'skill' | 'mcp', id: string, previous: FileSnapshot | undefined,
    choice: DependencyChoice | undefined) {
    const copy = (kind === 'skill' ? this.state.skillInstances : this.state.mcpInstances)[id];
    const approved = copy?.marketId === release.id ? copy.base : undefined;
    if (kind === 'skill') {
      if (previous && previous.kind !== 'directory') throw error('LOCAL_RESOURCE_UNSAFE', '同名 Skill 必须为目录。');
      if (previous && approved && editableDigest(editableFiles(previous)) !== approved.approvedEditableDigest) {
        throw error('SKILL_MERGE_REQUIRED', 'Skill 存在本机改动，请在单独合并中逐项复核。');
      }
      const { skill, snapshot } = await prepareSkill(release, release.manifest, id);
      this.preparedTools.set(`skill:${id}`, skill);
      this.state.skillInstances[id] = skillReceipt(release, id, snapshot);
      if (!previous) return snapshot;
      const files = new Set(snapshot.files.map(file => file.path));
      return { ...snapshot, directories: [...new Set([...snapshot.directories, ...previous.directories.filter(localOnly)])].sort(),
        files: [...snapshot.files, ...previous.files.filter(file => localOnly(file.path) && !files.has(file.path))] };
    }
    const raw = packageDocument(release, release.manifest, 'mcp');
    if (previous && previous.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '同名 MCP 必须为普通文件。');
    const before = previous && object(JSON.parse(previous.bytes.toString('utf8')), '本机 MCP');
    if (before && approved) {
      const savedWorkspace = this.state.mcpInstances[id]?.resolvedWorkspace;
      const archived = await this.mcpBase?.({ id: release.id, ...approved }).catch(() => undefined);
      const baseline = archived && packageDocument(archived, archived.manifest, 'mcp');
      if (!baseline || fingerprint(normalizeMcpForMarket(baseline, before, localSlug(release.id), id, savedWorkspace)) !== approved.approvedEditableDigest)
        throw error('MCP_MERGE_REQUIRED', 'MCP 存在本机改动，请在单独合并中逐项复核。');
    }
    const { document, resolvedWorkspace } = await mcpDocument(raw, id, choice?.workspace ?? this.state.mcpInstances[id]?.resolvedWorkspace);
    if (before) {
      if (Object.hasOwn(before, 'targetId')) document.targetId = before.targetId;
      else delete document.targetId;
    }
    this.preparedTools.set(`mcp:${id}`, parseJson('mcp', id, document));
    this.state.mcpInstances[id] = mcpReceipt(release, id, raw, resolvedWorkspace);
    return { ...jsonFile(document), ...(previous && { mode: previous.mode }) };
  }

  private async prepareIdentity(release: VerifiedMarketPackage, id: string, previous: FileSnapshot | undefined, choice: DependencyChoice | undefined,
    plan: { supply?: unknown }, delta: DependencyDelta) {
    if (previous && previous.kind !== 'file') throw error('LOCAL_RESOURCE_UNSAFE', '同名身份必须为普通文件。');
    const source = packageDocument(release, release.manifest, 'identity'), tools: Selection[] = [], bindings: Record<string, string> = {};
    for (const tool of toolRefs(source.tools, true)) {
      const localId = await this.resolve({ kind: tool.kind, marketId: tool.id, owner: release, added: true, label: release.manifest.name });
      if (localId) { tools.push({ ...tool, id: localId }); bindings[tool.id] = localId; }
    }
    const targetModel = text(source.model), targetReasoningEffort = text(source.reasoningEffort);
    if ((targetModel && unsafeContributionText(targetModel)) || (targetReasoningEffort && unsafeContributionText(targetReasoningEffort))) {
      throw error('INVALID_IDENTITY_FIELD', '公开模型能力含有本机路径或凭据。');
    }
    const inventory = this.inventory;
    if (!inventory) throw error('SUPPLY_REQUIRED', '缺少身份供给清单。');
    const sign = (value: unknown) => this.sign(['upgrade-dependency-supply', this.owner.id, this.owner.commit_sha, value]);
    const supply = evaluateIdentitySupply({ mode: 'install', subjectId: release.id, targetCommit: release.commit_sha,
      ...identityRequirements(release), targetModel, targetReasoningEffort, userChoice: choice?.supplyChoice,
      confirmations: [...this.confirmations], requiresSkills: tools.some(tool => tool.kind === 'skill'),
      requiresMcp: tools.some(tool => tool.kind === 'mcp') }, inventory, sign);
    delta.supplyPlan = supply;
    plan.supply = supplyDecision(supply, inventory);
    const selected = supplySelection(supply);
    if (!selected || supply.status === 'no-supply') {
      this.issue('SUPPLY_REQUIRED', supply.summaryMessage, release.id);
      return;
    }
    if (!previous && selected.confirmationId) {
      delta.confirmationId = selected.confirmationId;
      delta.confirmed = selected.confirmed;
    }
    const old = previous && object(JSON.parse(previous.bytes.toString('utf8')), '本机身份');
    const document = Object.fromEntries(['specVersion', 'name', 'description', 'systemPrompt', 'categories', 'tags']
      .filter(key => source[key] !== undefined).map(key => [key, source[key]]));
    applySupplyBinding(document, selected);
    const next = identityDocument(id, { ...document, model: supplyModel(supply), reasoningEffort: targetReasoningEffort,
      tools, avatar: old?.avatar, permissionMode: old?.permissionMode }, { preservePublicLabels: true });
    if (old && Object.hasOwn(old, 'userTags')) next.userTags = old.userTags;
    this.state.identityInstances[id] = { ...identityReceipt(release, id), bindings };
    return { ...jsonFile(next), ...(previous && { mode: previous.mode }) };
  }
}
