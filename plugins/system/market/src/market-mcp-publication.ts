import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { checkId, directories, parseJson, readCatalog } from '@vortex-of-ai/ai-scroll-spec';
import { z } from '@vortex-of-ai/ai-tide-core';
import { join } from 'node:path';
import { MarketInstallError, resourceSnapshot } from '@shiko-ai/system-shared';
import { publicMcpValue } from './market-mcp-diff.js';
import { MarketPublication, emptyPublicationMetadata, publicationMetadata, publicationSlug, type PublicationDraft } from './market-publication.js';
import { publicTemplateValue } from '@shiko-ai/system-shared';

const origins = ['npm', 'pypi', 'github', 'mcp-registry', 'remote'] as const;
const carrier = z.union([
  z.strictObject({ package_identifier: z.string(), package_version: z.string(), package_type: z.enum(['npm', 'pypi', 'oci']).optional() }),
  z.strictObject({ remote_url: z.string(), remote_type: z.enum(['streamable-http', 'sse']) }),
]);
const source = z.strictObject({ origin: z.enum(origins), reference: z.string(), carrier: carrier.optional() });
export const mcpPublicationInspect = source.omit({ carrier: true });
const inspection = z.object({ source: z.object({ origin: z.enum(origins), reference: z.string().optional() }),
  carriers: z.array(carrier).nullish(), records: z.array(z.object({ name: z.string(), version: z.string(), title: z.string().optional() })).optional(),
});
export type McpPublicationInspection = z.infer<typeof inspection>;

const binding = z.strictObject({ name: z.string(), value: z.string(), secret: z.boolean() });
export const mcpPublicationForm = z.strictObject({ ...publicationMetadata,
  version: z.string(), source, transport: z.enum(['stdio', 'http', 'sse']),
  command: z.string(), args: z.string(), cwd: z.string(), url: z.string(),
  bindings: z.array(binding), tags: z.string(), filesystem: z.enum(['none', 'workspace', 'full']),
  filesystemAccess: z.enum(['read-only', 'read-write']),
});
export type McpPublicationForm = z.infer<typeof mcpPublicationForm>;
export interface McpPublicationDraft extends PublicationDraft {
  localId?: string;
  form: McpPublicationForm;
}

const initial = (): McpPublicationDraft => ({ form: { ...emptyPublicationMetadata(), version: '1.0.0',
  source: { origin: 'remote', reference: '' }, transport: 'http', command: '', args: '', cwd: '', url: '', bindings: [], tags: '',
  filesystem: 'none', filesystemAccess: 'read-only',
} });
const invalid = (message: string) => new MarketInstallError('PUBLICATION_MCP_INVALID', message);
const publicText = (value: string | undefined) => value && publicTemplateValue(value) ? value : '';

function checkedReference(origin: McpPublicationForm['source']['origin'], input: string) {
  const reference = input.trim();
  if (!reference || !publicTemplateValue(reference) || /[\x00-\x1f]/.test(reference) ||
      (origin === 'remote' && !publicMcpValue(['url'], reference, ''))) {
    throw invalid('请输入公开来源，移除本机路径或凭据。');
  }
  return { origin, reference };
}

export class MarketMcpPublication extends MarketPublication<McpPublicationDraft> {
  constructor(home: string, host: PluginHostBridge) { super(home, host, 'publication-mcp.json', initial); }

  async sources() {
    const { resources } = await readCatalog(this.home, ['mcp']);
    return resources.flatMap(row => {
      if (row.kind !== 'mcp') return [];
      const rawUserTags = (row.document as Record<string, unknown> | undefined)?.userTags;
      const userTags = Array.isArray(rawUserTags)
        ? [...new Set(rawUserTags.filter((t): t is string => typeof t === 'string' && publicTemplateValue(t.trim())).map(t => t.trim()))]
        : [];
      return [{ id: row.id, name: publicText(row.name) || row.id, ...(userTags.length ? { userTags } : {}) }];
    });
  }

