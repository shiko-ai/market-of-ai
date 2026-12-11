import {
  packageDigest,
  requireCatalog,
  type MarketPackageFile,
  type MarketResolved,
  type VerifiedMarketPackage,
} from './market-catalog-format.js';
import type { MarketPin } from './market-install-contract.js';
import type { TemplateType } from './market-template-types.js';

export type ApprovedBasePackageType = 'skill' | 'mcp' | 'identity_template' | TemplateType;

/**
 * Narrow read-only package resolver interface consumed by `shiko.evaluation`.
 * Implemented directly by `MarketCatalog` in `shiko.market` and via capability RPC
 * (`market.package.resolve` / `market.package.approvedBase`) in `shiko.evaluation`,
 * keeping `~/.shiko/cache/market/objects.git` single-owner.
 */
export interface MarketPackageResolver {
  resolve(input: MarketPin): Promise<MarketResolved>;
  identityBase(input: MarketPin & { content_sha256: string }): Promise<VerifiedMarketPackage>;
  templateBase(input: MarketPin & { content_sha256: string }, type: TemplateType): Promise<VerifiedMarketPackage>;
}

export interface WireMarketPackageFile {
  path: string;
  mode: string;
  bytesBase64: string;
}

export interface WireVerifiedMarketPackage extends Omit<VerifiedMarketPackage, 'files'> {
  files: WireMarketPackageFile[];
}

export interface WireMarketResolved {
  catalog_revision: number;
  packages: WireVerifiedMarketPackage[];
}

export function encodeVerifiedPackage(pkg: VerifiedMarketPackage): WireVerifiedMarketPackage {
  return {
    ...pkg,
    files: pkg.files.map(file => ({
      path: file.path,
      mode: file.mode,
      bytesBase64: Buffer.from(file.bytes).toString('base64'),
    })),
  };
}

export function decodeVerifiedPackage(wire: WireVerifiedMarketPackage): VerifiedMarketPackage {
  const files: MarketPackageFile[] = wire.files.map(file => ({
    path: file.path,
    mode: file.mode,
    bytes: Buffer.from(file.bytesBase64, 'base64'),
  }));
  requireCatalog(
    packageDigest(files, wire.dependency_lock) === wire.content_sha256,
    `${wire.id}@${wire.version} 的包内容摘要校验失败`,
  );
  return { ...wire, files };
}

export function encodeResolvedPackages(resolved: MarketResolved): WireMarketResolved {
  return {
    catalog_revision: resolved.catalog_revision,
    packages: resolved.packages.map(encodeVerifiedPackage),
  };
}

export function decodeResolvedPackages(wire: WireMarketResolved): MarketResolved {
  return {
    catalog_revision: wire.catalog_revision,
    packages: wire.packages.map(decodeVerifiedPackage),
  };
}
