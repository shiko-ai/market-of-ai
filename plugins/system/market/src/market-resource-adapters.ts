import { posix } from 'node:path';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, type Document } from '@vortex-of-ai/ai-scroll-spec';
import {
  error, fields, localOnly, packageDocument, qualify, templateSource,
  type MarketSecretaryGovernance, type VerifiedMarketPackage,
} from '@shiko-ai/system-shared';

const owners = {
  skill: ['tooling', 'skills', 'skill'],
  mcp: ['tooling', 'mcps', 'mcp'],
  identity_template: ['identities', 'identities', 'identity'],
  group_template: ['groups', 'templates', 'group-template'],
  secretary_template: ['groups', 'secretaries', 'secretary'],
} as const;
export type ResourceType = keyof typeof owners;
export const marketResourceKind = (type: ResourceType) => owners[type][2];
export type IdentityBindings = { harness?: string; targetId?: string; gateway?: string; accountId?: string; permissionMode?: string };

export interface MarketResourceExportResult {
  exists: boolean;
  revision: string | null;
  document: Document | null;
  excludedFields: readonly string[];
  localBindings?: IdentityBindings;
  localMeta?: { targetId?: string; cwd?: string; secretKeys: string[]; readOnlyNative?: boolean };
  readOnlyNative?: boolean;
}
export interface MarketResourceApplyResult { revision: string; warning?: string; secretKeys?: string[] }
export type ResourceApplyOptions = {
  initialBindings?: { harness: string; gateway?: string; accountId?: string; permissionMode?: string };
  initialMemberHarnesses?: Record<string, string>;
  initialLocalOptions?: MarketSecretaryGovernance & { memory?: string };
  metadata?: { name?: string; description?: string; targetId?: string };
  workspace?: string;
};

export function exportMarketResource(host: PluginHostBridge, type: ResourceType, id: string) {
  const [capability, method] = owners[type];
  return host.callCapability<MarketResourceExportResult>(capability, `market.${method}.export`, { id: checkId(id) });
}

export function applyMarketResource(host: PluginHostBridge, type: ResourceType, id: string, document: Document,
  expectedRevision: string | null, options?: ResourceApplyOptions) {
  const [capability, method] = owners[type];
  return host.callCapability<MarketResourceApplyResult>(capability, `market.${method}.apply`, { id, document, expectedRevision, ...options });
}

export async function exportMarketTemplate(host: PluginHostBridge, type: 'group_template' | 'secretary_template', id: string) {
  const result = await exportMarketResource(host, type, id);
  return result.exists && result.document ? { revision: result.revision, document: result.document } : null;
}

export function skillPackageFiles(pkg: VerifiedMarketPackage) {
  const entry = pkg.manifest.entrypoints.skill;
  if (!entry || posix.basename(entry) !== 'SKILL.md') throw error('INVALID_PACKAGE_ENTRY', 'Skill 入口必须是 SKILL.md。');
  const prefix = posix.dirname(entry) === '.' ? '' : posix.dirname(entry) + '/';
  return pkg.files.filter(file => file.path.startsWith(prefix)).flatMap(file => {
    const path = file.path.slice(prefix.length);
    if (localOnly(path) || path.split('/').some(part => part.startsWith('.env')) || path === 'manifest.json') return [];
    return [{ ...file, path }];
  });
}

export function packageResourceDocument(pkg: VerifiedMarketPackage, type: ResourceType): Document {
  if (type === 'skill') return { files: Object.fromEntries(skillPackageFiles(pkg).map(file => {
    if (file.mode === '120000') throw error('INVALID_SKILL', `AI之手的 Skill 安装不支持符号链接：${file.path}`);
    return [file.path, { contentBase64: file.bytes.toString('base64'), mode: file.mode }];
  })) };
  if (type === 'group_template' || type === 'secretary_template') return templateSource(pkg, type);
  return packageDocument(pkg, pkg.manifest, type === 'mcp' ? 'mcp' : 'identity');
}

export type ResourceBindings = Readonly<Record<string, string>>;
export const dependenciesOf = (pkg: VerifiedMarketPackage) => {
  const ids = new Set(Object.values(pkg.manifest.dependencies).flat());
  return pkg.dependency_lock.filter(entry => ids.has(entry.id));
};

function applyBindings(document: Document, bindings: ResourceBindings, strict: boolean) {
  function ref(category: string, value: unknown, required = strict) {
    const id = qualify(category, value);
    if (Object.hasOwn(bindings, id)) return bindings[id];
    if (required) throw error('DEPENDENCY_NOT_LOCKED', `缺少已锁定的依赖 ${id}。`);
    return value;
  }
  function references(source: Document): Document {
    const result = { ...source };
    if (result.identity) result.identity = ref('identity-templates', result.identity);
    if (Array.isArray(result.fallbackIdentities)) {
      result.fallbackIdentities = result.fallbackIdentities.map(value => ref('identity-templates', value, false));
    }
    if (result.fallbackIdentityHints && typeof result.fallbackIdentityHints === 'object' && !Array.isArray(result.fallbackIdentityHints)) {
      result.fallbackIdentityHints = Object.fromEntries(Object.entries(result.fallbackIdentityHints).map(([id, hint]) => {
        return [String(ref('identity-templates', id, false)), hint];
      }));
    }
    for (const key of ['tools', 'sharedTools']) {
      const selections = result[key];
      if (!Array.isArray(selections)) continue;
      result[key] = selections.map(value => {
        const tool = fields(value);
        if (tool.kind === 'skill' || tool.kind === 'mcp') return { ...tool, id: ref(tool.kind === 'skill' ? 'skills' : 'mcps', tool.id) };
        if (strict) throw error('INVALID_PACKAGE_REF', '市场工具依赖必须是 Skill 或 MCP。');
        return value;
      });
    }
    return result;
  }
  const mapped = references(document);
  if (Array.isArray(mapped.members)) mapped.members = mapped.members.map(member => references(fields(member)));
  return mapped;
}

export function boundDocument(type: ResourceType, id: string, source: Document, bindings: ResourceBindings, strict = true): Document {
  if (type === 'skill') return source;
  if (type === 'mcp') return { ...source, id };
  const { id: _sourceId, updatedAt: _timestamp, ...mapped } = applyBindings(source, bindings, strict);
  if (type === 'identity_template') {
    const { recommendedPermissionMode: _permission, ...identity } = mapped;
    return { ...identity, id };
  }
  return mapped;
}

