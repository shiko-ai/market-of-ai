import { failedPrecondition, type PluginModule, type RpcCallContext } from '@vortex-of-ai/ai-law-contracts';
import { resolveShikoHome } from '@vortex-of-ai/ai-scroll-spec';
import { z } from '@vortex-of-ai/ai-tide-core';
import { definePlugin, rpcMethod } from '@vortex-of-ai/ai-tide-core/plugin';
import {
  assessmentManifestType,
  assessmentSubjectType,
  error,
  MarketInstallError,
  pinSchema,
  type PublicationAccount,
} from '@shiko-ai/system-shared';
import { PLUGIN_MANIFEST } from './contract.js';
import { migrateLegacyEvaluationState } from './legacy-migration.js';
import { scenarioLock } from './market-assessment-library.js';
import { installedEvaluationEquipment } from './market-assessment-subject.js';
import { engineeringAssessment } from './market-engineering-assessment.js';
import { engineeringInspect, engineeringLookup, engineeringStart } from './market-engineering-contract.js';
import {
  LocalEvaluationRunner,
  localEvaluationRunIdSchema,
  localEvaluationStartSchema,
  localEvaluationSubjectSchema,
} from './market-local-evaluation.js';
import {
  LocalScenarioCloudService,
  localScenarioConfirmPublicInput,
  localScenarioPreviewPublicInput,
  localScenarioSyncPrivateInput,
} from './market-local-scenario-cloud.js';
import {
  LocalScenarioStore,
  localScenarioSaveInput,
  localScenarioSlugSchema,
  redactSensitiveText,
  scanSensitiveFields,
  scanSensitiveText,
} from './market-local-scenarios.js';
import { createMarketPackageClient } from './market-package-client.js';
import { MarketSecretaryEvaluation, secretaryEvaluationPrepare, secretaryEvaluationSubmit } from './market-secretary-evaluation.js';
import { executeSecretaryAssessment } from './market-secretary-execute.js';
import { SecretaryEvaluationRunner, secretaryRunId, secretaryRunLookup, secretaryRunStart } from './market-secretary-run.js';

async function lifecycleRpc<T>(invoke: () => Promise<T>) {
  try { return await invoke(); }
  catch (err) {
    if (err instanceof MarketInstallError) throw failedPrecondition(err.message, { code: err.code });
    throw err;
  }
}

