import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { marketCatalogCacheDir } from '@vortex-of-ai/ai-scroll-spec';
import { communityBuildSchema, communityMaterialSchema, communityPublisherSchema, communityRevocationsSchema, communitySpkiSha256,
  type SignedCommunityRevocations } from '@vortex-of-ai/ai-tide-core';
import type { MarketPin } from '@shiko-ai/system-shared';
import {
  marketRepo, checkClosure, checkManifest, checkSuccessor, fullCommit, hash, manifestSchema, packageDigest, pinSchema,
  readIndex, releaseKey, requireCatalog, withdrawn, mcpUpstreamSchema, skillForkSchema, skillUpstreamSchema,
  packageId, type MarketManifest, type MarketPackageFile, type MarketResolved, type CatalogIndex, type CatalogRelease, type VerifiedMarketPackage,
} from '@shiko-ai/system-shared';
import { sealedSkillEntry } from '@shiko-ai/system-shared';
import { deriveCardProfile, sealedIdentityAvatar, sealedIdentityName, type MarketCardProfile } from '@shiko-ai/system-shared';
import { isPurposeTemplate } from '@shiko-ai/system-shared';
import type { TemplateType } from '@shiko-ai/system-shared';

export type { MarketManifest, MarketPackageFile, MarketResolved, VerifiedMarketPackage } from '@shiko-ai/system-shared';
type InstallationItem = CatalogIndex['items'][number] & { type: MarketManifest['type'] };
type CatalogItemWithProfile = InstallationItem & { card_profile?: MarketCardProfile };
export type { MarketPin } from '@shiko-ai/system-shared';

const exec = promisify(execFile);
const official = 'https://github.com/' + marketRepo + '.git';
const accepted = 'refs/shiko/market/accepted';
const emptySha = '0'.repeat(40);
const utf8 = new TextDecoder('utf-8', { fatal: true });
// Match the Market intake package budget.
const maxPackageBytes = 100 * 1024 ** 2;
export class MarketFetchError extends Error {}

