import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidPluginId, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import type { CommunityMaterial } from '@vortex-of-ai/ai-tide-core';
import type { VerifiedMarketPackage } from './market-catalog.js';
import { hash } from '@shiko-ai/system-shared';
import type { MarketCommunityPluginRelease, MarketPluginRelease } from '@shiko-ai/system-shared';
import { resourceSnapshot } from '@shiko-ai/system-shared';
import { error, packageDocument } from '@shiko-ai/system-shared';

type Executable = 'channel' | 'harness_adapter';
interface SignedRelease { pluginId: string; version: string; target: string; sha256: string; signature: string }
type NativeRelease = Pick<SignedRelease, 'version' | 'target' | 'sha256'>;
interface Verify {
  ok: boolean;
  action?: MarketPluginRelease['action'];
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  recoveryPending?: boolean;
  publisherFingerprint?: string;
  signatureValid?: boolean;
  targetCompatible?: boolean;
  digestStatus: string;
  trustStatus?: string;
  reasons: string[];
  archiveSignatureValid?: boolean;
  localTrustStatus?: MarketCommunityPluginRelease['localTrustStatus'];
  localPinnedSpkiSha256?: string | null;
  isolationSupport?: MarketCommunityPluginRelease['isolationSupport'];
  revocationStatus?: MarketCommunityPluginRelease['revocationStatus'];
  revocationReason?: string;
  fixedVersion?: string;
  adoptable?: boolean;
  trustIntent?: boolean;
}

export const marketHost = <T>(host: PluginHostBridge, method: string, params: Record<string, unknown> = {}) =>
  host.callCapability<T>('shiko.market.installation', method, params, { pluginId: 'vortex.market-installation' });

type StagedPlugin = { source: string; signature: SignedRelease; type: Executable; community?: CommunityMaterial };
export async function stageMarketPlugin(home: string, pkg: VerifiedMarketPackage, type: Executable) {
  const community = pkg.communityMaterial;
  if (pkg.source !== 'official' ? !community : pkg.manifest.owner_github !== 'official' || !!community) {
    throw error('PLUGIN_VERIFICATION_FAILED', '可执行包缺少与来源一致的封存证明。');
  }
  const manifest = pkg.manifest, slug = pkg.id.split('/')[1];
  const expectedId = community?.release.native_plugin_id ?? (type === 'channel' ? 'shiko.channel-' : 'vortex.adapter.') + slug;
  const archive = pkg.files.find(file => file.path === manifest.entrypoints.plugin && file.mode !== '120000')?.bytes;
  const raw = packageDocument(pkg, manifest, 'signature');
  if (!archive || !manifest.entrypoints.plugin?.endsWith('.tar.gz') || !manifest.entrypoints.publisher_key
    || !isValidPluginId(raw.pluginId) || raw.pluginId !== expectedId || raw.version !== pkg.version ||
    typeof raw.target !== 'string' || typeof raw.signature !== 'string' || hash(archive) !== raw.sha256) {
    throw error('INVALID_PLUGIN_RELEASE', '归档、原生插件 ID、版本或签名声明与封存发行不符。');
  }
  const signature = raw as unknown as SignedRelease;
  const root = join(home, 'market', 'stage');
  await resourceSnapshot(home, join(root, '.check'));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'release-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const source = join(directory, 'plugin.tar.gz');
    await writeFile(source, archive, { flag: 'wx', mode: 0o600 });
    return { input: { source, signature, type, ...(community ? { community } : {}) }, cleanup };
  } catch (cause) {
    await cleanup();
    throw cause;
  }
}

export async function prepareMarketPlugin(home: string, host: PluginHostBridge, pkg: VerifiedMarketPackage, type: Executable) {
  const manifest = pkg.manifest;
  const call = <T>(method: string, params: Record<string, unknown>) => marketHost<T>(host, method, params);
  async function stage<T>(run: (input: StagedPlugin) => Promise<T>) {
    const staged = await stageMarketPlugin(home, pkg, type);
    try { return await run(staged.input); } finally { await staged.cleanup(); }
  }

  const report = await stage(input => call<Verify>('plugins.verify', input));
  const material = pkg.communityMaterial;
  const community = material && {
    ownerGithub: material.ownerGithub, ownerGithubId: material.release.owner_github_id, sourceRepo: material.build.source_repo,
    sourceCommit: material.build.source_commit, buildMode: material.build.build_mode, egressHosts: material.egressHosts,
    declaredCapabilities: [type === 'channel' ? 'channel.provider' : 'harness.adapter'], declaredRuntimeTarget: material.release.target_id,
    catalogPublisherSpkiSha256: material.release.signer_spki_sha256, localPinnedSpkiSha256: report.localPinnedSpkiSha256 ?? null,
    localTrustStatus: report.localTrustStatus ?? 'untrusted', publisherKeyStatus: material.publisherKeyStatus,
    isolationSupport: report.isolationSupport ?? 'unsupported',
    revocationStatus: report.revocationStatus ?? 'critical', archiveSignatureValid: report.archiveSignatureValid === true,
    revocationReason: report.revocationReason, fixedVersion: report.fixedVersion, adoptable: report.adoptable === true,
    trustIntent: report.trustIntent === true,
  } satisfies MarketCommunityPluginRelease;
  const signature = packageDocument(pkg, pkg.manifest, 'signature') as unknown as SignedRelease;
  const release: MarketPluginRelease = {
    pluginId: signature.pluginId, version: signature.version, target: signature.target, archiveSha256: signature.sha256,
    publisherFingerprint: report.publisherFingerprint, activeVersion: report.activeVersion, activeTarget: report.activeTarget,
    activeSha256: report.activeSha256, action: report.action, signatureValid: (community?.archiveSignatureValid ?? report.signatureValid) === true,
    targetCompatible: report.targetCompatible === true,
  };
  const accepted = report.ok && (community ? community.localTrustStatus === 'trusted' && community.isolationSupport === 'enforced' &&
    community.adoptable : report.trustStatus === 'official') && report.digestStatus === 'matched'
    && release.signatureValid && release.targetCompatible && release.action !== 'downgrade-blocked';
  const same = release.activeVersion === release.version && release.activeTarget === release.target && release.activeSha256 === release.archiveSha256;
  const { activeVersion, activeTarget, activeSha256 } = release;
  const expectedActive = activeVersion ? { version: activeVersion,
    ...(activeTarget ? { target: activeTarget } : {}), ...(activeSha256 ? { sha256: activeSha256 } : {}) } : null;
  const runtimeTarget = type === 'harness_adapter' && typeof manifest.compat.target_id === 'string' ? manifest.compat.target_id : undefined;
  return {
    release, community, accepted, same, reasons: report.reasons, expectedActive, recoveryPending: report.recoveryPending === true,
    async install(allowAdapter: boolean) {
      await stage(input => call<NativeRelease>('plugins.install', { ...input, allowAdapter, expectedActive, ...(runtimeTarget ? { runtimeTarget } : {}) }));
      const installed = { version: signature.version, target: signature.target, sha256: signature.sha256 };
      return async () => {
        if (!expectedActive) {
          await call('plugins.uninstallNew', { id: signature.pluginId, expectedActive: installed });
        } else if (expectedActive.target && expectedActive.sha256) {
          await call('plugins.rollback', { id: signature.pluginId, version: expectedActive.version,
            target: expectedActive.target, expectedActive: installed });
        } else {
          throw error('ROLLBACK_REQUIRES_HOST', '原活动插件来自应用内置发行，请通过宿主恢复。');
        }
      };
    },
  };
}