export const evaluationPlugin: PluginModule = definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
  const home = resolveShikoHome(context.homeDir);
  await migrateLegacyEvaluationState(home);

  const core = <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
    context.host.callCapability<T>('shiko.core', method, params, { pluginId: 'vortex.core' });
  const packages = createMarketPackageClient(context.host);

  const secretaryEvaluation = new MarketSecretaryEvaluation(core, async pin => {
    const resolved = await packages.resolve(pin);
    const subject = resolved.packages.at(-1);
    const type = assessmentSubjectType(pin.id);
    if (!type || !subject || subject.manifest.type !== assessmentManifestType[type] ||
        subject.commit_sha !== pin.commit || subject.id !== pin.id ||
        subject.version !== pin.version) throw error('PIN_MISMATCH', '无法核对该评测对象的锁定版本。');
  }, fetch, () => installedEvaluationEquipment(home));

  const engineeringRuns = engineeringAssessment(home, packages, core,
    (method, params) => context.host.callCapability('harness.runtime', method, params), secretaryEvaluation);

  const secretaryRuns = new SecretaryEvaluationRunner(home, secretaryEvaluation, executeSecretaryAssessment(home, packages, core,
    (method, params) => context.host.callCapability('harness.runtime', method, params), secretaryEvaluation));

  const localScenarioStore = new LocalScenarioStore(home);
  const localScenarioCloud = new LocalScenarioCloudService(localScenarioStore, core);
  const localEvaluationRuns = new LocalEvaluationRunner(
    home,
    context.host,
    core,
    (method, params) => context.host.callCapability('harness.runtime', method, params),
    localScenarioStore,
    secretaryEvaluation,
    packages,
  );

  const localScenarioAccess = (caller: RpcCallContext | undefined) =>
    Boolean(
      caller &&
        (caller.callerKind === 'host' ||
          (caller.callerKind === 'ui' && caller.callerId === PLUGIN_MANIFEST.id) ||
          (caller.callerKind === 'plugin' && Boolean(caller.callerPrivileges?.includes('groups')))),
    );

  return {
    methods: kit.rpc({
      'evaluation.account': rpcMethod({ access: 'ownUi', handler: () => core<PublicationAccount>('platform.account.status', {}) }),
      'evaluation.signIn': rpcMethod({ access: 'ownUi', handler: () => core('platform.account.start', {}) }),
      'evaluation.cancelSignIn': rpcMethod({ access: 'ownUi', handler: () => core('platform.account.cancel', {}) }),
      'evaluation.signOut': rpcMethod({ access: 'ownUi', handler: () => core('platform.account.logout', {}) }),
      'evaluation.engineering.inspect': rpcMethod({ access: 'ownUi', input: engineeringInspect, handler: ({ pin }) => lifecycleRpc(() => engineeringRuns.inspect(pin)) }),
      'evaluation.engineering.start': rpcMethod({ access: 'ownUi', input: engineeringStart, handler: input => lifecycleRpc(() => engineeringRuns.start(input)) }),
      'evaluation.engineering.get': rpcMethod({ access: 'ownUi', input: engineeringLookup, handler: ({ pin, id }) => lifecycleRpc(() => engineeringRuns.get(pin, id)) }),
      'evaluation.engineering.cancel': rpcMethod({ access: 'ownUi', input: engineeringLookup, handler: ({ pin, id }) => lifecycleRpc(() => engineeringRuns.cancel(pin, id)) }),
      'evaluation.engineering.prepareRun': rpcMethod({ access: 'ownUi', input: engineeringLookup, handler: ({ pin, id }) => lifecycleRpc(() => engineeringRuns.prepareRun(pin, id)) }),
      'evaluation.secretary.inspect': rpcMethod({ access: 'ownUi', input: z.strictObject({ subject: pinSchema.optional() }).default({}), handler: ({ subject }) => lifecycleRpc(() => secretaryEvaluation.inspect(subject)) }),
      'evaluation.secretary.scenarioJudge': rpcMethod({ access: 'ownUi', input: z.strictObject({ scenario: scenarioLock, subject: pinSchema.optional() }), handler: ({ subject, scenario }) => lifecycleRpc(() => secretaryEvaluation.scenarioJudge(scenario, subject)) }),
      'evaluation.secretary.scenarioReadme': rpcMethod({ access: 'ownUi', input: z.strictObject({ scenario: scenarioLock }), handler: ({ scenario }) => lifecycleRpc(() => secretaryEvaluation.scenarioReadme(scenario)) }),
      'evaluation.secretary.start': rpcMethod({ access: 'ownUi', input: secretaryRunStart, handler: input => lifecycleRpc(() => secretaryRuns.start(input)) }),
      'evaluation.secretary.run': rpcMethod({ access: 'ownUi', input: secretaryRunLookup, handler: input => lifecycleRpc(() => secretaryRuns.run(input)) }),
      'evaluation.secretary.cancel': rpcMethod({ access: 'ownUi', input: secretaryRunId, handler: input => lifecycleRpc(() => secretaryRuns.cancel(input)) }),
      'evaluation.secretary.prepareRun': rpcMethod({ access: 'ownUi', input: secretaryRunId, handler: input => lifecycleRpc(() => secretaryRuns.prepareRun(input)) }),
      'evaluation.secretary.prepare': rpcMethod({ access: 'ownUi', input: secretaryEvaluationPrepare, handler: input => lifecycleRpc(() => secretaryEvaluation.prepare(input)) }),
      'evaluation.secretary.submit': rpcMethod({ access: 'ownUi', input: secretaryEvaluationSubmit, handler: input => lifecycleRpc(() => secretaryEvaluation.submit(input)) }),
      'evaluation.secretary.confirmPreview': rpcMethod({ access: 'ownUi', input: secretaryEvaluationSubmit, handler: input => lifecycleRpc(() => secretaryEvaluation.confirmPreview(input)) }),
      'evaluation.scenarios.list': rpcMethod({ capability: 'evaluation', access: localScenarioAccess, handler: () => lifecycleRpc(() => localScenarioStore.list()) }),
      'evaluation.scenarios.get': rpcMethod({ capability: 'evaluation', access: localScenarioAccess, input: z.strictObject({ slug: localScenarioSlugSchema }), handler: ({ slug }) => lifecycleRpc(() => localScenarioStore.get(slug)) }),
      'evaluation.scenarios.save': rpcMethod({ capability: 'evaluation', access: localScenarioAccess, input: localScenarioSaveInput, handler: input => lifecycleRpc(() => localScenarioStore.save(input)) }),
      'evaluation.scenarios.delete': rpcMethod({ capability: 'evaluation', access: localScenarioAccess, input: z.strictObject({ slug: localScenarioSlugSchema }), handler: ({ slug }) => lifecycleRpc(() => localScenarioStore.delete(slug)) }),
      'evaluation.scenarios.scanPrivacy': rpcMethod({
        capability: 'evaluation', access: localScenarioAccess,
        input: z.union([z.strictObject({ text: z.string().max(256 * 1024) }), z.strictObject({ texts: z.array(z.string().max(256 * 1024)).max(32) })]),
        handler: input => ({ findings: 'texts' in input ? scanSensitiveFields(input.texts) : scanSensitiveText(input.text) }),
      }),
      'evaluation.scenarios.redactPrivacy': rpcMethod({
        capability: 'evaluation', access: localScenarioAccess,
        input: z.union([z.strictObject({ text: z.string().max(256 * 1024) }), z.strictObject({ texts: z.array(z.string().max(256 * 1024)).max(32) })]),
        handler: input => 'texts' in input
          ? { texts: input.texts.map(redactSensitiveText), findings: scanSensitiveFields(input.texts) }
          : { text: redactSensitiveText(input.text), findings: scanSensitiveText(input.text) },
      }),
      'evaluation.scenarios.syncPrivate': rpcMethod({ access: 'ownUi', input: localScenarioSyncPrivateInput, handler: input => lifecycleRpc(() => localScenarioCloud.syncPrivate(input)) }),
      'evaluation.scenarios.previewPublic': rpcMethod({ access: 'ownUi', input: localScenarioPreviewPublicInput, handler: input => lifecycleRpc(() => localScenarioCloud.previewPublic(input)) }),
      'evaluation.scenarios.confirmPublic': rpcMethod({ access: 'ownUi', input: localScenarioConfirmPublicInput, handler: input => lifecycleRpc(() => localScenarioCloud.confirmPublic(input)) }),
      'evaluation.local.subjects': rpcMethod({ access: 'ownUi', handler: () => lifecycleRpc(() => localEvaluationRuns.subjects()) }),
      'evaluation.local.inspect': rpcMethod({ access: 'ownUi', input: localEvaluationSubjectSchema, handler: subject => lifecycleRpc(() => localEvaluationRuns.inspect(subject)) }),
      'evaluation.local.start': rpcMethod({ access: 'ownUi', input: localEvaluationStartSchema, handler: input => lifecycleRpc(() => localEvaluationRuns.start(input)) }),
      'evaluation.local.get': rpcMethod({ access: 'ownUi', input: localEvaluationRunIdSchema, handler: ({ id }) => lifecycleRpc(() => localEvaluationRuns.get(id)) }),
      'evaluation.local.cancel': rpcMethod({ access: 'ownUi', input: localEvaluationRunIdSchema, handler: ({ id }) => lifecycleRpc(() => localEvaluationRuns.cancel(id)) }),
    }),
  };
});

export default evaluationPlugin;
