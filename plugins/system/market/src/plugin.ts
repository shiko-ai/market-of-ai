import { failedPrecondition, type PluginModule } from '@vortex-of-ai/ai-law-contracts';
import { resolveShikoHome } from '@vortex-of-ai/ai-scroll-spec';
import { communityPinSchema, nonEmptyStringSchema, shikoIdSchema, z } from '@vortex-of-ai/ai-tide-core';
import { definePlugin, rpcMethod } from '@vortex-of-ai/ai-tide-core/plugin';
import {
  encodeResolvedPackages,
  encodeVerifiedPackage,
  error,
  MarketInstallError,
  packageId,
  packageTypes,
  pinSchema,
  publishedPurpose,
  templateTypes,
} from '@shiko-ai/system-shared';
import { MarketAuthorRevision } from './market-author-revision.js';
import { MarketCatalog } from './market-catalog.js';
import { MarketFieldContribution } from './market-field-contribution.js';
import { MarketIdentities } from './market-identity-lifecycle.js';
import { MarketIdentityPublication, MarketIdentityRevision, identityPublicationForm } from './market-identity-publication.js';
import { MarketInstaller } from './market-install.js';
import { marketHost, stageMarketPlugin } from './market-install-plugins.js';
import { MarketMcps } from './market-mcp-lifecycle.js';
import { MarketMcpPublication, mcpPublicationForm, mcpPublicationInspect } from './market-mcp-publication.js';
import { MarketPublication, type PublicationDraft } from './market-publication.js';
import { MarketPurposeSummarizer, cancelPurposeInput, summarizePurposeInput } from './market-purpose-summarizer.js';
import { marketCallerAccess } from './market-scope.js';
import { MarketSupplyRefresher } from './market-supply-refresh.js';
import { MarketSkillContribution } from './market-skill-contribution.js';
import { MarketSkills } from './market-skill-lifecycle.js';
import { MarketSkillPublication, skillPublicationForm } from './market-skill-publication.js';
import { UnifiedMarketStore } from './market-store.js';
import { MarketTelegramPublication } from './market-telegram-publication.js';
import { MarketTemplates } from './market-template-lifecycle.js';
import { MarketTemplatePublication, templatePublicationForm } from './market-template-publication.js';
import { PLUGIN_MANIFEST } from './contract.js';

const map = <T extends z.ZodType>(value: T) => z.record(z.string(), value);
const gatewayProtocol = z.enum(['openai-responses', 'anthropic-messages', 'openai-chat']);
const selectionDigest = z.string().regex(/^[a-f0-9]{64}$/);
const supplyChoice = z.strictObject({
  candidateId: z.string().optional(), keepLocalModel: z.boolean().optional(),
  harnessId: shikoIdSchema.optional(), gatewayId: shikoIdSchema.nullable().optional(), accountId: shikoIdSchema.nullable().optional(),
});
const confirmations = z.array(selectionDigest).optional();
const fieldChoices = map(z.enum(['keep-local', 'use-upstream'])).optional();
const mergeOptions = {
  forceRefresh: z.boolean().optional(),
  choices: fieldChoices,
  confirmations,
  dependencyOptions: map(z.strictObject({
    action: z.enum(['install', 'keep-existing', 'save-as-new', 'skip']),
    localId: shikoIdSchema.optional(), workspace: z.string().optional(), supplyChoice: supplyChoice.optional(),
  })).optional(),
};
const previewSchema = pinSchema.extend({
  options: z.strictObject({
    harnesses: map(shikoIdSchema).optional(),
    localIds: map(shikoIdSchema).optional(),
    identities: map(z.strictObject({
      model: z.string().optional(),
      reasoningEffort: z.string().optional(),
      login: z.enum(['harness', 'identity']).optional(),
      gatewayId: shikoIdSchema.nullable().optional(),
      applyRecommendedPermission: z.boolean().optional(),
    })).optional(),
    secretaries: map(z.strictObject({ applyRecommendedGovernance: z.boolean().optional() })).optional(),
    providers: map(z.strictObject({
      protocol: gatewayProtocol.optional(),
      upstreamUrl: z.string().optional(),
      authMode: z.enum(['api-key', 'subscription', 'none']).optional(),
      subscriptionTarget: nonEmptyStringSchema.optional(),
      defaultModel: z.string().optional(),
      apiKey: z.string().regex(/^[^\x00\r\n]*$/).optional(),
    })).optional(),
    routes: map(map(map(shikoIdSchema))).optional(),
    workspace: z.string().optional(),
    confirmations,
    keepExisting: z.array(z.union([packageId, z.string().refine(value =>
      value.startsWith('combinations/') && shikoIdSchema.safeParse(value.slice('combinations/'.length)).success)])).optional(),
    forceRefresh: z.boolean().optional(),
    supplyChoices: map(supplyChoice).optional(),
  }).optional(),
});
const installSchema = previewSchema.extend({ previewId: selectionDigest });
const localCopy = z.strictObject({ localId: shikoIdSchema });
const skillMerge = localCopy.extend({ target: pinSchema });
const mcpMerge = skillMerge.extend({ workspace: z.string().optional() });
const identityMerge = skillMerge.extend({ ...mergeOptions, supplyChoice: supplyChoice.optional() });
const contributionSelection = localCopy.extend({ previewId: selectionDigest, selected: z.array(selectionDigest).min(1) });
const revisionVersion = z.strictObject({ version: z.string() });
const copiesInput = z.strictObject({ marketId: packageId.optional() }).optional();
const templateType = z.enum(templateTypes);
const templateCopy = localCopy.extend({ resourceType: templateType });
const templateMerge = templateCopy.extend({ target: pinSchema, ...mergeOptions });
const approvedBaseType = z.enum(['skill', 'mcp', 'identity_template', ...templateTypes]);
const approvedBaseInput = pinSchema.extend({
  content_sha256: selectionDigest,
  type: approvedBaseType,
});
const mergeChoice = z.discriminatedUnion('resolution', [
  z.strictObject({ resolution: z.enum(['keep-local', 'use-upstream']) }),
  z.strictObject({ resolution: z.literal('manual'), text: z.string() }),
]);

