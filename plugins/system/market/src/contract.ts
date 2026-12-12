import {
  MARKET_CAPABILITY,
  MARKET_PLUGIN_ID,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type PluginManifest,
} from '@vortex-of-ai/ai-law-contracts';
import { templateTypes } from '@shiko-ai/system-shared';
import { MARKET_STORE_METHODS } from './market-store.js';

export const PLUGIN_ID = MARKET_PLUGIN_ID;
export const PLUGIN_NAME = '市场 · Shiko Market';

const publicationDraftMethods = ['load', 'claimPrelogin', 'review', 'confirm', 'editAgain', 'new', 'preview'];
const submissionDraftMethods = [...publicationDraftMethods, 'saveFiles'];
const publicationMethods = [
  ...['access', 'load', 'select', 'preview', 'review', 'saveFiles'].map(method => `market.publish.telegram.${method}`),
  ...[...publicationDraftMethods, 'stage', 'editVersion', 'authorize'].map(method => `market.publish.skillContribution.${method}`),
  ...['mcp', ...templateTypes].flatMap(type => [...submissionDraftMethods, 'select', 'sources', 'edit']
    .map(method => `market.publish.${type}.${method}`)),
  ...['mcp', ...templateTypes].flatMap(type => [...submissionDraftMethods, 'stage']
    .map(method => `market.publish.${type}Revision.${method}`)),
  ...['identity', 'mcp', ...templateTypes].flatMap(type => [...publicationDraftMethods, 'stage', 'authorize']
    .map(method => `market.publish.${type}Contribution.${method}`)),
  'market.publish.skillById.load', 'market.publish.skillById.review', 'market.publish.skillById.saveFiles', 'market.publish.skillById.open',
  'market.publish.mcp.inspect', 'market.publish.mcpRevision.editVersion', 'market.publish.mcpContribution.editVersion',
  'market.publish.group_template.identities', 'market.publish.secretary_template.identities',
];

export const MARKET_FEATURE_METHODS = [
  'market.list', 'market.adopted.list', 'market.preview', 'market.install', 'market.community.stage',
  'market.package.resolve', 'market.package.approvedBase',
  'market.skills.instances', 'market.skills.mergePreview', 'market.skills.mergeApply',
  'market.skills.contributionPreview', 'market.skills.contributionExport',
  'market.mcps.instances', 'market.mcps.mergePreview', 'market.mcps.mergeApply',
  'market.mcps.contributionPreview', 'market.mcps.contributionExport',
  'market.identities.instances', 'market.identities.mergePreview', 'market.identities.mergeApply',
  'market.identities.contributionPreview', 'market.identities.contributionExport',
  'market.templates.instances', 'market.templates.mergePreview', 'market.templates.mergeApply',
  'market.templates.contributionPreview', 'market.templates.contributionExport',
  'market.templates.draftPreview', 'market.templates.draftSave',
  'market.publication.publishedPurpose', 'market.publication.purposeStatus',
  'market.publication.summarizePurpose', 'market.publication.cancelPurpose',
  'market.publish.account', 'market.publish.signIn', 'market.publish.cancelSignIn', 'market.publish.signOut', 'market.publish.taxonomy',
  'market.publish.skill.load', 'market.publish.skill.sources', 'market.publish.skill.select', 'market.publish.skill.edit',
  'market.publish.skill.preview', 'market.publish.skill.review', 'market.publish.skill.confirm', 'market.publish.skill.editAgain',
  'market.publish.skill.new', 'market.publish.skill.claimPrelogin', 'market.publish.skill.saveFiles',
  'market.publish.identity.load', 'market.publish.identity.sources', 'market.publish.identity.select', 'market.publish.identity.edit',
  'market.publish.identity.preview', 'market.publish.identity.review', 'market.publish.identity.confirm', 'market.publish.identity.editAgain',
  'market.publish.identity.new', 'market.publish.identity.claimPrelogin', 'market.publish.identity.saveFiles',
  'market.publish.identityRevision.load', 'market.publish.identityRevision.stage', 'market.publish.identityRevision.preview',
  'market.publish.identityRevision.review', 'market.publish.identityRevision.confirm', 'market.publish.identityRevision.editAgain',
  'market.publish.identityRevision.new', 'market.publish.identityRevision.claimPrelogin', 'market.publish.identityRevision.saveFiles',
  ...publicationMethods,
] as const;

export const MARKET_METHODS = [...MARKET_STORE_METHODS, ...MARKET_FEATURE_METHODS] as const;

export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: '0.1.7',
  kind: 'composite',
  description: 'Shiko Market distribution, catalog management, local adoption upgrades, and community publication.',
  privileges: ['market', 'harness', 'avatar'],
  capabilities: [
    { name: MARKET_CAPABILITY, version: 1, methods: [...MARKET_METHODS] },
  ],
  entry: { module: './dist/index.js' },
  ui: { entry: 'ui/index.html', title: PLUGIN_NAME, modes: ['embedded'] },
};
