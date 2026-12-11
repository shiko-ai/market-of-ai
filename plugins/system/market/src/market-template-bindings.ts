import { checkId, object } from '@vortex-of-ai/ai-scroll-spec';
import type { Document, Selection } from '@vortex-of-ai/ai-scroll-spec';
import { isVortexError } from '@vortex-of-ai/ai-law-contracts';
import { error } from '@shiko-ai/system-shared';
import { publicTemplate, roleFields } from '@shiko-ai/system-shared';
import type { McpValue } from '@shiko-ai/system-shared';
import type { TemplateType } from '@shiko-ai/system-shared';
import { dependencyId } from './market-upgrade-dependencies.js';

export type TemplateReference = { kind: 'identity' | Selection['kind']; id: string; slot: string; label?: string };
const privatePrefix = '\x00local:';
const isPrivate = (value: unknown) => typeof value === 'string' && value.startsWith(privatePrefix);

export function containsPrivateTemplateRef(value: McpValue): boolean {
  if (Array.isArray(value)) return value.some(containsPrivateTemplateRef);
  return isPrivate(value) || !!value && typeof value === 'object' && Object.values(value).some(containsPrivateTemplateRef);
}

export function mapTemplateRefs(type: TemplateType, document: Document, map: (ref: TemplateReference) => string | undefined): Document {
  const result = { ...document };
  const tools = (value: unknown, slot: string, label?: string) => Array.isArray(value) ? value.flatMap((raw, index) => {
    const tool = object(raw, '模板工具');
    const { kind, id } = tool;
    if (typeof id !== 'string' || (kind !== 'skill' && kind !== 'mcp' && kind !== 'combination'))
      throw error('INVALID_TEMPLATE_FIELD', '工具引用无效。');
    const next = map({ kind, id, slot: `${slot}.${index}`, label });
    return next ? [{ ...tool, id: next }] : [];
  }) : value;
  const identity = (row: Document, slot: string, label?: string) => {
    if (typeof row.identity === 'string') {
      const mapped = map({ kind: 'identity', id: row.identity, slot: `${slot}.identity`, label });
      if (mapped) row.identity = mapped;
      else delete row.identity;
    }
    if (Array.isArray(row.fallbackIdentities)) row.fallbackIdentities = row.fallbackIdentities.flatMap((id, index) => {
      if (typeof id !== 'string') throw error('INVALID_TEMPLATE_FIELD', '备选身份引用无效。');
      return map({ kind: 'identity', id, slot: `${slot}.fallbackIdentities.${index}`, label }) ?? [];
    });
    return row;
  };
  if (type === 'secretary_template') return identity(result, 'secretary');
  if (type !== 'group_template') return result;
  if (result.sharedTools !== undefined) result.sharedTools = tools(result.sharedTools, 'sharedTools', '项目组共享工具');
  if (Array.isArray(result.members)) {
    const members = result.members.map(raw => ({ ...object(raw, '项目组成员') }));
    result.members = members.map(member => {
      const authored = typeof member.name === 'string' ? member.name : undefined;
      const label = members.some(row => row !== member && row.name === authored) && typeof member.id === 'string' ? member.id : authored;
      const slot = 'members.' + String(member.id);
      if (member.tools !== undefined) member.tools = tools(member.tools, slot + '.tools', label);
      return identity(member, slot, label);
    });
  }
  return result;
}

export function portableLocalTemplate(type: TemplateType, source: Document, approved: Document, bindings: Record<string, string>) {
  const spelling = new Map<string, string>();
  const bySlot = new Map<string, string>();
  mapTemplateRefs(type, approved, ({ kind, id, slot }) => {
    const marketId = dependencyId(kind, id);
    spelling.set(marketId, id);
    bySlot.set(slot, marketId);
    return id;
  });
  return mapTemplateRefs(type, publicTemplate(type, source), ({ kind, id, slot }) => {
    const prior = bySlot.get(slot);
    const marketId = prior && bindings[prior] === id ? prior
      : Object.keys(bindings).find(key => bindings[key] === id && key === dependencyId(kind, key.split('/').at(-1)));
    if (marketId) return spelling.get(marketId) ?? marketId.split('/').at(-1);
    if (kind === 'combination') return id;
    return privatePrefix + id;
  });
}

export function marketReferences(type: TemplateType, document: Document) {
  const references: Array<TemplateReference & { marketId: string }> = [];
  mapTemplateRefs(type, document, ref => {
    if (!isPrivate(ref.id)) references.push({ ...ref, marketId: dependencyId(ref.kind, ref.id) });
    return ref.id;
  });
  return references;
}

