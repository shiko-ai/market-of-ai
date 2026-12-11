import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { directories, object, type Document } from '@vortex-of-ai/ai-scroll-spec';
import { z } from '@vortex-of-ai/ai-tide-core';
import { MarketInstallError, resourceSnapshot } from '@shiko-ai/system-shared';
import { MarketPublication, emptyPublicationMetadata, publicationMetadata, publicationSlug, type PublicationDraft } from './market-publication.js';
import { identityMarketId, publicTemplateValue, validTemplateField } from '@shiko-ai/system-shared';
import { publicationPurpose } from './market-publication-purpose.js';
import { nativeTemplateSnapshot, type MarketTemplates } from './market-template-lifecycle.js';
import { providerCapabilities, providerProtocols, templatePaths, type TemplateType } from '@shiko-ai/system-shared';
import { resolveOrUploadPublicAvatar, resolvePublishableAvatar } from './market-avatar-publish.js';

const tags = z.array(z.string());
const fallbackIdentities = z.array(z.string()).max(8).optional();
const toolRef = z.strictObject({ kind: z.enum(['skill', 'mcp', 'combination']), id: z.string(), version: z.string().optional() });
const member = z.strictObject({ id: z.string(), name: z.string(), role: z.string(), identity: z.string(),
  instructions: z.string().optional(), overrideName: z.string().max(80).optional(), fallbackIdentities, tools: z.array(toolRef).optional() });
const group = z.strictObject({
  tags,
  leadMemberId: z.string(),
  rules: z.string(),
  members: z.array(member),
  sharedTools: z.array(toolRef).optional(),
  leadDispatchOnly: z.boolean().optional(),
  allowNonLeadSecretaryContact: z.boolean().optional(),
  fallback: z.strictObject({ mode: z.enum(['prompt', 'auto']).optional(), maxWaitHours: z.number().nonnegative().optional() }).optional(),
  patrol: z.record(z.string(), z.unknown()).optional(),
  idleWatch: z.record(z.string(), z.unknown()).optional(),
  orgChart: z.record(z.string(), z.unknown()).optional(),
});
const governanceSchema = z.strictObject({
  approvalMode: z.enum(['manual', 'auto-routine', 'auto-all']).optional(),
  permissions: z.strictObject({
    workspaceAndRepos: z.boolean().optional(),
    groupOperations: z.boolean().optional(),
    channelsAndPlugins: z.boolean().optional(),
  }).optional(),
});
const secretary = z.strictObject({
  tags, identity: z.string(), fallbackIdentities, bio: z.string(), soul: z.string(), memory: z.string(),
  avatar: z.string().optional(),
  includeAvatar: z.boolean().optional(),
  dispatchOnly: z.boolean().optional(),
  patrolIntervalMinutes: z.number().int().min(0).max(1440).optional(),
  recommendedGovernance: governanceSchema.optional(),
});
const providerModelSchema = z.union([
  z.string(),
  z.strictObject({ id: z.string(), name: z.string().optional(), displayName: z.string().optional(), contextWindow: z.number().optional() }),
]);
const provider = z.strictObject({ tags, supportedProtocols: z.array(z.enum(providerProtocols)),
  defaultAuthMode: z.enum(['api-key', 'none', 'subscription']), defaultUpstreamUrl: z.string().optional(),
  protocolUpstreamUrls: z.partialRecord(z.enum(providerProtocols), z.string()).optional(),
  defaultModel: z.string().optional(),
  models: z.array(providerModelSchema).optional(),
  capabilities: z.partialRecord(z.enum(providerCapabilities), z.boolean()),
});

export const templatePublicationForm = z.discriminatedUnion('type', [
  z.strictObject({ ...publicationMetadata, type: z.literal('group_template'), fields: group }),
  z.strictObject({ ...publicationMetadata, type: z.literal('secretary_template'), fields: secretary }),
  z.strictObject({ ...publicationMetadata, type: z.literal('provider_preset'), fields: provider }),
]);
export type TemplatePublicationForm = z.infer<typeof templatePublicationForm>;
export interface TemplatePublicationDraft extends PublicationDraft {
  localId?: string;
  form: TemplatePublicationForm;
}

