import {
  EVALUATION_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type PluginManifest,
} from '@vortex-of-ai/ai-law-contracts';

export const PLUGIN_ID = 'shiko.evaluation';
export const PLUGIN_NAME = '评测 · Shiko Evaluation';

export const EVALUATION_METHODS = [
  'evaluation.account',
  'evaluation.signIn',
  'evaluation.cancelSignIn',
  'evaluation.signOut',
  'evaluation.engineering.inspect',
  'evaluation.engineering.start',
  'evaluation.engineering.get',
  'evaluation.engineering.cancel',
  'evaluation.engineering.prepareRun',
  'evaluation.secretary.inspect',
  'evaluation.secretary.scenarioJudge',
  'evaluation.secretary.scenarioReadme',
  'evaluation.secretary.start',
  'evaluation.secretary.run',
  'evaluation.secretary.cancel',
  'evaluation.secretary.prepareRun',
  'evaluation.secretary.prepare',
  'evaluation.secretary.submit',
  'evaluation.secretary.confirmPreview',
  'evaluation.scenarios.list',
  'evaluation.scenarios.get',
  'evaluation.scenarios.save',
  'evaluation.scenarios.delete',
  'evaluation.scenarios.scanPrivacy',
  'evaluation.scenarios.redactPrivacy',
  'evaluation.scenarios.syncPrivate',
  'evaluation.scenarios.previewPublic',
  'evaluation.scenarios.confirmPublic',
  'evaluation.local.subjects',
  'evaluation.local.inspect',
  'evaluation.local.start',
  'evaluation.local.get',
  'evaluation.local.cancel',
] as const;

export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: '0.1.7',
  kind: 'composite',
  description: 'Local & official evaluation engine, scenario library, privacy scanning, and Web eval archive reporting.',
  privileges: ['evaluation', 'harness'],
  capabilities: [
    { name: EVALUATION_CAPABILITY, version: 1, methods: [...EVALUATION_METHODS] },
  ],
  entry: { module: './dist/index.js' },
  ui: { entry: 'ui/index.html', title: PLUGIN_NAME, modes: ['embedded'] },
};