async function lifecycleRpc<T>(invoke: () => Promise<T>) {
  try { return await invoke(); }
  catch (err) {
    if (err instanceof MarketInstallError) throw failedPrecondition(err.message, { code: err.code });
    throw err;
  }
}

function publicationMethods<T extends PublicationDraft>(type: string, draft: MarketPublication<T>, reviewOnly = false) {
  const name = 'market.publish.' + type;
  const fileIdentityNumber = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
  return {
    [name + '.load']: rpcMethod({ access: 'ownUi', handler: () => reviewOnly ? lifecycleRpc(() => draft.readReview()) : draft.view() }),
    [name + '.review']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => draft.readReview()) }),
    ...(!reviewOnly && {
      [name + '.claimPrelogin']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => draft.claimPrelogin()) }),
      [name + '.confirm']: rpcMethod({
        access: 'ownUi',
        input: z.strictObject({ changeNote: z.string().max(500).optional() }).optional(),
        handler: input => lifecycleRpc(() => draft.confirm(input?.changeNote)),
      }),
      [name + '.editAgain']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => draft.editAgain()) }),
      [name + '.new']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => draft.startNew()) }),
    }),
    ...(type !== 'skillContribution' && {
      [name + '.saveFiles']: rpcMethod({
        access: 'ownUi',
        input: z.strictObject({
          directory: z.string().min(1), origin: z.url(), accountId: z.string().min(1), draftId: z.uuid(),
          dev: fileIdentityNumber, ino: fileIdentityNumber, parentDev: fileIdentityNumber, parentIno: fileIdentityNumber,
        }),
        handler: input => lifecycleRpc(() => draft.saveFiles(input)),
      }),
    }),
  };
}