const emptyFields = {
  group_template: () => ({ tags: [], leadMemberId: '', rules: '', members: [{ id: '', name: '', role: '', identity: '' }] }),
  secretary_template: () => ({ tags: [], identity: '', bio: '', soul: '', memory: '' }),
  provider_preset: () => ({ tags: [], supportedProtocols: [], defaultAuthMode: 'api-key', capabilities: {} }),
};
const invalid = (message: string) => new MarketInstallError('PUBLICATION_TEMPLATE_INVALID', message);
const identityOptions = z.object({ identity_templates: z.array(z.string()).nullish() });
const identitySlug = (value: string) => identityMarketId(value).split('/').at(-1)!;

const publicStr = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() && publicTemplateValue(value.trim()) ? value.trim() : undefined;

const safeStringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.map(publicStr).filter((v): v is string => Boolean(v)))]
    : [];

export class MarketTemplatePublication extends MarketPublication<TemplatePublicationDraft> {
  constructor(home: string, private readonly pluginHost: PluginHostBridge, private readonly type: TemplateType,
    private readonly templates: Pick<MarketTemplates, 'list' | 'publicationSource'>) {
    super(home, pluginHost, `publication-${type}.json`, () => ({
      form: templatePublicationForm.parse({ ...emptyPublicationMetadata(), type, fields: emptyFields[type]() }),
    }));
  }

