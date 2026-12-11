import { marketStateDir, object } from '@vortex-of-ai/ai-scroll-spec';
import { join } from 'node:path';
import type { VerifiedMarketPackage } from './market-catalog-format.js';
import { mcpUpstreamSchema, packageDigest, pinSchema, skillUpstreamSchema } from './market-catalog-format.js';
import type { MarketIdentityOptions, MarketProviderOptions, MarketResourceRef } from './market-install-contract.js';
import { MarketInstallError, fingerprint, type FileSnapshot, type InstallFile } from './market-install-files.js';
import type { IdentityInstanceReceipt } from './market-identity-types.js';
import type { McpInstanceReceipt } from './market-mcp-types.js';
import type { SkillGitMode, SkillInstanceReceipt } from './market-skill-types.js';
import { templateReceiptKey, templateTargets, templateTypes, type TemplateInstanceReceipt, type TemplateType } from './market-template-types.js';

type InstalledChoices = {
  harnesses?: Record<string, string>;
  identity?: MarketIdentityOptions;
  provider?: Omit<MarketProviderOptions, 'apiKey'>;
  routes?: Record<string, Record<string, string>>;
  workspace?: string;
};
export type StoredIdentityInstance = IdentityInstanceReceipt & { bindings?: Record<string, string> };
export type Installed = Record<string, { version: string; commit: string; content_sha256: string; targets: MarketResourceRef[]; choices?: InstalledChoices }>;
export type { InstalledChoices };
export interface Installations {
  schemaVersion: 2;
  packages: Installed;
  skillInstances: Record<string, SkillInstanceReceipt>;
  mcpInstances: Record<string, McpInstanceReceipt>;
  identityInstances: Record<string, StoredIdentityInstance>;
  templateInstances: Record<string, TemplateInstanceReceipt>;
}
export type SkillTree = Extract<FileSnapshot, { kind: 'directory' }>;
export const receiptPath = (home: string) => join(marketStateDir(home), 'installations.json');

function legacyInstances(packages: Installed, kind: 'skill' | 'mcp' | 'identity') {
  const instances: Record<string, IdentityInstanceReceipt> = {};
  const category = kind === 'identity' ? 'identity-templates/' : kind + 's/';
  const ambiguous = new Set<string>();
  for (const [id, record] of Object.entries(packages)) {
    if (!id.startsWith(category) || !pinSchema.safeParse({ id, version: record?.version, commit: record?.commit }).success) continue;
    for (const { id: localId, kind: ref } of record.targets ?? []) {
      if (ref !== kind || ambiguous.has(localId)) continue;
      if (Object.hasOwn(instances, localId)) { delete instances[localId]; ambiguous.add(localId); continue; }
      const { version, commit, content_sha256 } = record;
      instances[localId] = { localId, marketId: id, base: { version, commit, content_sha256 } };
    }
  }
  return instances;
}

function legacyTemplates(packages: Installed) {
  const copies: Installations['templateInstances'] = {}, ambiguous = new Set<string>();
  for (const [marketId, record] of Object.entries(packages)) {
    const type = templateTypes.find(value => marketId.startsWith(value.replace('_', '-') + 's/'));
    if (!type || !pinSchema.safeParse({ id: marketId, version: record?.version, commit: record?.commit }).success) continue;
    const refs = record.targets?.filter(ref => ref.kind === templateTargets[type]);
    if (refs?.length !== 1) continue;
    const { id: localId } = refs[0], key = templateReceiptKey(type, localId);
    if (ambiguous.has(key)) continue;
    if (Object.hasOwn(copies, key)) { delete copies[key]; ambiguous.add(key); continue; }
    const { version, commit, content_sha256 } = record;
    copies[key] = { resourceType: type, localId, marketId, base: { version, commit, content_sha256 } };
  }
  return copies;
}

export function receiptState(snapshot: FileSnapshot | undefined): Installations {
  if (!snapshot) return { schemaVersion: 2, packages: {}, skillInstances: {}, mcpInstances: {}, identityInstances: {}, templateInstances: {} };
  if (snapshot.kind !== 'file') throw new MarketInstallError('LOCAL_RESOURCE_UNSAFE', '市场安装记录无效。');
  const raw = object(JSON.parse(snapshot.bytes.toString('utf8')), 'installations');
  const packages = (raw.schemaVersion === 2 ? object(raw.packages, 'packages') : raw) as Installed;
  return {
    schemaVersion: 2, packages,
    skillInstances: (raw.skillInstances === undefined ? legacyInstances(packages, 'skill') : object(raw.skillInstances, 'skillInstances')) as Installations['skillInstances'],
    mcpInstances: (raw.mcpInstances === undefined ? legacyInstances(packages, 'mcp') : object(raw.mcpInstances, 'mcpInstances')) as Installations['mcpInstances'],
    identityInstances: (raw.identityInstances === undefined ? legacyInstances(packages, 'identity') : object(raw.identityInstances, 'identityInstances')) as Installations['identityInstances'],
    templateInstances: (raw.templateInstances === undefined ? legacyTemplates(packages) : object(raw.templateInstances, 'templateInstances')) as Installations['templateInstances'],
  };
}

export function identityReceipt(pkg: VerifiedMarketPackage, localId: string): IdentityInstanceReceipt {
  return { localId, marketId: pkg.id, base: { version: pkg.version, commit: pkg.commit_sha, content_sha256: pkg.content_sha256 } };
}

export function templateReceipt(pkg: VerifiedMarketPackage, resourceType: TemplateType, localId: string, bindings: Record<string, string>): TemplateInstanceReceipt {
  return { ...identityReceipt(pkg, localId), resourceType, bindings };
}

export const localOnly = (name: string) => name.split('/').some(part => part === '.DS_Store' || part.toLowerCase() === '.git' || part.startsWith('.shiko-'));
export const editableFiles = (tree: SkillTree) => tree.files.filter(file => !localOnly(file.path));
export const gitMode = (file: InstallFile): SkillGitMode => file.link ? '120000' : file.mode & 0o100 ? '100755' : '100644';
export const editableDigest = (files: InstallFile[]) => packageDigest(files.map(file => ({ ...file, mode: gitMode(file) })), []);

export function skillReceipt(pkg: VerifiedMarketPackage, localId: string, approved: SkillTree): SkillInstanceReceipt {
  const upstream = pkg.upstream && skillUpstreamSchema.parse(pkg.upstream);
  return { localId, marketId: pkg.id, base: { version: pkg.version, commit: pkg.commit_sha, content_sha256: pkg.content_sha256,
    approvedEditableDigest: editableDigest(editableFiles(approved)), ...(upstream ? { upstream } : {}) },
    ...(pkg.forked_from ? { forkedFrom: pkg.forked_from } : {}) };
}

export function mcpReceipt(pkg: VerifiedMarketPackage, localId: string, approved: unknown, resolvedWorkspace?: string): McpInstanceReceipt {
  const upstream = pkg.upstream && mcpUpstreamSchema.parse(pkg.upstream);
  return { localId, marketId: pkg.id, base: { version: pkg.version, commit: pkg.commit_sha, content_sha256: pkg.content_sha256,
    approvedEditableDigest: fingerprint(approved), ...(upstream ? { upstream } : {}) }, ...(resolvedWorkspace ? { resolvedWorkspace } : {}) };
}