  select(localId: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再更换本机 MCP。');
      const local = await resourceSnapshot(this.home, join(this.home, directories.mcp, checkId(localId) + '.json'));
      if (local?.kind !== 'file') throw invalid('找不到所选的本机 MCP。');
      const row = parseJson('mcp', localId, JSON.parse(local.bytes.toString('utf8')));
      if (row.kind !== 'mcp') throw invalid('找不到所选的本机 MCP。');
      const { config } = row;
      const form: McpPublicationForm = { ...initial().form, license: draft.form.license,
        slug: publicationSlug.test(localId) ? localId : '', name: publicText(row.name), summary: publicText(row.description),
        tags: row.tags.filter(publicTemplateValue).join(', '), transport: config.type,
      };
      const rawBindings = config.type === 'stdio' ? config.env : config.headers;
      form.bindings = Object.entries(rawBindings).flatMap(([name, value]) =>
        typeof value !== 'string' && value.$secret === `mcp/${localId}/${name}`
          ? [{ name, value: '', secret: true }] : []);
      if (config.type === 'stdio') {
        form.source = { origin: config.command === 'uvx' ? 'pypi' : 'npm', reference: '' };
        form.command = publicMcpValue(['command'], config.command, localId) ? config.command : '';
        form.args = publicMcpValue(['args'], config.args, localId) ? config.args.join('\n') : '';
        form.cwd = config.cwd && publicMcpValue(['cwd'], config.cwd, localId) ? config.cwd : '';
        if ((form.args + form.cwd).includes('${WORKSPACE_DIR}')) form.filesystem = 'workspace';
      } else if (publicMcpValue(['url'], config.url, localId) && publicTemplateValue(config.url)) {
        form.url = config.url;
        form.source.reference = config.url;
      }
      return this.save(slot, { localId, form });
    });
  }

  async inspect(input: z.infer<typeof mcpPublicationInspect>) {
    return inspection.parse(await this.intakeData('market.submissions.mcpInspect', { body: checkedReference(input.origin, input.reference) }));
  }

  edit(form: McpPublicationForm) {
    return this.change(async (draft, slot) => {
      if (!draft.remote) return this.save(slot, { ...draft, form });
    });
  }

  preview(form: McpPublicationForm) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('请先返回草稿再修改。');
      const before = await this.save(slot, { ...draft, form });
      const slug = form.slug.trim(), name = form.name.trim(), summary = form.summary.trim();
      const { license, categories, bindings, transport } = form;
      if (!publicationSlug.test(slug)) throw invalid('资源 ID 使用 3–64 个小写字母、数字或连字符。');
      const upstream = { ...checkedReference(form.source.origin, form.source.reference), carrier: form.source.carrier };
      if ((upstream.origin === 'mcp-registry') !== !!upstream.carrier) throw invalid('请检查来源并选择固定版本的载体。');
      if (upstream.carrier && !publicTemplateValue(upstream.carrier)) throw invalid('载体包含本机路径或凭据。');
      const stdio = transport === 'stdio', field = stdio ? 'env' : 'headers';
      const names = new Set<string>();
      const entries = Object.fromEntries(bindings.map(({ name: input, value, secret }) => {
        const key = input.trim(), canonical = stdio ? key : key.toLowerCase();
        const valid = stdio ? /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) : /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key);
        if (!valid || names.has(canonical)) throw invalid('请核对重复或无效的环境变量名、请求头名。');
        names.add(canonical);
        const binding = secret ? { $secret: `mcp/${slug}/${key}` } : value;
        if (!publicMcpValue([field, key], binding, slug) || !publicTemplateValue(binding))
          throw invalid(`请为 ${key} 选择本机 Vault 引用，或只填写公开值。`);
        return [key, binding];
      }));
      const tags = [...new Set(form.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))];
      const args = form.args.split(/\r?\n/).map(arg => arg.trim()).filter(Boolean);
      const cwd = form.cwd.trim(), command = form.command.trim(), url = form.url.trim();
      if (![name, summary, ...categories, ...tags].every(publicTemplateValue) || (stdio
        ? !publicMcpValue(['args'], args, slug) || !publicMcpValue(['cwd'], cwd, slug) || !publicMcpValue(['command'], command, slug)
        : !publicMcpValue(['url'], url, slug) || !publicTemplateValue(url))) {
        throw invalid('请移除连接配方中的明文凭据或本机路径。');
      }
      const filesystem = stdio ? form.filesystem : 'none';
      const recipe = { specVersion: '1', id: slug, targetId: slug, name, description: summary, tags, type: transport,
        ...(stdio ? { command, args, ...(cwd && { cwd }), env: entries } : { url, headers: entries }),
      };
      return this.previewSubmission(slot, before, { type: 'mcp', slug, name, summary, license, categories, version: form.version.trim(),
        mcp: { source: upstream, recipe }, permissions: { shell: stdio, network: true, filesystem,
          ...(filesystem !== 'none' && { filesystem_access: form.filesystemAccess }), env: stdio ? Object.keys(entries) : [] },
      }, 'mcps/' + slug);
    });
  }
}