export const marketPlugin: PluginModule = definePlugin(PLUGIN_MANIFEST, (context, kit) => {
  const home = resolveShikoHome(context.homeDir);
  const core = <T = unknown>(method: string, params: Record<string, unknown>) =>
    context.host.callCapability<T>('shiko.core', method, params, { pluginId: 'vortex.core' });

  const catalog = new MarketCatalog(home, undefined, revocations => marketHost(context.host, 'revocations.sync', revocations));
  const unifiedMarketStore = new UnifiedMarketStore(home, core, fetch, catalog);
  const supply = new MarketSupplyRefresher(context.host);
  const market = new MarketInstaller(home, catalog, context.host, fetch, supply);
  const skills = new MarketSkills(home, catalog);
  const publication = new MarketSkillPublication(home, context.host);
  const openedSkill = new MarketPublication<PublicationDraft>(home, context.host, 'opened-skill-review.json', () => ({}));
  const telegramPublication = new MarketTelegramPublication(home, context.host);
  const skillContribution = new MarketSkillContribution(home, context.host, skills);
  const mcps = new MarketMcps(home, catalog);
  const identityTemplates = new MarketIdentities(home, catalog, supply);
  const identityPublication = new MarketIdentityPublication(home, context.host);
  const identityRevision = new MarketIdentityRevision(home, context.host, identityTemplates, catalog);
  const purpose = new MarketPurposeSummarizer(core);
  const templates = new MarketTemplates(home, catalog, context.host, supply);
  const mcpPublication = new MarketMcpPublication(home, context.host);
  const mcpRevision = new MarketAuthorRevision(home, context.host, 'mcp', catalog);
  const identityContribution = new MarketFieldContribution(home, context.host, 'identity', catalog);
  const mcpContribution = new MarketFieldContribution(home, context.host, 'mcp', catalog);

  const packageReaderAccess = { kind: 'plugin' as const, allowPrivileges: ['evaluation'] as const };

  const templatePublicationMethods = Object.fromEntries(templateTypes.flatMap(resourceType => {
    const author = new MarketTemplatePublication(home, context.host, resourceType, templates);
    const revision = new MarketAuthorRevision(home, context.host, resourceType, catalog);
    const contribution = new MarketFieldContribution(home, context.host, resourceType, catalog);
    const name = `market.publish.${resourceType}`;
    return Object.entries({
      ...publicationMethods(resourceType, author),
      [name + '.sources']: rpcMethod({ access: 'ownUi', handler: () => author.sources() }),
      [name + '.select']: rpcMethod({ access: 'ownUi', input: localCopy,
        handler: ({ localId }) => lifecycleRpc(() => author.select(localId)) }),
      [name + '.edit']: rpcMethod({ access: 'ownUi', input: templatePublicationForm,
        handler: form => lifecycleRpc(() => author.edit(form)) }),
      [name + '.preview']: rpcMethod({ access: 'ownUi', input: templatePublicationForm,
        handler: form => lifecycleRpc(() => author.preview(form)) }),
      ...(resourceType !== 'provider_preset' && { [name + '.identities']: rpcMethod({ access: 'ownUi', handler: () => author.identities() }) }),
      ...publicationMethods(resourceType + 'Revision', revision),
      [name + 'Revision.stage']: rpcMethod({ access: 'ownUi', input: contributionSelection,
        handler: ({ localId, previewId, selected }) => lifecycleRpc(() => revision.stage(() =>
          templates.contributionExport({ resourceType, localId }, previewId, selected))) }),
      [name + 'Revision.preview']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => revision.preview()) }),
      ...publicationMethods(resourceType + 'Contribution', contribution),
      [name + 'Contribution.stage']: rpcMethod({ access: 'ownUi', input: contributionSelection,
        handler: ({ localId, previewId, selected }) => lifecycleRpc(() => contribution.stage(() =>
          templates.contributionExport({ resourceType, localId }, previewId, selected))) }),
      [name + 'Contribution.preview']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => contribution.preview()) }),
      [name + 'Contribution.authorize']: rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => contribution.authorize()) }),
    });
  }));

  return {
    methods: kit.rpc({
      ...unifiedMarketStore.rpcMethods(),
      'market.list': rpcMethod({
        access: marketCallerAccess, input: z.strictObject({ refresh: z.boolean().optional(), types: z.array(z.enum(packageTypes)).optional() }).optional(),
        handler: (params, caller) => market.list(params?.refresh, caller?.marketCaller, params?.types),
      }),
      'market.adopted.list': rpcMethod({
        access: 'ownUi', input: z.strictObject({ refresh: z.boolean() }),
        handler: ({ refresh }) => lifecycleRpc(() => market.adopted(refresh)),
      }),
      'market.preview': rpcMethod({
        access: marketCallerAccess, input: previewSchema, handler: (params, caller) => market.preview(params, caller?.marketCaller),
      }),
      'market.install': rpcMethod({
        access: marketCallerAccess, serialize: true, input: installSchema, handler: (params, caller) => market.install(params, caller?.marketCaller),
      }),
      'market.community.stage': rpcMethod({
        access: 'host', input: communityPinSchema, handler: input => lifecycleRpc(async () => {
          if (!await marketHost<boolean>(context.host, 'preferences.community')) throw error('COMMUNITY_MARKET_HIDDEN', '请先在设置中开启社区可执行插件。');
          const pkg = (await catalog.resolve(input)).packages.at(-1);
          const type = pkg?.manifest.type;
          if (!pkg?.communityMaterial || (type !== 'channel' && type !== 'harness_adapter')) {
            throw error('PLUGIN_VERIFICATION_FAILED', '请选择已审核的社区插件固定版本。');
          }
          return (await stageMarketPlugin(home, pkg, type)).input;
        }),
      }),
      'market.package.resolve': rpcMethod({
        capability: 'market',
        access: packageReaderAccess,
        input: pinSchema,
        handler: pin => lifecycleRpc(async () => encodeResolvedPackages(await catalog.resolve(pin))),
      }),
      'market.package.approvedBase': rpcMethod({
        capability: 'market',
        access: packageReaderAccess,
        input: approvedBaseInput,
        handler: ({ type, ...pin }) => lifecycleRpc(async () => encodeVerifiedPackage(await catalog.approvedBase(pin, type))),
      }),
      'market.skills.instances': rpcMethod({ access: 'ownUi', input: copiesInput, handler: (input) => lifecycleRpc(() => skills.list(input?.marketId)) }),
      'market.skills.mergePreview': rpcMethod({ access: 'ownUi', input: skillMerge, handler: (input) => lifecycleRpc(() => skills.mergePreview(input)) }),
      'market.skills.mergeApply': rpcMethod({ access: 'ownUi', serialize: true, input: skillMerge.extend({ previewId: selectionDigest, choices: map(mergeChoice).optional() }), handler: (input) => lifecycleRpc(() => skills.mergeApply(input)) }),
      'market.skills.contributionPreview': rpcMethod({ access: 'ownUi', input: localCopy, handler: ({ localId }) => lifecycleRpc(() => skills.contributionPreview(localId)) }),
      'market.skills.contributionExport': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: (input) => lifecycleRpc(() => skills.contributionExport(input.localId, input.previewId, input.selected)) }),
      'market.mcps.instances': rpcMethod({ access: 'ownUi', input: copiesInput, handler: (input) => lifecycleRpc(() => mcps.list(input?.marketId)) }),
      'market.mcps.mergePreview': rpcMethod({ access: 'ownUi', input: mcpMerge, handler: (input) => lifecycleRpc(() => mcps.mergePreview(input)) }),
      'market.mcps.mergeApply': rpcMethod({ access: 'ownUi', serialize: true, input: mcpMerge.extend({ previewId: selectionDigest, choices: fieldChoices }), handler: (input) => lifecycleRpc(() => mcps.mergeApply(input)) }),
      'market.mcps.contributionPreview': rpcMethod({ access: 'ownUi', input: localCopy, handler: ({ localId }) => lifecycleRpc(() => mcps.contributionPreview(localId)) }),
      'market.mcps.contributionExport': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: (input) => lifecycleRpc(() => mcps.contributionExport(input.localId, input.previewId, input.selected)) }),
      'market.identities.instances': rpcMethod({ access: 'ownUi', input: copiesInput, handler: (input) => lifecycleRpc(() => identityTemplates.list(input?.marketId)) }),
      'market.identities.mergePreview': rpcMethod({ access: 'ownUi', input: identityMerge, handler: (input) => lifecycleRpc(() => identityTemplates.mergePreview(input)) }),
      'market.identities.mergeApply': rpcMethod({ access: 'ownUi', serialize: true, input: identityMerge.extend({ previewId: selectionDigest }), handler: (input) => lifecycleRpc(() => identityTemplates.mergeApply(input)) }),
      'market.identities.contributionPreview': rpcMethod({ access: 'ownUi', input: localCopy, handler: ({ localId }) => lifecycleRpc(() => identityTemplates.contributionPreview(localId)) }),
      'market.identities.contributionExport': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: (input) => lifecycleRpc(() => identityTemplates.contributionExport(input.localId, input.previewId, input.selected)) }),
      'market.templates.instances': rpcMethod({ access: 'ownUi', input: z.strictObject({ resourceType: templateType.optional(), marketId: packageId.optional() }).optional(), handler: input => lifecycleRpc(() => templates.list(input?.resourceType, input?.marketId)) }),
      'market.templates.mergePreview': rpcMethod({ access: 'ownUi', input: templateMerge, handler: input => lifecycleRpc(() => templates.mergePreview(input)) }),
      'market.templates.mergeApply': rpcMethod({ access: 'ownUi', input: templateMerge.extend({ previewId: selectionDigest }), serialize: true, handler: input => lifecycleRpc(() => templates.mergeApply(input)) }),
      'market.templates.contributionPreview': rpcMethod({ access: 'ownUi', input: templateCopy, handler: input => lifecycleRpc(() => templates.contributionPreview(input)) }),
      'market.templates.contributionExport': rpcMethod({ access: 'ownUi', input: contributionSelection.extend({ resourceType: templateType }), handler: ({ previewId, selected, ...copy }) => lifecycleRpc(() => templates.contributionExport(copy, previewId, selected)) }),
      'market.templates.draftPreview': rpcMethod({ access: 'ownUi', input: templateCopy, handler: copy => lifecycleRpc(() => templates.draftPreview(copy)) }),
      'market.templates.draftSave': rpcMethod({ access: 'ownUi', serialize: true, input: templateCopy.extend({ previewId: selectionDigest, document: map(z.unknown()) }), handler: ({ previewId, document, ...copy }) => lifecycleRpc(() => templates.draftSave(copy, previewId, document)) }),
      'market.publication.publishedPurpose': rpcMethod({
        access: 'ownUi', input: pinSchema,
        handler: pin => lifecycleRpc(async () => {
          const current = (await catalog.resolve(pin)).packages.at(-1);
          const display = current && publishedPurpose(current);
          if (!display) throw error('PUBLICATION_PURPOSE_NOT_FOUND', '所选封存版本没有模板用途说明。');
          return display;
        }),
      }),
      'market.publication.purposeStatus': rpcMethod({ access: 'ownUi', handler: () => purpose.status() }),
      'market.publication.summarizePurpose': rpcMethod({ access: 'ownUi', input: summarizePurposeInput, handler: input => lifecycleRpc(() => purpose.summarize(input)) }),
      'market.publication.cancelPurpose': rpcMethod({ access: 'ownUi', input: cancelPurposeInput, handler: ({ operationId }) => purpose.cancel(operationId) }),
      'market.publish.account': rpcMethod({ access: 'ownUi', handler: () => publication.account() }),
      'market.publish.signIn': rpcMethod({ access: 'ownUi', handler: () => publication.signIn() }),
      'market.publish.cancelSignIn': rpcMethod({ access: 'ownUi', handler: () => publication.cancelSignIn() }),
      'market.publish.signOut': rpcMethod({ access: 'ownUi', handler: () => publication.signOut() }),
      'market.publish.taxonomy': rpcMethod({ access: 'ownUi', input: z.strictObject({ identityTargets: z.boolean().optional() }).optional(), handler: input => publication.taxonomy(input?.identityTargets) }),
      ...publicationMethods('skill', publication),
      ...publicationMethods('skillById', openedSkill, true),
      'market.publish.skillById.open': rpcMethod({ access: 'ownUi', input: z.strictObject({ draftId: z.uuid(), origin: z.url(), accountId: z.string().min(1) }), handler: ({ draftId, ...owner }) => lifecycleRpc(() => openedSkill.openSkillReview(draftId, owner)) }),
      ...publicationMethods('telegram', telegramPublication, true),
      'market.publish.telegram.access': rpcMethod({ access: 'ownUi', handler: () => telegramPublication.access() }),
      'market.publish.telegram.select': rpcMethod({ access: 'ownUi', input: z.strictObject({ path: z.string().min(1), origin: z.url(), accountId: z.string().min(1) }), handler: input => lifecycleRpc(() => telegramPublication.select(input)) }),
      'market.publish.telegram.preview': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => telegramPublication.preview()) }),
      'market.publish.skill.sources': rpcMethod({ access: 'ownUi', handler: () => publication.sources() }),
      'market.publish.skill.select': rpcMethod({
        access: 'ownUi',
        input: z.union([z.strictObject({ directory: z.string().min(1) }), z.strictObject({ localId: z.string().min(1) })]),
        handler: input => lifecycleRpc(() => 'localId' in input ? publication.selectLocal(input.localId) : publication.select(input.directory)),
      }),
      'market.publish.skill.edit': rpcMethod({ access: 'ownUi', input: skillPublicationForm, handler: form => publication.edit(form) }),
      'market.publish.skill.preview': rpcMethod({ access: 'ownUi', input: skillPublicationForm, handler: form => lifecycleRpc(() => publication.preview(form)) }),
      ...publicationMethods('skillContribution', skillContribution),
      'market.publish.skillContribution.stage': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: ({ localId, previewId, selected }) => lifecycleRpc(() => skillContribution.stage(localId, previewId, selected)) }),
      'market.publish.skillContribution.editVersion': rpcMethod({ access: 'ownUi', input: revisionVersion, handler: ({ version }) => lifecycleRpc(() => skillContribution.editVersion(version)) }),
      'market.publish.skillContribution.preview': rpcMethod({ access: 'ownUi', input: revisionVersion.partial().optional(), handler: input => lifecycleRpc(() => skillContribution.preview(input?.version)) }),
      'market.publish.skillContribution.authorize': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => skillContribution.authorize()) }),
      ...publicationMethods('identity', identityPublication),
      'market.publish.identity.sources': rpcMethod({ access: 'ownUi', handler: () => identityPublication.sources() }),
      'market.publish.identity.select': rpcMethod({ access: 'ownUi', input: localCopy, handler: ({ localId }) => lifecycleRpc(() => identityPublication.select(localId)) }),
      'market.publish.identity.edit': rpcMethod({ access: 'ownUi', input: identityPublicationForm, handler: form => identityPublication.edit(form) }),
      'market.publish.identity.preview': rpcMethod({ access: 'ownUi', input: identityPublicationForm, handler: form => lifecycleRpc(() => identityPublication.preview(form)) }),
      ...publicationMethods('identityRevision', identityRevision),
      'market.publish.identityRevision.stage': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: ({ localId, previewId, selected }) => lifecycleRpc(() => identityRevision.stage(localId, previewId, selected)) }),
      'market.publish.identityRevision.preview': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => identityRevision.preview()) }),
      ...publicationMethods('identityContribution', identityContribution),
      'market.publish.identityContribution.stage': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: ({ localId, previewId, selected }) => lifecycleRpc(() => identityContribution.stage(() => identityTemplates.contributionExport(localId, previewId, selected))) }),
      'market.publish.identityContribution.preview': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => identityContribution.preview()) }),
      'market.publish.identityContribution.authorize': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => identityContribution.authorize()) }),
      ...publicationMethods('mcp', mcpPublication),
      'market.publish.mcp.sources': rpcMethod({ access: 'ownUi', handler: () => mcpPublication.sources() }),
      'market.publish.mcp.select': rpcMethod({ access: 'ownUi', input: localCopy, handler: ({ localId }) => lifecycleRpc(() => mcpPublication.select(localId)) }),
      'market.publish.mcp.inspect': rpcMethod({ access: 'ownUi', input: mcpPublicationInspect, handler: input => lifecycleRpc(() => mcpPublication.inspect(input)) }),
      'market.publish.mcp.edit': rpcMethod({ access: 'ownUi', input: mcpPublicationForm, handler: form => mcpPublication.edit(form) }),
      'market.publish.mcp.preview': rpcMethod({ access: 'ownUi', input: mcpPublicationForm, handler: form => lifecycleRpc(() => mcpPublication.preview(form)) }),
      ...publicationMethods('mcpRevision', mcpRevision),
      'market.publish.mcpRevision.stage': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: ({ localId, previewId, selected }) => lifecycleRpc(() => mcpRevision.stage(() => mcps.contributionExport(localId, previewId, selected))) }),
      'market.publish.mcpRevision.editVersion': rpcMethod({ access: 'ownUi', input: revisionVersion, handler: ({ version }) => mcpRevision.editVersion(version) }),
      'market.publish.mcpRevision.preview': rpcMethod({ access: 'ownUi', input: revisionVersion, handler: ({ version }) => lifecycleRpc(() => mcpRevision.preview(version)) }),
      ...publicationMethods('mcpContribution', mcpContribution),
      'market.publish.mcpContribution.stage': rpcMethod({ access: 'ownUi', input: contributionSelection, handler: ({ localId, previewId, selected }) => lifecycleRpc(() => mcpContribution.stage(() => mcps.contributionExport(localId, previewId, selected))) }),
      'market.publish.mcpContribution.editVersion': rpcMethod({ access: 'ownUi', input: revisionVersion, handler: ({ version }) => mcpContribution.editVersion(version) }),
      'market.publish.mcpContribution.preview': rpcMethod({ access: 'ownUi', input: revisionVersion, handler: ({ version }) => lifecycleRpc(() => mcpContribution.preview(version)) }),
      'market.publish.mcpContribution.authorize': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => mcpContribution.authorize()) }),
      ...templatePublicationMethods,
    }),
  };
});

export default marketPlugin;