async function git(dir: string, ...args: string[]): Promise<Buffer> {
  const maxBuffer = args[0] === 'cat-file' && args[1] === 'blob' ? maxPackageBytes : 64 * 1024 ** 2;
  const result = await exec('git', ['--no-replace-objects', '-C', dir, ...args], {
    encoding: 'buffer', maxBuffer, timeout: 90_000, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return result.stdout;
}
function safePath(name: string) {
  return !!name && !path.win32.isAbsolute(name) && !/[\\:\x00-\x1f\x7f]/.test(name) &&
    name.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}
function checkLinks(files: MarketPackageFile[]) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const directories = new Set<string>();
  for (const file of files) {
    for (let dir = path.posix.dirname(file.path); dir !== '.'; dir = path.posix.dirname(dir)) directories.add(dir);
  }
  for (const link of files.filter(file => file.mode === '120000')) {
    let components = link.path.split('/'), location = '', hops = 0;
    while (components.length) {
      location = path.posix.join(location, components.shift()!);
      const current = byPath.get(location);
      if (current?.mode === '120000') {
        const target = utf8.decode(current.bytes);
        requireCatalog(target && !path.win32.isAbsolute(target) && !/[\\:\x00-\x1f]/.test(target), 'Market 包内链接无效 ' + link.path);
        const destination = path.posix.join(path.posix.dirname(location), target);
        requireCatalog(safePath(destination) && ++hops <= 40, 'Market 包内链接越界或循环 ' + link.path);
        components = [...destination.split('/'), ...components];
        location = '';
      } else {
        requireCatalog(directories.has(location) || (current && !components.length), 'Market 包内链接目标不存在 ' + link.path);
      }
    }
  }
}

/** The desktop reads only Git objects. The accepted ref moves after a complete catalog validation. */
export class MarketCatalog {
  private readonly cache: string;
  private readonly source: string;
  private readonly documents = new Map<string, CatalogIndex>();
  private readonly projections = new WeakMap<CatalogIndex, Promise<CatalogItemWithProfile[]>>();
  private readonly refs = new WeakMap<CatalogIndex, { tip: string; revocations?: SignedCommunityRevocations }>();
  private initializing?: Promise<void>;
  private refreshing?: Promise<CatalogIndex>;

  constructor(homeDir: string, source = process.env.SHIKO_MARKET_REPO || official,
    private readonly verifyRevocations?: (value: SignedCommunityRevocations) => Promise<unknown>) {
    requireCatalog(source === official || path.isAbsolute(source), 'SHIKO_MARKET_REPO 必须为只读 Git 检出或 Market 官方地址');
    this.cache = marketCatalogCacheDir(homeDir);
    this.source = source;
  }

  private async initialize() {
    try { await access(path.join(this.cache, 'HEAD')); } catch {
      await mkdir(this.cache, { recursive: true });
      await git(this.cache, 'init', '--bare', '--quiet', '.');
    }
  }
  private async current() {
    return (await git(this.cache, 'for-each-ref', '--format=%(objectname)', accepted)).toString().trim();
  }
  private async document(commit: string): Promise<CatalogIndex> {
    const known = this.documents.get(commit);
    if (known) return known;
    const [index, taxonomy] = await Promise.all(['manifest.json', 'taxonomy.json'].map(file => git(this.cache, 'cat-file', 'blob', commit + ':' + file)));
    const value = readIndex(index, taxonomy);
    let revocations: SignedCommunityRevocations | undefined;
    if (value.revocations) {
      const [bytes, signature] = await Promise.all(['revocations.json', 'revocations.json.sig']
        .map(file => git(this.cache, 'cat-file', 'blob', commit + ':' + file)));
      const { sha256, ...registered } = value.revocations;
      requireCatalog(hash(bytes) === sha256 && signature.length === 64 &&
        isDeepStrictEqual(registered, communityRevocationsSchema.parse(JSON.parse(utf8.decode(bytes)))),
      'Market 目录和签名吊销载荷不一致');
      revocations = { catalogHeadSha: commit, payload: bytes.toString('base64'), signature: signature.toString('base64') };
    }
    this.refs.set(value, { tip: commit, revocations });
    this.documents.clear();
    this.documents.set(commit, value);
    return value;
  }
  private async refresh(): Promise<CatalogIndex> {
    const incoming = 'refs/shiko/market/incoming/' + randomUUID();
    const sourceRef = this.source === official ? 'refs/heads/main' : 'HEAD';
    try {
      // Fetch into a private ref so simultaneous processes cannot change each other's candidate.
      await git(this.cache, '-c', 'gc.auto=0', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
        '--', this.source, sourceRef + ':' + incoming);
    } catch (cause) {
      throw new MarketFetchError('Market Git 取件失败，请检查目录或网络后重试。' + (cause instanceof Error ? ' ' + cause.message : ''), { cause });
    }
    try {
      const tip = fullCommit.parse((await git(this.cache, 'rev-parse', '--verify', incoming + '^{commit}')).toString().trim());
      const candidate = await this.document(tip);
      // Compare-and-swap the ref. A competing sync may already have advanced the accepted revision.
      for (;;) {
        const prior = await this.current();
        if (prior === tip) return candidate;
        if (prior) checkSuccessor(await this.document(prior), candidate);
        const revocations = this.refs.get(candidate)?.revocations;
        if (revocations) await this.verifyRevocations?.(revocations);
        try {
          await git(this.cache, 'update-ref', accepted, tip, prior || emptySha);
          return candidate;
        } catch (error) {
          if (prior === await this.current()) throw error;
        }
      }
    } finally {
      await git(this.cache, 'update-ref', '-d', incoming);
    }
  }
  private async snapshot(refresh: boolean): Promise<CatalogIndex> {
    this.initializing ??= this.initialize().finally(() => { this.initializing = undefined; });
    await this.initializing;
    if (!refresh) {
      const tip = await this.current();
      if (tip) return this.document(tip);
    }
    if (!this.refreshing) this.refreshing = this.refresh().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  async list(refresh = false) {
    const index = await this.snapshot(refresh);
    let projection = this.projections.get(index);
    if (!projection) {
      projection = this.projectItems(index);
      this.projections.set(index, projection);
    }
    const items = await projection;
    return structuredClone({ ...index, items, item_count: items.length,
      releases: index.releases.filter(row => packageId.safeParse(row.id).success),
      rollbacks: index.rollbacks.filter(row => packageId.safeParse(row.id).success) });
  }

  async acceptedIndex(refresh = false): Promise<CatalogIndex> {
    return structuredClone(await this.snapshot(refresh));
  }

  async acceptedPackage(id: string, refresh = false): Promise<{ item: CatalogIndex['items'][number]; pkg: VerifiedMarketPackage } | null> {
    const root = await this.snapshot(refresh);
    const item = root.items.find(row => row.id === id);
    if (!item) return null;
    const release = root.releases.find(row => releaseKey(row) === releaseKey(item) && row.commit_sha === item.commit_sha);
    if (!release || withdrawn(release, root.rollbacks)) return null;
    const pkg = await this.readPackage(release);
    return { item: structuredClone(item), pkg };
  }

  // Catalog rows and names are tied to the same verified release and dependency lock.
  private async projectItems(index: CatalogIndex): Promise<CatalogItemWithProfile[]> {
    const releases = new Map(index.releases.map(row => [releaseKey(row), row]));
    const packages = new Map<CatalogRelease, Promise<VerifiedMarketPackage>>();
    const packageAt = (release: CatalogRelease) => {
      let sealed = packages.get(release);
      if (!sealed) {
        sealed = this.readPackage(release);
        packages.set(release, sealed);
      }
      return sealed;
    };
    const items: CatalogItemWithProfile[] = [];
    for (const row of index.items) {
      if (row.type === 'scenario' || row.type === 'judge') continue;
      const { card_profile: _unverified, ...metadata } = row;
      const item: InstallationItem = { ...metadata, type: row.type };
      let profile: MarketCardProfile | undefined;
      if (isPurposeTemplate(item.type)) {
        try {
          const row = releases.get(releaseKey(item));
          requireCatalog(row && row.commit_sha === item.commit_sha && row.content_sha256 === item.content_sha256,
            '卡片对应的活动版本与发行记录不一致');
          const pkg = await packageAt(row);
          requireCatalog(pkg.manifest.type === item.type, '卡片资源类型与封存原件不一致');
          checkClosure(row, pkg.manifest, releases);
          profile = deriveCardProfile(pkg);
          if (profile?.kind === 'secretary_template') {
            const identityId = profile.identity_id;
            const pin = row.dependency_lock.find(dep => dep.id === identityId);
            const locked = pin && releases.get(releaseKey(pin));
            if (locked && locked.commit_sha === pin.commit_sha && locked.content_sha256 === pin.content_sha256) {
              const identityPkg = await packageAt(locked).catch(() => undefined);
              if (identityPkg) {
                profile.identity_name = sealedIdentityName(identityPkg);
                if (!profile.avatar) {
                  const depAvatar = sealedIdentityAvatar(identityPkg);
                  if (depAvatar) profile.avatar = depAvatar;
                }
              }
            }
          }
        } catch {
          // The basic catalog remains usable when a sealed composition cannot be verified.
          profile = undefined;
        }
      }
      items.push(profile ? { ...item, card_profile: profile } : item);
    }
    return items;
  }
  private async readPackage(row: CatalogRelease): Promise<VerifiedMarketPackage> {
    const tree = await git(this.cache, 'ls-tree', '-r', '-z', row.commit_sha, '--', row.id);
    const prefix = row.id + '/';
    const entries = utf8.decode(tree).split('\0').filter(Boolean).map(line => {
      const tab = line.indexOf('\t');
      const [mode, type, oid] = line.slice(0, tab).split(' ');
      const name = line.slice(tab + 1);
      requireCatalog(tab >= 0 && type === 'blob' && /^(100644|100755|120000)$/.test(mode) &&
        fullCommit.safeParse(oid).success && name.startsWith(prefix) && safePath(name.slice(prefix.length)),
        row.id + ' 包含不支持的文件对象或路径');
      return { mode, oid, path: name.slice(prefix.length) };
    });
    const files: MarketPackageFile[] = [];
    for (let i = 0; i < entries.length; i += 8) {
      files.push(...await Promise.all(entries.slice(i, i + 8).map(async f => ({
        path: f.path, mode: f.mode, bytes: await git(this.cache, 'cat-file', 'blob', f.oid),
      }))));
    }
    requireCatalog(packageDigest(files, row.dependency_lock) === row.content_sha256, releaseKey(row) + ' 的文件或 dependency_lock 摘要不匹配');
    checkLinks(files);
    const regular = new Map(files.filter(f => f.mode !== '120000').map(f => [f.path, f]));
    const data = regular.get('manifest.json');
    requireCatalog(data, row.id + ' 缺少普通文件 manifest.json');
    const manifest = manifestSchema.parse(JSON.parse(utf8.decode(data.bytes)));
    requireCatalog(manifest.id === row.id && manifest.version === row.version, releaseKey(row) + ' 的包内 id 或 version 不匹配');
    checkManifest(manifest);
    if (manifest.type === 'skill' && manifest.entrypoints.skill === sealedSkillEntry) {
      const payload = files.filter(f => f.path.startsWith('payload/')).map(f => ({ ...f, path: f.path.slice(8) }));
      requireCatalog(regular.has('readme.md') && files.length === payload.length + 2, row.id + ' 的包元数据与 Skill payload 未隔离');
      checkLinks(payload);
      const upstream = manifest.upstream === undefined ? undefined : skillUpstreamSchema.parse(manifest.upstream);
      const fork = manifest.forked_from === undefined ? undefined : skillForkSchema.parse(manifest.forked_from);
      requireCatalog(isDeepStrictEqual(upstream, row.upstream) && isDeepStrictEqual(fork, row.forked_from) &&
        (!upstream || packageDigest(payload, []) === upstream.subtree_sha256), row.id + ' 的封存来源或 payload 摘要不一致');
    } else if (manifest.type === 'mcp' && ((manifest.upstream && typeof manifest.upstream === 'object' && 'origin' in manifest.upstream) || row.upstream)) {
      const upstream = mcpUpstreamSchema.parse(manifest.upstream);
      const fork = manifest.forked_from === undefined ? undefined : skillForkSchema.parse(manifest.forked_from);
      requireCatalog(isDeepStrictEqual(upstream, row.upstream) && isDeepStrictEqual(fork, row.forked_from), row.id + ' 的 MCP 封存来源与发行不符');
    }
    const source = manifest.owner_github === 'official' ? 'official' : 'community';
    requireCatalog(!row.source || source === row.source, row.id + ' 的包来源与发行不符');
    for (const name of Object.values(manifest.entrypoints)) {
      const rel = path.posix.normalize(name);
      requireCatalog(safePath(rel) && regular.has(rel), row.id + ' 入口缺少包内普通文件 ' + name);
    }
    return { ...structuredClone(row), source, manifest, files };
  }

  private async communityPackage(verified: VerifiedMarketPackage, root: CatalogIndex) {
    const release = verified.community, ref = this.refs.get(root), manifest = verified.manifest;
    requireCatalog(release && ref?.revocations, '社区可执行发行缺少经审核的身份或吊销信息');
    requireCatalog(release.native_plugin_id === manifest.native_plugin_id && release.owner_github_id === manifest.owner_github_id &&
      release.owner_namespace_slug === manifest.owner_namespace_slug && release.target_id === manifest.compat.target_id,
    '社区插件的封存身份与目录记录不符');
    const registry = communityPublisherSchema.parse(JSON.parse(utf8.decode(await git(this.cache, 'cat-file', 'blob',
      ref.tip + ':publishers/' + release.owner_github_id + '.json'))));
    const key = registry.keys.find(row => row.spki_sha256 === release.signer_spki_sha256);
    const pem = verified.files.find(file => file.path === manifest.entrypoints.publisher_key && file.mode !== '120000')?.bytes;
    requireCatalog(registry.owner_github_id === release.owner_github_id && registry.owner_namespace_slug === release.owner_namespace_slug &&
      key && pem && utf8.decode(pem).trim() === key.spki_pem.trim() && communitySpkiSha256(key.spki_pem) === release.signer_spki_sha256,
    '社区发行公钥与发布者登记不符');
    return communityMaterialSchema.parse({ pin: { id: verified.id, version: verified.version, commit: verified.commit_sha },
      release, publisherPem: key.spki_pem, publisherKeyStatus: key.status, ownerGithub: registry.owner_github, build: communityBuildSchema.parse(manifest.provenance),
      egressHosts: manifest.compat.egress_hosts, revocations: ref.revocations });
  }

  /** Withdrawal does not make an installed merge ancestor unreadable. */
  async approvedBase(input: MarketPin & { content_sha256: string }, type: 'skill' | 'mcp' | 'identity_template' | TemplateType): Promise<VerifiedMarketPackage> {
    const pin = pinSchema.parse(input);
    const read = async (refresh: boolean) => {
      const index = await this.snapshot(refresh);
      const row = index.releases.find(release => releaseKey(release) === releaseKey(pin) && release.commit_sha === pin.commit);
      requireCatalog(row && row.content_sha256 === input.content_sha256, '未找到匹配安装记录的 Market 封存版本');
      const pkg = await this.readPackage(row);
      requireCatalog(pkg.manifest.type === type, '安装记录的基线与资源类型不一致');
      return pkg;
    };
    try { return await read(false); } catch { return read(true); }
  }
  skillBase(input: MarketPin & { content_sha256: string }) { return this.approvedBase(input, 'skill'); }
  mcpBase(input: MarketPin & { content_sha256: string }) { return this.approvedBase(input, 'mcp'); }
  identityBase(input: MarketPin & { content_sha256: string }) { return this.approvedBase(input, 'identity_template'); }
  templateBase(input: MarketPin & { content_sha256: string }, type: TemplateType) { return this.approvedBase(input, type); }
  async resolve(input: MarketPin): Promise<MarketResolved> {
    const pin = pinSchema.parse(input);
    const root = await this.snapshot(true);
    const active = new Map(root.items.map(item => [item.id, item]));
    const releases = new Map(root.releases.map(row => [releaseKey(row), row]));
    requireCatalog(active.has(pin.id), 'Market id 未上架或已下架 ' + pin.id);
    const selected = releases.get(releaseKey(pin));
    requireCatalog(selected, 'Market version 未发行 ' + releaseKey(pin));
    requireCatalog(selected.commit_sha === pin.commit, 'Market commit 与封存版本不匹配 ' + releaseKey(pin));
    const packages = new Map<string, VerifiedMarketPackage>(), visiting = new Set<string>();
    const visit = async (row: CatalogRelease): Promise<void> => {
      const existing = packages.get(row.id);
      if (existing) {
        requireCatalog(existing.version === row.version && existing.commit_sha === row.commit_sha, 'Market 依赖版本冲突 ' + row.id);
        return;
      }
      requireCatalog(!visiting.has(row.id), 'Market 循环依赖 ' + row.id);
      requireCatalog(!withdrawn(row, root.rollbacks), releaseKey(row) + ' 已撤回');
      requireCatalog(active.has(row.id), row.id + ' 已下架');
      visiting.add(row.id);
      const verified = await this.readPackage(row);
      if (verified.source === 'community' && ['channel', 'harness_adapter'].includes(verified.manifest.type)) {
        requireCatalog(row.id === pin.id && row.dependency_lock.length === 0, '普通资源不可隐式采用社区可执行插件');
        verified.communityMaterial = await this.communityPackage(verified, root);
      }
      const latest = active.get(row.id)!;
      if (latest.version === row.version) {
        requireCatalog(latest.source === verified.source && latest.type === verified.manifest.type &&
          latest.owner_github === verified.manifest.owner_github && isDeepStrictEqual(latest.dependencies, verified.manifest.dependencies) &&
          isDeepStrictEqual(latest.compat, verified.manifest.compat) && isDeepStrictEqual(latest.entrypoints, verified.manifest.entrypoints),
          row.id + ' 的包描述与活动索引不一致');
      }
      checkClosure(row, verified.manifest, releases);
      const pins = new Map(row.dependency_lock.map(dep => [dep.id, dep]));
      for (const id of new Set(Object.values(verified.manifest.dependencies).flat())) await visit(releases.get(releaseKey(pins.get(id)!))!);
      visiting.delete(row.id);
      packages.set(row.id, verified);
    };
    await visit(selected);
    return { catalog_revision: root.catalog_revision, packages: [...packages.values()] };
  }
}
