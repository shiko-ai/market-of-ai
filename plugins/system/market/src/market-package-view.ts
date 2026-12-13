import type { Document } from '@vortex-of-ai/ai-scroll-spec';
import { fields, text, type MarketInstallOptions, type MarketPreviewPackage, type MarketSecretaryGovernance } from '@shiko-ai/system-shared';

const list = (value: unknown) => Array.isArray(value) ? value : [];
const strings = (value: unknown) => list(value).filter((value): value is string => typeof value === 'string');
const references = (value: unknown) => list(value).map(fields).flatMap(row =>
  typeof row.kind === 'string' && typeof row.id === 'string' ? [{ kind: row.kind, id: row.id }] : []);

export function describePackage(pkg: MarketPreviewPackage, source: Document, packages: MarketPreviewPackage[], options: MarketInstallOptions) {
  const description = text(source.description);
  switch (pkg.type) {
    case 'skill': {
      const files = fields(source.files);
      const content = fields(files['SKILL.md']).contentBase64;
      const body = typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim() : undefined;
      pkg.skillSource = { description, body: body?.slice(0, 12_000), files: Object.keys(files).slice(0, 32) };
      break;
    }
    case 'mcp':
      pkg.mcpSource = { description, transport: text(source.transport ?? source.type), command: text(source.command),
        args: strings(source.args), url: text(source.url), envKeys: Object.keys(fields(source.env)), headerKeys: Object.keys(fields(source.headers)) };
      break;
    case 'identity_template':
      pkg.identitySource = { description, avatar: text(source.avatar), systemPrompt: text(source.systemPrompt), tools: references(source.tools) };
      break;
    case 'group_template': {
      const patrol = fields(source.patrol), idle = fields(source.idleWatch);
      const lanes = list(idle.lanes).map(fields).flatMap(lane => typeof lane.id === 'string'
        ? [{ id: lane.id, name: text(lane.name), memberIds: strings(lane.memberIds) }] : []);
      pkg.groupSource = { description, leadMemberId: text(source.leadMemberId), rules: text(source.rules), sharedTools: references(source.sharedTools),
        members: list(source.members).map(fields).flatMap(member => typeof member.id === 'string' && typeof member.name === 'string'
          ? [{ id: member.id, name: member.name, role: text(member.role), identity: text(member.identity), harness: text(member.harness),
            instructions: text(member.instructions), tools: references(member.tools) }] : []),
        patrol: source.patrol ? { enabled: typeof patrol.enabled === 'boolean' ? patrol.enabled : undefined,
          memberId: text(patrol.memberId), intervalMinutes: typeof patrol.intervalMinutes === 'number' ? patrol.intervalMinutes : undefined } : undefined,
        idleWatch: source.idleWatch ? { mode: text(idle.mode), lanes } : undefined, orgChart: source.orgChart };
      break;
    }
    case 'secretary_template': {
      const id = text(source.identity);
      const identity = packages.find(row => row.id === id || row.id === 'identity-templates/' + id);
      const name = text(source.name), identityName = identity?.name.replaceAll('{identity}', '').trim() ?? '';
      pkg.secretarySource = { name, resolvedName: name?.replaceAll('{identity}', () => identityName).trim(), description: description ?? text(source.bio),
        avatar: text(source.avatar) ?? identity?.identitySource?.avatar, soul: text(source.soul), memory: text(source.memory),
        dispatchOnly: typeof source.dispatchOnly === 'boolean' ? source.dispatchOnly : undefined,
        patrolIntervalMinutes: typeof source.patrolIntervalMinutes === 'number' ? source.patrolIntervalMinutes : undefined,
        recommendedGovernance: source.recommendedGovernance as MarketSecretaryGovernance | undefined,
        applyRecommendedGovernance: Boolean(options.secretaries?.[pkg.id]?.applyRecommendedGovernance) };
      break;
    }
    case 'provider_preset': {
      const caps = fields(source.capabilities);
      pkg.providerSource = { description, supportedProtocols: strings(source.supportedProtocols), defaultUpstreamUrl: text(source.defaultUpstreamUrl),
        defaultAuthMode: text(source.defaultAuthMode), defaultModel: text(source.defaultModel),
        capabilities: { listModels: caps.listModels === true, queryQuota: caps.queryQuota === true, classifyError: caps.classifyError === true } };
      break;
    }
  }
}
