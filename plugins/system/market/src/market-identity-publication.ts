import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import { MarketInstallError } from '@shiko-ai/system-shared';
import type { MarketIdentities } from './market-identity-lifecycle.js';
import type { IdentityContribution } from '@shiko-ai/system-shared';
import { MarketPublication, type PublicationDraft } from './market-publication.js';
import { publicTemplateValue, validPublicAvatarUrl } from '@shiko-ai/system-shared';
import { sealedPurposeTemplate } from '@shiko-ai/system-shared';
import type { MarketCatalog } from './market-catalog.js';
import { publicationPurpose, revisionPurpose } from './market-publication-purpose.js';
import { readIdentityCatalog } from '@shiko-ai/system-shared';
import { resolveOrUploadPublicAvatar, resolvePublishableAvatar } from './market-avatar-publish.js';

const toolRefSchema = z.strictObject({ kind: z.enum(['skill', 'mcp']), id: z.string() });

export const identityPublicationForm = z.strictObject({
  slug: z.string(), name: z.string(), summary: z.string(), license: z.string(), categories: z.array(z.string()),
  harness: z.string(), systemPrompt: z.string(), tags: z.array(z.string()),
  avatar: z.string().optional(),
  includeAvatar: z.boolean().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  recommendedPermissionMode: z.enum(['read-only', 'edits', 'full-access']).optional(),
  tools: z.array(toolRefSchema).optional(),
});
export type IdentityPublicationForm = z.infer<typeof identityPublicationForm>;
export interface IdentityPublicationDraft extends PublicationDraft {
  localId?: string;
  form: IdentityPublicationForm;
}
export interface IdentityPublicationSource { id: string; name: string; userTags?: string[] }
export interface IdentityRevisionDraft extends PublicationDraft {
  selection?: IdentityContribution;
}

const initial = (): IdentityPublicationDraft => ({ form: { slug: '', name: '', summary: '', license: '', categories: [],
  harness: '', systemPrompt: '', tags: [] } });
const invalid = (message: string) => new MarketInstallError('PUBLICATION_IDENTITY_INVALID', message);
const publicText = (value: string | undefined) => value && publicTemplateValue(value) ? value : '';

export class MarketIdentityPublication extends MarketPublication<IdentityPublicationDraft> {
  constructor(home: string, host: PluginHostBridge) {
    super(home, host, 'publication-identity-draft.json', initial);
  }

  async sources(): Promise<IdentityPublicationSource[]> {
    const { resources } = await readIdentityCatalog(this.home, ['identity']);
    return resources.flatMap(row => {
      if (row.kind !== 'identity') return [];
      const rawUserTags = (row.document as Record<string, unknown> | undefined)?.userTags;
      const userTags = Array.isArray(rawUserTags)
        ? [...new Set(rawUserTags.filter((t): t is string => typeof t === 'string' && publicTemplateValue(t.trim())).map(t => t.trim()))]
        : [];
      return [{ id: row.id, name: publicText(row.name) || row.id, ...(userTags.length ? { userTags } : {}) }];
    });
  }

