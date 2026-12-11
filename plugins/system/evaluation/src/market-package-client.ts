import { MARKET_CAPABILITY, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import {
  decodeResolvedPackages,
  decodeVerifiedPackage,
  type ApprovedBasePackageType,
  type MarketPackageResolver,
  type MarketPin,
  type MarketResolved,
  type TemplateType,
  type VerifiedMarketPackage,
  type WireMarketResolved,
  type WireVerifiedMarketPackage,
} from '@shiko-ai/system-shared';

/**
 * Unidirectional read-only package resolver for `shiko.evaluation`.
 * Delegates all catalog git reads to `shiko.market` over the `market` capability
 * (`market.package.resolve` / `market.package.approvedBase`) and verifies content digests locally.
 */
export function createMarketPackageClient(host: PluginHostBridge): MarketPackageResolver {
  async function approvedBase(
    input: MarketPin & { content_sha256: string },
    type: ApprovedBasePackageType,
  ): Promise<VerifiedMarketPackage> {
    const wire = await host.callCapability<WireVerifiedMarketPackage>(
      MARKET_CAPABILITY,
      'market.package.approvedBase',
      { ...input, type },
    );
    return decodeVerifiedPackage(wire);
  }

  return {
    async resolve(input: MarketPin): Promise<MarketResolved> {
      const wire = await host.callCapability<WireMarketResolved>(
        MARKET_CAPABILITY,
        'market.package.resolve',
        { ...input },
      );
      return decodeResolvedPackages(wire);
    },
    identityBase(input: MarketPin & { content_sha256: string }) {
      return approvedBase(input, 'identity_template');
    },
    templateBase(input: MarketPin & { content_sha256: string }, type: TemplateType) {
      return approvedBase(input, type);
    },
  };
}
