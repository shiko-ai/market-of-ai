import { z } from '@vortex-of-ai/ai-tide-core';
import type { MarketPackageResolver as MarketCatalog, MarketPin, VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { resourceSnapshot } from '@shiko-ai/system-shared';
import { fields, packageDocument, qualify, text } from '@shiko-ai/system-shared';
import { receiptPath, receiptState } from '@shiko-ai/system-shared';
import { readIdentityCatalog } from '@shiko-ai/system-shared';
import type { AssessmentRpc } from './market-secretary-execute.js';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const team = z.object({
  name: z.string(),
  rules: z.string().optional(),
  leadMemberId: id,
  members: z.array(z.object({ id, name: z.string(), role: z.string(), identity: id })).nonempty(),
});
const matches = (
  base: { version: string; commit: string; content_sha256: string },
  pkg: VerifiedMarketPackage,
) =>
  base.version === pkg.version &&
  base.commit === pkg.commit_sha &&
  base.content_sha256 === pkg.content_sha256;
export interface EngineeringSeat {
  id: string;
  name: string;
  role: string;
  identityId: string;
  harness: string;
  target: string;
  ref: { identity: string } | { harness: string };
  prompt: string;
  requestedModel?: string;
  effort?: string;
}
export async function resolveEngineeringRoster(
  home: string,
  catalog: Pick<MarketCatalog, 'resolve'>,
  core: AssessmentRpc,
  pin: MarketPin,
) {
  const [{ packages }, local, saved, registrations] = await Promise.all([
    catalog.resolve(pin),
    readIdentityCatalog(home, ['identity']),
    resourceSnapshot(home, receiptPath(home)).then(receiptState),
    core<{ harnesses: { id: string; targetId: string; available: boolean; granted: boolean }[] }>(
      'harnesses.list',
      {},
    ),
  ]);
  const subject = packages.at(-1);
  if (
    !subject ||
    subject.id !== pin.id ||
    subject.version !== pin.version ||
    subject.commit_sha !== pin.commit ||
    !['identity_template', 'group_template'].includes(subject.manifest.type)
  )
    throw Error('工程参评主体版本与封存资源不符。');
  const group =
    subject.manifest.type === 'group_template'
      ? team.parse(packageDocument(subject, subject.manifest, 'group'))
      : undefined;
  const standalone = subject.id.split('/')[1];
  const members = group?.members ?? [
    { id: standalone, name: subject.manifest.name, role: '独立完成本场交付', identity: standalone },
  ];
  if (
    new Set(members.map((m) => m.id)).size !== members.length ||
    (group && !members.some((m) => m.id === group.leadMemberId))
  )
    throw Error('封存项目组席位或负责人无效。');
  const copies = Object.values(saved.templateInstances).filter(
    (r) => r.marketId === subject.id && matches(r.base, subject),
  );
  const seats: EngineeringSeat[] = [];
  for (const member of members) {
    const identityId = qualify('identity-templates', member.identity);
    const pkg = packages.find((r) => r.id === identityId && r.manifest.type === 'identity_template');
    if (
      !pkg ||
      (group &&
        !subject.dependency_lock.some(
          (p) =>
            p.id === pkg.id &&
            p.version === pkg.version &&
            p.commit_sha === pkg.commit_sha &&
            p.content_sha256 === pkg.content_sha256,
        ))
    )
      throw Error('席位 ' + member.id + ' 缺少封存身份。');
    const native = packageDocument(pkg, pkg.manifest, 'identity');
    if (
      (Array.isArray(native.tools) && native.tools.length) ||
      pkg.dependency_lock.some((d) => /^(skills|mcps)\//.test(d.id))
    )
      throw Error('席位 ' + member.id + ' 依赖本场未配置的工具。');
    const bindings = new Set(copies.map((r) => r.bindings?.[identityId]).filter(Boolean));
    const installed = Object.values(saved.identityInstances).filter(
      (r) => r.marketId === identityId && matches(r.base, pkg) && (!bindings.size || bindings.has(r.localId)),
    );
    if (bindings.size > 1 || installed.length > 1)
      throw Error('席位 ' + member.id + ' 有多个相同版本的本机身份绑定。');
    const localId = installed[0]?.localId ?? [...bindings][0] ?? member.identity;
    const identity = local.resources.find((r) => r.kind === 'identity' && r.id === localId);
    const active = identity?.kind === 'identity' ? identity : undefined;
    if (!active && (bindings.size || installed.length || native.gateway || native.login === 'identity'))
      throw Error('席位 ' + member.id + ' 需要已配置的本机身份与登录线路。');
    if (native.gateway && !active?.gateway) throw Error('席位 ' + member.id + ' 的本机身份缺少所需网关。');
    const target = text(fields(pkg.manifest.compat).target_id) ?? text(native.harness);
    const choices = registrations.harnesses.filter(
      (h) => h.available && h.granted && h.targetId === target && (!active || active.harness === h.id),
    );
    if (choices.length !== 1)
      throw Error('席位 ' + member.id + ' 需要唯一已登记并信任的 ' + target + ' 引擎。');
    const h = choices[0];
    seats.push({
      id: member.id,
      name: member.name,
      role: member.role,
      identityId,
      harness: h.id,
      target: h.targetId,
      ref: active ? { identity: active.id } : { harness: h.id },
      requestedModel: text(native.model) ?? active?.model,
      effort: text(native.reasoningEffort) ?? active?.reasoningEffort,
      prompt: text(native.systemPrompt) ?? '',
    });
  }
  return { seats, lead: group?.leadMemberId ?? standalone, rules: group?.rules ?? '' };
}