  select(localId: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再更换本机身份。');
      const { resources } = await readIdentityCatalog(this.home, ['identity', 'harness']);
      const identity = resources.find(row => row.kind === 'identity' && row.id === localId);
      if (identity?.kind !== 'identity') throw invalid('找不到所选的本机身份。');
      const harness = resources.find(row => row.kind === 'harness' && row.id === identity.harness);
      const avatar = await resolvePublishableAvatar(this.home, identity.avatar);
      const model = publicText(identity.model);
      const reasoningEffort = typeof identity.reasoningEffort === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(identity.reasoningEffort.trim())
        ? identity.reasoningEffort.trim() : '';
      const perm = identity.permissionMode === 'read-only' || identity.permissionMode === 'edits' || identity.permissionMode === 'full-access'
        ? identity.permissionMode : undefined;
      const publishedTools = await this.intakeData('market.submissions.templateIdentities').catch(() => undefined) as { skills?: string[]; mcps?: string[] } | undefined;
      const publishedSkills = new Set((publishedTools?.skills ?? []).map(s => s.replace(/^skills\//, '')));
      const publishedMcps = new Set((publishedTools?.mcps ?? []).map(m => m.replace(/^mcps\//, '')));
      const tools = (identity.tools ?? []).flatMap((ref) => {
        if (ref.kind !== 'skill' && ref.kind !== 'mcp') return [];
        const allowed = ref.kind === 'skill'
          ? (publishedSkills.size === 0 || publishedSkills.has(ref.id))
          : (publishedMcps.size === 0 || publishedMcps.has(ref.id));
        return allowed ? [{ kind: ref.kind, id: ref.id }] : [];
      });
      return this.save(slot, { localId, form: {
        slug: /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(localId) ? localId : '',
        name: publicText(identity.name), summary: publicText(identity.description), license: draft.form.license,
        categories: (identity.categories ?? []).filter(publicTemplateValue), tags: identity.tags.filter(publicTemplateValue),
        harness: harness?.kind === 'harness' ? harness.targetId : '', systemPrompt: publicText(identity.systemPrompt),
        ...(avatar ? { avatar, includeAvatar: true } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(perm ? { recommendedPermissionMode: perm } : {}),
        ...(tools.length ? { tools } : {}),
      } });
    });
  }

  edit(form: IdentityPublicationForm) {
    return this.change(async (draft, slot) => {
      if (!draft.remote) return this.save(slot, { ...draft, form });
    });
  }

  preview(form: IdentityPublicationForm) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再修改。');
      const before = await this.save(slot, { ...draft, form });
      const slug = form.slug.trim(), name = form.name.trim(), summary = publicationPurpose(form.summary);
      const { categories, license, harness, systemPrompt, tags, recommendedPermissionMode, tools } = form;
      const model = form.model?.trim() || undefined;
      const reasoningEffort = form.reasoningEffort?.trim() || undefined;
      const rawAvatar = form.includeAvatar === false ? undefined : (form.avatar?.trim() || undefined);
      const cleanTools = (tools ?? []).filter(t => (t.kind === 'skill' || t.kind === 'mcp') && t.id.trim());
      let avatar: string | undefined;
      if (rawAvatar) {
        try {
          avatar = await resolveOrUploadPublicAvatar(
            this.home,
            dataUri => this.intakeData('market.avatars.upload', { body: { data_uri: dataUri } }),
            rawAvatar,
          );
        } catch (err) {
          throw invalid(err instanceof Error ? err.message : '上传公开头像失败。');
        }
        if (!avatar || !validPublicAvatarUrl(avatar)) {
          throw invalid('头像仅支持 512 KB 以内的 PNG、JPEG 或 WebP 位图。');
        }
      }
      if (model && (model.length > 128 || /\s/.test(model) || !publicTemplateValue(model)))
        throw invalid('推荐模型名称格式无效或包含非公开内容。');
      if (reasoningEffort && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(reasoningEffort))
        throw invalid('推荐推理强度格式无效。');
      if (![slug, name, summary, systemPrompt, ...categories, ...tags].every(publicTemplateValue))
        throw invalid('请移除明文凭据或本机路径后再预览。');
      return this.previewSubmission(slot, before, { type: 'identity_template', slug, name, summary, license, categories,
        identity: {
          harness, systemPrompt, tags: [...new Set(tags.map(tag => tag.trim()).filter(Boolean))],
          ...(avatar ? { avatar } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(recommendedPermissionMode ? { recommendedPermissionMode } : {}),
          ...(cleanTools.length ? { tools: cleanTools } : {}),
        } },
      'identity-templates/' + slug);
    });
  }
}

export class MarketIdentityRevision extends MarketPublication<IdentityRevisionDraft> {
  constructor(home: string, host: PluginHostBridge, private readonly identities: Pick<MarketIdentities, 'contributionExport'>,
    private readonly catalog: Pick<MarketCatalog, 'identityBase'>) {
    super(home, host, 'publication-identity-revision.json', () => ({}));
  }

  stage(localId: string, previewId: string, selected: string[]) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('已有作者修订，请先到市场「投稿」查看原稿。');
      const selection = await this.identities.contributionExport(localId, previewId, selected);
      if (!selection.changes.every(change => publicTemplateValue(change.before) && publicTemplateValue(change.after)))
        throw invalid('请仅选择可公开且不含凭据的字段。');
      return this.save(slot, { selection });
    });
  }

  preview() {
    return this.change(async (draft, slot) => {
      if (draft.remote || !draft.selection) throw invalid('请先从本机身份模板副本选择作者修订。');
      const { selection } = draft;
      const archived = await this.catalog.identityBase({ id: selection.market_id, ...selection.base });
      const changes = revisionPurpose(selection.changes, sealedPurposeTemplate(archived, 'identity_template')?.description);
      return this.previewSubmission(slot, draft, { type: 'identity_template', identity_selection: { ...selection, changes } },
        selection.market_id);
    });
  }
}