function toolScopes(document: Document) {
  const seats = new Map((Array.isArray(document.members) ? document.members : []).map((row: Document) => [String(row.id), String(row.name)]));
  const scopes = new Map<string, { kind: Selection['kind']; shared: boolean; seats: Set<string> }>();
  for (const ref of marketReferences('group_template', document)) {
    if (ref.kind === 'identity') continue;
    const scope = scopes.get(ref.marketId) ?? { kind: ref.kind, shared: false, seats: new Set<string>() };
    if (ref.slot.startsWith('sharedTools.')) {
      scope.shared = true;
      for (const id of seats.keys()) scope.seats.add(id);
    } else {
      scope.seats.add(ref.slot.split('.')[1]);
    }
    scopes.set(ref.marketId, scope);
  }
  return { seats, scopes };
}

export function expandedToolScopes(previous: Document, next: Document) {
  const before = toolScopes(previous), after = toolScopes(next);
  return [...after.scopes].flatMap(([id, scope]) => {
    const prior = before.scopes.get(id);
    if (!prior) return [];
    const addedSeats = [...scope.seats].filter(seat => !prior.seats.has(seat));
    const newlyShared = scope.shared && !prior.shared;
    if (!newlyShared && !addedSeats.length) return [];
    const seats = (addedSeats.length ? addedSeats : [...scope.seats]).map(seat => after.seats.get(seat) || seat);
    return [{ id, seats, kind: scope.kind, shared: scope.shared }];
  });
}

export function nativeTemplateBindings(type: TemplateType, document: Document, bindings: Record<string, string | undefined>) {
  return mapTemplateRefs(type, document, ({ kind, id }) => isPrivate(id) ? checkId(id.slice(privatePrefix.length)) : bindings[dependencyId(kind, id)]);
}

export function checkTemplateFallbacks(rows: readonly Document[]) {
  for (const row of rows) {
    const fallback = row.fallbackIdentities;
    if (!Array.isArray(fallback)) continue;
    if (typeof row.identity === 'string' && fallback.includes(row.identity))
      throw error('FALLBACK_SELF_IDENTITY', '备选身份不能包含当前主身份。');
    if (fallback.length > 8 || new Set(fallback).size !== fallback.length)
      throw error('INVALID_TEMPLATE_FIELD', '备选身份必须唯一，且最多 8 个。');
  }
}

export function secretaryTemplateCompatibility(cause: unknown) {
  if (!isVortexError(cause) || cause.code !== 'INVALID_ARGUMENT' || !Array.isArray(cause.details?.issues)) return;
  const unknownFields = cause.details.issues.some(issue => issue?.code === 'unrecognized_keys'
    && typeof issue.message === 'string' && /fallbackIdentities|dispatchOnly/.test(issue.message));
  if (unknownFields) return error('SECRETARY_TEMPLATE_FIELDS_UNSUPPORTED', '当前「如AI所书」版本尚不支持这两个秘书模板字段。请保留本机值或升级插件后再试。');
}

export function mergeNativeMembers(next: Document[], previous: Document[]) {
  const byId = new Map(previous.map(member => [member.id, member]));
  return next.flatMap(member => {
    const old = byId.get(member.id);
    const binding = member.identity || member.harness ? {} : old?.identity ? { identity: old.identity }
      : old?.harness ? { harness: old.harness } : undefined;
    if (!binding) return [];
    const combined = { ...old };
    for (const key of roleFields) delete combined[key];
    return [{ ...combined, ...member, ...binding }];
  });
}

export function cleanRemovedSeats(group: Document) {
  const memberIds = new Set((group.members as Document[]).map(member => member.id));
  if (!memberIds.has(group.leadMemberId)) throw error('TEMPLATE_LEAD_REQUIRED', '项目组领队必须仍在所选成员列表中。');
  if (group.patrol && typeof group.patrol === 'object' && !Array.isArray(group.patrol)) {
    const patrol = { ...group.patrol } as Document;
    if (patrol.memberId && !memberIds.has(patrol.memberId)) {
      group.patrol = { ...patrol, enabled: false };
      delete (group.patrol as Document).memberId;
    }
  }
  const idleWatch = group.idleWatch as Document | undefined;
  if (Array.isArray(idleWatch?.lanes)) {
    group.idleWatch = { ...idleWatch, lanes: idleWatch.lanes.map(raw => {
      const lane = object(raw, '空闲巡检分线');
      return { ...lane, memberIds: Array.isArray(lane.memberIds) ? lane.memberIds.filter(id => memberIds.has(id)) : [] };
    }).filter(lane => lane.memberIds.length) };
  }
}
