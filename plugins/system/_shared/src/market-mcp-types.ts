import type { MarketResourceBaseline } from './market-identity-types.js';

type McpPackageType = 'npm' | 'pypi' | 'oci';
export type McpRegistryCarrier = { package_identifier: string; package_version: string; package_type?: McpPackageType }
  | { remote_url: string; remote_type: 'streamable-http' | 'sse' };
export type McpOrigin = 'npm' | 'pypi' | 'github' | 'mcp-registry' | 'remote';
export type McpUpstream = {
  origin: McpOrigin;
  reference: string;
  package_author?: string;
  package_scope?: string;
  author?: string;
  repository?: string;
  package_identifier?: string;
  package_version?: string;
  package_type?: McpPackageType;
  remote_url?: string;
  remote_type?: 'streamable-http' | 'sse';
};

export interface McpBase {
  version: string;
  commit: string;
  content_sha256: string;
  approvedEditableDigest?: string;
  upstream?: McpUpstream;
}

export interface McpInstanceReceipt extends MarketResourceBaseline {
  localId: string;
  marketId: string;
  base: McpBase;
  resolvedWorkspace?: string;
  updatedAt?: string;
}

export type McpValue = null | boolean | number | string | McpValue[] | { [key: string]: McpValue };
export interface McpFieldChange { path: string[]; before: McpValue; after: McpValue }
export interface McpContributionPreview {
  localId: string;
  previewId: string;
  changes: Array<McpFieldChange & { id: string; selectable: boolean }>;
}
export interface McpContribution {
  schema: 'shiko-mcp-contribution-v1';
  market_id: string;
  local_id: string;
  base: Pick<McpBase, 'version' | 'commit' | 'content_sha256'>;
  changes: McpFieldChange[];
  source?: { origin: McpOrigin; reference: string; carrier?: McpRegistryCarrier };
}