  async sources(): Promise<Array<{ id: string; name: string; userTags?: string[] }>> {
    const byId = new Map<string, { id: string; name: string; userTags?: string[] }>();
    for (const row of await this.templates.list(this.type)) {
      byId.set(row.localId, { id: row.localId, name: row.marketId });
    }
    if (this.type === 'group_template' || this.type === 'provider_preset') {
      const dir = join(this.home, this.type === 'group_template' ? 'templates/groups' : directories.gateway);
      const entries = await readdir(dir).catch(() => [] as string[]);
      for (const file of entries) {
        if (!file.endsWith('.json')) continue;
        const id = file.slice(0, -5);
        try {
          const snap = await resourceSnapshot(this.home, join(dir, file));
          if (snap?.kind !== 'file') continue;
          const doc = object(JSON.parse(snap.bytes.toString('utf8')), 'local template');
          const name = publicStr(doc.name) ?? byId.get(id)?.name ?? id;
          const userTags = safeStringList(doc.userTags);
          byId.set(id, { id, name, ...(userTags.length ? { userTags } : {}) });
        } catch {
          // Skip unreadable files.
        }
      }
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async identities() {
    if (this.type === 'provider_preset') return [];
    const value = await this.intakeData('market.submissions.templateIdentities');
    return identityOptions.parse(value).identity_templates ?? [];
  }

  private async localFallbackSource(localId: string): Promise<Document> {
    if (this.type === 'provider_preset') {
      const snap = await resourceSnapshot(this.home, join(this.home, directories.gateway, localId + '.json'));
      if (snap?.kind !== 'file') throw invalid('找不到所选的本机网关配置。');
      const doc = object(JSON.parse(snap.bytes.toString('utf8')), '本机网关');
      const proto = typeof doc.protocol === 'string' && (providerProtocols as readonly string[]).includes(doc.protocol)
        ? [doc.protocol]
        : [];
      const authMode = doc.authMode === 'none' || doc.authMode === 'subscription' || doc.authMode === 'api-key'
        ? doc.authMode
        : 'api-key';
      const upstream = publicStr(doc.upstreamUrl);
      const defaultModel = publicStr(doc.defaultModel);
      const rawModels = Array.isArray(doc.models)
        ? doc.models.flatMap<string | { id: string; name?: string; displayName?: string }>(entry => {
            if (typeof entry === 'string') {
              const id = publicStr(entry);
              return id && !/\s/.test(id) ? [id] : [];
            }
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
            const rec = entry as Record<string, unknown>;
            const id = publicStr(rec.id);
            if (!id || /\s/.test(id)) return [];
            const name = publicStr(rec.name);
            const displayName = publicStr(rec.displayName);
            return [{ id, ...(name ? { name } : {}), ...(displayName ? { displayName } : {}) }];
          })
        : [];
      const protocolUpstreamUrls: Partial<Record<(typeof providerProtocols)[number], string>> = {};
      if (doc.endpoints && typeof doc.endpoints === 'object' && !Array.isArray(doc.endpoints)) {
        for (const p of providerProtocols) {
          const ep = (doc.endpoints as Record<string, unknown>)[p];
          if (ep && typeof ep === 'object' && !Array.isArray(ep)) {
            const url = publicStr((ep as Record<string, unknown>).upstreamUrl);
            if (url && /^https?:\/\//i.test(url)) protocolUpstreamUrls[p] = url;
          }
        }
      }
      return {
        name: publicStr(doc.name) ?? localId,
        description: publicStr(doc.description) ?? '',
        categories: safeStringList(doc.categories),
        tags: safeStringList(doc.tags),
        supportedProtocols: proto,
        defaultAuthMode: authMode,
        ...(upstream && /^https?:\/\//i.test(upstream) ? { defaultUpstreamUrl: upstream } : {}),
        ...(Object.keys(protocolUpstreamUrls).length ? { protocolUpstreamUrls } : {}),
        ...(defaultModel && !/\s/.test(defaultModel) ? { defaultModel } : {}),
        ...(rawModels.length ? { models: rawModels } : {}),
        capabilities: {},
      };
    }
    const snap = await nativeTemplateSnapshot(this.home, this.pluginHost, { resourceType: this.type, localId });
    if (!snap) throw invalid('找不到所选的本机模板或秘书。');
    const doc = snap.document;
    if (this.type === 'group_template') {
      const published = await this.intakeData('market.submissions.templateIdentities').catch(() => undefined) as { skills?: string[]; mcps?: string[] } | undefined;
      const pubSkills = new Set((published?.skills ?? []).map(s => s.replace(/^skills\//, '')));
      const pubMcps = new Set((published?.mcps ?? []).map(m => m.replace(/^mcps\//, '')));
      const filterTools = (raw: unknown) => Array.isArray(raw)
        ? raw.flatMap((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
            const rec = entry as Record<string, unknown>;
            if (rec.kind !== 'skill' && rec.kind !== 'mcp' && rec.kind !== 'combination') return [];
            const id = publicStr(rec.id);
            if (!id) return [];
            const allowed = rec.kind === 'skill' ? (pubSkills.size === 0 || pubSkills.has(id))
              : rec.kind === 'combination' || pubMcps.size === 0 || pubMcps.has(id);
            return allowed ? [{ kind: rec.kind, id }] : [];
          })
        : [];
      const members = Array.isArray(doc.members)
        ? doc.members.flatMap((raw) => {
            if (!raw || typeof raw !== 'object') return [];
            const m = raw as Record<string, unknown>;
            const id = publicStr(m.id);
            const name = publicStr(m.name);
            if (!id || !name) return [];
            const instructions = publicStr(m.instructions);
            const overrideName = publicStr(m.overrideName);
            const fallbackIdentities = safeStringList(m.fallbackIdentities);
            const tools = filterTools(m.tools);
            return [{
              id,
              name,
              role: publicStr(m.role) ?? '',
              identity: publicStr(m.identity) ?? '',
              ...(instructions ? { instructions } : {}),
              ...(overrideName ? { overrideName } : {}),
              ...(fallbackIdentities.length ? { fallbackIdentities } : {}),
              ...(tools.length ? { tools } : {}),
            }];
          })
        : [];
      const sharedTools = filterTools(doc.sharedTools);
      const patrol = doc.patrol && typeof doc.patrol === 'object' && !Array.isArray(doc.patrol)
        ? doc.patrol as Record<string, unknown>
        : undefined;
      const idleWatch = doc.idleWatch && typeof doc.idleWatch === 'object' && !Array.isArray(doc.idleWatch)
        ? doc.idleWatch as Record<string, unknown>
        : undefined;
      const orgChart = doc.orgChart && typeof doc.orgChart === 'object' && !Array.isArray(doc.orgChart)
        ? doc.orgChart as Record<string, unknown>
        : undefined;
      return {
        name: publicStr(doc.name) ?? localId,
        description: publicStr(doc.description) ?? '',
        categories: safeStringList(doc.categories),
        tags: safeStringList(doc.tags),
        leadMemberId: publicStr(doc.leadMemberId) ?? members[0]?.id ?? '',
        rules: publicStr(doc.rules) ?? '',
        members: members.length ? members : emptyFields.group_template().members,
        ...(sharedTools.length ? { sharedTools } : {}),
        ...(typeof doc.leadDispatchOnly === 'boolean' ? { leadDispatchOnly: doc.leadDispatchOnly } : {}),
        ...(typeof doc.allowNonLeadSecretaryContact === 'boolean' ? { allowNonLeadSecretaryContact: doc.allowNonLeadSecretaryContact } : {}),
        ...(patrol ? { patrol } : {}),
        ...(idleWatch ? { idleWatch } : {}),
        ...(orgChart ? { orgChart } : {}),
      };
    }
    // secretary_template: runtime memory is intentionally stripped by nativeTemplateSnapshot
    const avatar = await resolvePublishableAvatar(this.home, doc.avatar);
    const approvalMode = doc.approvalMode === 'manual' || doc.approvalMode === 'auto-routine' || doc.approvalMode === 'auto-all'
      ? doc.approvalMode : undefined;
    const rawPerms = doc.permissions && typeof doc.permissions === 'object' && !Array.isArray(doc.permissions)
      ? doc.permissions as Record<string, unknown> : undefined;
    const permissions = rawPerms
      ? {
          ...(typeof rawPerms.workspaceAndRepos === 'boolean' ? { workspaceAndRepos: rawPerms.workspaceAndRepos } : {}),
          ...(typeof rawPerms.groupOperations === 'boolean' ? { groupOperations: rawPerms.groupOperations } : {}),
          ...(typeof rawPerms.channelsAndPlugins === 'boolean' ? { channelsAndPlugins: rawPerms.channelsAndPlugins } : {}),
        }
      : undefined;
    const hasGov = Boolean(approvalMode || (permissions && Object.keys(permissions).length > 0));
    return {
      name: publicStr(doc.name) ?? localId,
      description: publicStr(doc.bio) ?? publicStr(doc.description) ?? '',
      categories: safeStringList(doc.categories),
      tags: safeStringList(doc.tags),
      identity: publicStr(doc.identity) ?? '',
      bio: publicStr(doc.bio) ?? '',
      soul: publicStr(doc.soul) ?? '',
      memory: '',
      ...(avatar ? { avatar, includeAvatar: true } : {}),
      ...(Array.isArray(doc.fallbackIdentities) ? { fallbackIdentities: safeStringList(doc.fallbackIdentities) } : {}),
      ...(typeof doc.dispatchOnly === 'boolean' ? { dispatchOnly: doc.dispatchOnly } : {}),
      ...(typeof doc.patrolIntervalMinutes === 'number' && Number.isInteger(doc.patrolIntervalMinutes) && doc.patrolIntervalMinutes >= 0 && doc.patrolIntervalMinutes <= 1440
        ? { patrolIntervalMinutes: doc.patrolIntervalMinutes } : {}),
      ...(hasGov ? { recommendedGovernance: { ...(approvalMode ? { approvalMode } : {}), ...(permissions && Object.keys(permissions).length ? { permissions } : {}) } } : {}),
    };
  }

  select(localId: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再更换本机副本。');
      let source: Document;
      try {
        source = await this.templates.publicationSource({ resourceType: this.type, localId });
      } catch {
        source = await this.localFallbackSource(localId);
      }
      const { name, description, categories, ...fields } = source;
      if (this.type === 'group_template' && Array.isArray(fields.members)) {
        fields.members = fields.members.map(raw => {
          const { harness: _harness, identity, ...seat } = object(raw, '模板成员');
          return { ...seat, identity: identity ?? '' };
        });
      }
      if (this.type === 'secretary_template' && 'avatar' in fields) {
        const resolved = await resolvePublishableAvatar(this.home, fields.avatar);
        if (resolved) {
          fields.avatar = resolved;
          fields.includeAvatar = true;
        } else {
          delete fields.avatar;
          delete fields.includeAvatar;
        }
      }
      const slugCandidate = localId.toLowerCase();
      const form = templatePublicationForm.parse({ ...draft.form,
        slug: publicationSlug.test(slugCandidate) ? slugCandidate : draft.form.slug,
        name: (typeof name === 'string' && name) ? name : draft.form.name,
        summary: (typeof description === 'string' && description) ? description : draft.form.summary,
        categories: Array.isArray(categories) ? categories : draft.form.categories,
        fields: { ...emptyFields[this.type](), ...fields },
      });
      return this.save(slot, { localId, form });
    });
  }

  edit(form: TemplatePublicationForm) {
    return this.change(async (draft, slot) => {
      if (form.type !== this.type) throw invalid('模板品类与表单不符。');
      if (!draft.remote) return this.save(slot, { ...draft, form });
    });
  }

  preview(form: TemplatePublicationForm) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再修改。');
      if (form.type !== this.type) throw invalid('模板品类与表单不符。');
      const before = await this.save(slot, { ...draft, form });
      const { type, fields, license, categories } = form;
      const slug = form.slug.trim(), name = form.name.trim();
      const summary = type === 'provider_preset' ? form.summary.trim() : publicationPurpose(form.summary);
      if (!publicationSlug.test(slug)) throw invalid('资源 ID 使用 3–64 个小写字母、数字或连字符。');
      const template = { ...fields, tags: [...new Set(fields.tags.map(tag => tag.trim()).filter(Boolean))] };
      if ('includeAvatar' in template) {
        const include = template.includeAvatar !== false;
        delete template.includeAvatar;
        if (!include || !template.avatar?.trim()) delete template.avatar;
      } else if ('avatar' in template && !template.avatar?.trim()) {
        delete template.avatar;
      }
      if ('avatar' in template && typeof template.avatar === 'string' && template.avatar.trim()) {
        let hostedUrl: string | undefined;
        try {
          hostedUrl = await resolveOrUploadPublicAvatar(
            this.home,
            dataUri => this.intakeData('market.avatars.upload', { body: { data_uri: dataUri } }),
            template.avatar,
          );
        } catch (err) {
          throw invalid(err instanceof Error ? err.message : '上传公开头像失败。');
        }
        if (!hostedUrl) throw invalid('头像仅支持 512 KB 以内的 PNG、JPEG 或 WebP 位图。');
        template.avatar = hostedUrl;
      }
      if ('defaultUpstreamUrl' in template && !template.defaultUpstreamUrl?.trim()) delete template.defaultUpstreamUrl;
      if ('protocolUpstreamUrls' in template && (!template.protocolUpstreamUrls || Object.keys(template.protocolUpstreamUrls).length === 0)) delete template.protocolUpstreamUrls;
      if ('defaultModel' in template) {
        const trimmed = template.defaultModel?.trim();
        if (trimmed) template.defaultModel = trimmed;
        else delete template.defaultModel;
      }
      if ('models' in template && (!template.models || template.models.length === 0)) delete template.models;
      if ('sharedTools' in template && (!template.sharedTools || template.sharedTools.length === 0)) delete template.sharedTools;
      if ('recommendedGovernance' in template && (!template.recommendedGovernance || Object.keys(template.recommendedGovernance).length === 0)) delete template.recommendedGovernance;
      if ('patrol' in template && !template.patrol) delete template.patrol;
      if ('idleWatch' in template && !template.idleWatch) delete template.idleWatch;
      if ('orgChart' in template && !template.orgChart) delete template.orgChart;
      const dependencies = new Set(await this.identities());
      const publicFields = { ...template, name, description: summary, categories };
      for (const [field, value] of Object.entries(publicFields)) {
        if (value === undefined) continue;
        if (!validTemplateField(type, field, value as any, dependencies)) {
          throw invalid(`公开字段 ${field} 无效。请核对内容和所选依赖。`);
        }
      }
      if ('members' in template) {
        if (!template.members.some(member => member.id === template.leadMemberId)) throw invalid('请选择项目组中的默认负责人。');
        template.members = template.members.map(member => {
          const { identity, instructions, tools, fallbackIdentities, ...rest } = member;
          const cleanTools = tools?.filter(t => t.id.trim());
          return {
            ...rest,
            ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
            ...(cleanTools?.length ? { tools: cleanTools } : {}),
            identity: identitySlug(identity),
            ...(fallbackIdentities?.length ? { fallbackIdentities: fallbackIdentities.map(identitySlug) } : {}),
          };
        });
      } else if ('identity' in template) {
        template.identity = identitySlug(template.identity);
        if (template.fallbackIdentities) template.fallbackIdentities = template.fallbackIdentities.map(identitySlug);
      }
      return this.previewSubmission(slot, before, { type, slug, name, summary, license, categories, template },
        `${templatePaths[type]}/${slug}`);
    });
  }
}
