import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { directories, type Selection } from '@vortex-of-ai/ai-scroll-spec';
import { z } from '@vortex-of-ai/ai-tide-core';
import type { HarnessCapabilities } from '@vortex-of-ai/ai-law-contracts';
import type { MarketPackageResolver as MarketCatalog, VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { assessmentManifestType, assessmentSubjectType, type MarketPin } from '@shiko-ai/system-shared';
import { resourceSnapshot } from '@shiko-ai/system-shared';
import { error, fields, mcpDocument, packageDocument, prepareSkill, qualify, text } from '@shiko-ai/system-shared';
import { editableDigest, editableFiles, receiptPath, receiptState, type Installations } from '@shiko-ai/system-shared';
import { fullCommit } from '@shiko-ai/system-shared';
import { checkedSkill, type AssessmentSkill } from './market-assessment-skill.js';
import { readIdentityCatalog } from '@shiko-ai/system-shared';
import type { AssessmentUsedItem } from './market-assessment-telemetry.js';

export type EvaluationRpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
export interface Registration { id: string; targetId: string; available: boolean; granted: boolean; entryPath: string }
export interface RuntimeLocation {
  harness: Registration;
  ref: { identity: string } | { harness: string };
  model?: string;
  reasoningEffort?: string;
  tools?: Selection[];
  capabilities?: HarnessCapabilities;
}

const nonempty = z.string().trim().min(1);
const memberSchema = z.object({ id: nonempty, name: nonempty, role: nonempty, identity: nonempty });
const groupSchema = z.object({ name: nonempty, leadMemberId: nonempty, rules: z.string().default(''),
  members: z.array(memberSchema).min(2) });
type Member = z.infer<typeof memberSchema>;
const missing = (detail: string) => error('EVAL_IDENTITY_MISSING', detail);
const failedTool = (id: string) => error('EVAL_TOOLS_REQUIRED', '找不到与封存版本逐项相符的本机工具：' + id);
const pkgPin = (pkg: VerifiedMarketPackage) => ({ item_id: pkg.id, version: pkg.version, commit_sha: pkg.commit_sha });
const used = (pkg: VerifiedMarketPackage, type: AssessmentUsedItem['type'], role: AssessmentUsedItem['role']) =>
  ({ item_id: pkg.id, commit_sha: pkg.commit_sha, type, role });
const matches = (row: { marketId: string; base: { version: string; commit: string; content_sha256: string } }, pkg: VerifiedMarketPackage) =>
  row.marketId === pkg.id && row.base.version === pkg.version && row.base.commit === pkg.commit_sha &&
  row.base.content_sha256 === pkg.content_sha256;

function locked(packages: VerifiedMarketPackage[], owner: VerifiedMarketPackage, id: string, type: VerifiedMarketPackage['manifest']['type']) {
  const pkg = packages.find(row => row.id === id && row.manifest.type === type);
  if (!pkg || !owner.dependency_lock.some(row => row.id === id && row.version === pkg.version &&
      row.commit_sha === pkg.commit_sha && row.content_sha256 === pkg.content_sha256)) {
    throw missing('封存版本缺少精确匹配的依赖：' + id);
  }
  return pkg;
}

async function toolSelection(home: string, pkg: VerifiedMarketPackage, saved: Installations, cwd: string, localId?: string): Promise<Selection> {
  if (pkg.manifest.type === 'skill') {
    const copies = Object.values(saved.skillInstances).filter(row => matches(row, pkg) && (!localId || row.localId === localId));
    if (copies.length !== 1) throw failedTool(pkg.id);
    const id = copies[0].localId;
    const actual = await resourceSnapshot(home, join(home, directories.skill, id));
    const expected = await prepareSkill(pkg, pkg.manifest, id);
    if (actual?.kind !== 'directory' || editableDigest(editableFiles(actual)) !== editableDigest(editableFiles(expected.snapshot))) throw failedTool(pkg.id);
    return { kind: 'skill', id };
  }
  const copies = Object.values(saved.mcpInstances).filter(row => matches(row, pkg) && (!localId || row.localId === localId));
  if (copies.length !== 1) throw failedTool(pkg.id);
  const id = copies[0].localId;
  const actual = await resourceSnapshot(home, join(home, directories.mcp, id + '.json'));
  const expected = await mcpDocument(packageDocument(pkg, pkg.manifest, 'mcp'), id, cwd);
  if (actual?.kind !== 'file' || !isDeepStrictEqual(JSON.parse(actual.bytes.toString('utf8')), expected.document)) throw failedTool(pkg.id);
  return { kind: 'mcp', id };
}

export const equipmentChoice = z.strictObject({
  itemId: z.string().regex(/^(?:mcps|skills)\/[a-z0-9][a-z0-9-]*$/),
  localId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
  version: nonempty.optional(), commit: fullCommit.optional(), contentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).refine(row => !row.itemId.startsWith('skills/') || !!(row.version && row.commit && row.contentSha256),
  '请选择有完整版本、提交与摘要的已采用 Skill。');
export type EquipmentOption = z.infer<typeof equipmentChoice> & { version: string };

async function installations(home: string) {
  return receiptState(await resourceSnapshot(home, receiptPath(home)));
}

export async function installedEvaluationEquipment(home: string): Promise<EquipmentOption[]> {
  const saved = await installations(home);
  return [...Object.values(saved.mcpInstances).filter(row => !row.resolvedWorkspace), ...Object.values(saved.skillInstances)]
    .map(row => ({ itemId: row.marketId, localId: row.localId, version: row.base.version,
      commit: row.base.commit, contentSha256: row.base.content_sha256 }));
}

export async function resolveEvaluationEquipment(home: string, catalog: Pick<MarketCatalog, 'resolve'>,
  choice: z.infer<typeof equipmentChoice>, recommended: string[], cwd: string) {
  if (!recommended.includes(choice.itemId)) throw failedTool(choice.itemId);
  const saved = await installations(home);
  const kind = choice.itemId.startsWith('skills/') ? 'skill' : 'mcp';
  const copy = (kind === 'skill' ? saved.skillInstances : saved.mcpInstances)[choice.localId];
  if (!copy || copy.localId !== choice.localId || copy.marketId !== choice.itemId || ('resolvedWorkspace' in copy && copy.resolvedWorkspace) ||
    (choice.version !== undefined && choice.version !== copy.base.version) ||
    (choice.commit !== undefined && choice.commit !== copy.base.commit) ||
    (choice.contentSha256 !== undefined && choice.contentSha256 !== copy.base.content_sha256)) throw failedTool(choice.itemId);
  const pkg = (await catalog.resolve({ id: copy.marketId, version: copy.base.version, commit: copy.base.commit })).packages.at(-1);
  if (!pkg || pkg.manifest.type !== kind || !matches(copy, pkg)) throw failedTool(choice.itemId);
  const pin = { ...pkgPin(pkg), content_sha256: pkg.content_sha256 };
  if (kind === 'skill') {
    const skill: AssessmentSkill = await checkedSkill(home, pkg, choice.localId);
    return { kind, selection: { kind, id: choice.localId } as const, targetId: skill.targetId,
      name: pkg.manifest.name, receipt: { ...pin, item_type: kind }, skill } as const;
  }
  const selection = await toolSelection(home, pkg, saved, cwd, choice.localId);
  const mcp = await mcpDocument(packageDocument(pkg, pkg.manifest, 'mcp'), choice.localId, cwd);
  const targetId = text(mcp.document.targetId);
  if (!targetId || !/^[A-Za-z0-9_-]+$/.test(targetId)) throw failedTool(choice.itemId);
  return { kind, selection, targetId, name: pkg.manifest.name, receipt: { ...pin, item_type: kind } } as const;
}

export function workspaceGroup(raw: unknown) {
  const parsed = groupSchema.safeParse(raw);
  if (!parsed.success) throw missing('封存项目组缺少可核验的成员和领队。');
  const group = parsed.data;
  const ids = new Set(group.members.map(member => member.id));
  if (ids.size !== group.members.length || !ids.has(group.leadMemberId) ||
    new Set(group.members.map(member => member.name)).size !== group.members.length) {
    throw missing('封存项目组的成员或领队有歧义。');
  }
  return group;
}

export async function resolveAssessmentSubject(home: string, catalog: Pick<MarketCatalog, 'resolve'>,
  core: EvaluationRpc, pin: MarketPin, workspace: string | undefined) {
  const { packages } = await catalog.resolve(pin);
  const root = packages.at(-1);
  const type = assessmentSubjectType(pin.id);
  if (!type || !root || root.id !== pin.id || root.version !== pin.version || root.commit_sha !== pin.commit ||
      root.manifest.type !== assessmentManifestType[type]) throw error('EVAL_SNAPSHOT_MISMATCH', '未找到选定评测对象的封存版本。');
  const secretary = type === 'secretary' ? packageDocument(root, root.manifest, 'secretary') : undefined;
  const group = type === 'team' ? workspaceGroup(packageDocument(root, root.manifest, 'group')) : undefined;
  const subjectName = root.manifest.name;
  const [registrations, saved, local] = await Promise.all([
    core<{ harnesses: Registration[]; adapters?: Array<{ targetId: string; capabilities: HarnessCapabilities }> }>('harnesses.list', {}),
    resourceSnapshot(home, receiptPath(home)).then(receiptState), readIdentityCatalog(home, ['identity']),
  ]);
  const usedItems = new Map<string, AssessmentUsedItem>();
  const add = (item: AssessmentUsedItem) => usedItems.set(item.role + '\0' + item.item_id, item);
  const bindings = Object.values(saved.templateInstances).filter(row => matches(row, root)).flatMap(row => [row.bindings ?? {}]);

  async function forIdentity(pkg: VerifiedMarketPackage, member?: Member) {
    const identity = packageDocument(pkg, pkg.manifest, 'identity');
    const recommended = text(fields(pkg.manifest.compat).target_id) ?? text(identity.harness);
    const bound = bindings.map(row => row[pkg.id]).filter(Boolean);
    const copies = Object.values(saved.identityInstances).filter(row => matches(row, pkg) && (!bound.length || bound.includes(row.localId)));
    if (copies.length > 1) throw error('EVAL_IDENTITY_AMBIGUOUS', '本机有多个对应的身份副本，请先明确选择封存身份：' + pkg.id);
    const found = local.resources.find(row => row.kind === 'identity' && row.id === copies[0]?.localId);
    const active = found?.kind === 'identity' ? found : undefined;
    const candidates = registrations.harnesses.filter(row => row.available && (active ? row.id === active.harness : row.targetId === recommended));
    if (candidates.length !== 1) throw error('EVAL_HARNESS_REQUIRED',
      '请在 Shiko「AI的命路」中扫描并确认一个可用于 ' + pkg.id + ' 的本机 Harness 引擎（' + (recommended ?? '封存身份') + '）。');
    if (!active && (identity.login === 'identity' || identity.gateway)) {
      throw error('EVAL_IDENTITY_LOGIN', '请先安装此封存身份并完成登录。');
    }
    const harness = candidates[0];
    const tools: Selection[] = [];
    for (const lock of pkg.dependency_lock) {
      const kind = lock.id.startsWith('skills/') ? 'skill' : lock.id.startsWith('mcps/') ? 'mcp' : undefined;
      if (!kind || !workspace) continue;
      const dep = locked(packages, pkg, lock.id, kind);
      tools.push(await toolSelection(home, dep, saved, workspace));
      add(used(dep, kind, kind));
    }
    if (workspace && active?.tools?.some(tool => !tools.some(ref => ref.id === tool.id && ref.kind === tool.kind))) {
      throw error('EVAL_TOOLS_REQUIRED', '此本机身份带有封存锁之外的工具，请选择匹配的副本：' + pkg.id);
    }
    const location: RuntimeLocation = { harness, capabilities: registrations.adapters?.find(adapter => adapter.targetId === harness.targetId)?.capabilities,
      ref: active ? { identity: active.id } : { harness: harness.id },
      model: text(identity.model) ?? active?.model, reasoningEffort: text(identity.reasoningEffort) ?? active?.reasoningEffort, tools };
    const systemPrompt = [text(identity.systemPrompt), secretary?.soul && '# 秘书人格（SOUL.md）\n\n' + secretary.soul,
      secretary?.memory && '# 个人长期记忆（MEMORY.md）\n\n' + secretary.memory].filter(Boolean).join('\n\n');
    const identityPin = pkgPin(pkg);
    return { location, systemPrompt, seat: {
      seat_id: member?.id ?? 'subject', member_name: member?.name ?? subjectName,
      role: member?.role ?? '受测主体', identity_item_id: identityPin.item_id,
      identity_version: identityPin.version, identity_commit_sha: identityPin.commit_sha, identity_content_sha256: pkg.content_sha256,
    } };
  }

  let seats: Awaited<ReturnType<typeof forIdentity>>[];
  if (group) {
    seats = [];
    for (const member of group.members) {
      const dep = locked(packages, root, qualify('identity-templates', member.identity), 'identity_template');
      add(used(dep, 'identity_template', 'member_identity'));
      seats.push(await forIdentity(dep, member));
    }
  } else if (secretary) {
    const dep = locked(packages, root, qualify('identity-templates', secretary.identity), 'identity_template');
    add(used(dep, 'identity_template', 'identity_template'));
    seats = [await forIdentity(dep)];
  } else {
    seats = [await forIdentity(root)];
  }
  const team = group && { name: group.name, lead_member_id: group.leadMemberId, seats: seats.map(row => row.seat) };
  return { type, seats, team, rules: group?.rules, usedItems: [...usedItems.values()],
    hasSkill: [...usedItems.values()].some(row => row.role === 'skill') };
}
