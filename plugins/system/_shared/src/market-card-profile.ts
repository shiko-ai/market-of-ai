import type { VerifiedMarketPackage } from './market-catalog-format.js';
import { isPurposeTemplate, type PurposeTemplateType } from './market-template-purpose.js';

export type MarketCardProfile =
  | { kind: 'identity_template'; harness: string; model?: string; reasoning_effort?: string;
      gateway?: string; tool_count: number; has_system_prompt: boolean; avatar?: string }
  | { kind: 'secretary_template'; identity_id: string; identity_name?: string; has_soul: boolean; has_memory_template: boolean; avatar?: string }
  | { kind: 'group_template'; member_count: number; lead_name?: string; identity_count: number; patrol_enabled: boolean };

const entry = { identity_template: 'identity', secretary_template: 'secretary', group_template: 'group' } as const;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;

function templateFile(pkg: VerifiedMarketPackage, type: PurposeTemplateType) {
  if (pkg.manifest.type !== type) return;
  return pkg.files.find(file => file.mode !== '120000' && file.path === pkg.manifest.entrypoints[entry[type]]);
}

export function sealedPurposeTemplate(pkg: VerifiedMarketPackage, type: PurposeTemplateType) {
  const file = templateFile(pkg, type);
  if (file) return record(JSON.parse(utf8.decode(file.bytes)));
}

export function publishedPurpose(pkg: VerifiedMarketPackage) {
  if (!isPurposeTemplate(pkg.manifest.type)) return;
  const file = templateFile(pkg, pkg.manifest.type);
  if (!file) return;
  const source = utf8.decode(file.bytes);
  const doc = record(JSON.parse(source));
  return { name: pkg.manifest.name, summary: typeof doc.description === 'string' ? doc.description : pkg.manifest.summary,
    commit: pkg.commit_sha, fileName: file.path, bytes: file.bytes.length, source };
}

export function sealedIdentityName(pkg: VerifiedMarketPackage) {
  return text(sealedPurposeTemplate(pkg, 'identity_template')?.name);
}

export function sealedIdentityAvatar(pkg: VerifiedMarketPackage) {
  return text(sealedPurposeTemplate(pkg, 'identity_template')?.avatar);
}

export function deriveCardProfile(pkg: VerifiedMarketPackage): MarketCardProfile | undefined {
  const { type, compat } = pkg.manifest;
  if (!isPurposeTemplate(type)) return;
  const doc = sealedPurposeTemplate(pkg, type);
  if (!doc) return;
  if (type === 'identity_template') {
    const harness = text(doc.harness) ?? text(compat.target_id);
    if (!harness) return;
    const avatar = text(doc.avatar);
    return { kind: type, harness, model: text(doc.model), reasoning_effort: text(doc.reasoningEffort), gateway: text(doc.gateway),
      tool_count: Array.isArray(doc.tools) ? doc.tools.length : 0, has_system_prompt: !!text(doc.systemPrompt),
      ...(avatar ? { avatar } : {}) };
  }
  if (type === 'secretary_template') {
    const identity = text(doc.identity);
    if (!identity) return;
    const identity_id = identity.startsWith('identity-templates/') ? identity : 'identity-templates/' + identity;
    const avatar = text(doc.avatar);
    return { kind: type, identity_id, has_soul: !!text(doc.soul), has_memory_template: !!text(doc.memory),
      ...(avatar ? { avatar } : {}) };
  }
  if (!Array.isArray(doc.members)) return;
  const members = doc.members.map(record);
  const leader = members.find(member => member.id === doc.leadMemberId);
  const identities = new Set(members.map(member => text(member.identity)?.replace(/^identity-templates\//, '')).filter(Boolean));
  return { kind: type, member_count: members.length, lead_name: text(leader?.name), identity_count: identities.size,
    patrol_enabled: record(doc.patrol).enabled === true };
}
