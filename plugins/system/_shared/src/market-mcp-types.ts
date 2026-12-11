import type { MarketPin } from './market-install-contract.js';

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

export interface McpInstanceReceipt {
  localId: string;
  marketId: string;
  base: McpBase;
  resolvedWorkspace?: string;
  updatedAt?: string;
}

export type McpValue = null | boolean | number | string | McpValue[] | { [key: string]: McpValue };
export interface McpFieldChange { path: string[]; before: McpValue; after: McpValue }
export interface McpMergeRequest { localId: string; target: MarketPin; workspace?: string }
export interface McpMergeApply extends McpMergeRequest {
  previewId: string;
  choices?: Record<string, 'keep-local' | 'use-upstream'>;
}
export interface McpMergePreview {
  localId: string;
  base?: McpBase;
  target: MarketPin;
  status: 'fast-forward' | 'three-way' | 'no-base';
  requiresWorkspace: boolean;
  workspace?: string;
  previewId: string;
  previewSnapshotDigest: string;
  previewReceiptDigest: string;
  fields: Array<{ id: string; path: string[]; base: McpValue; local: McpValue; upstream: McpValue;
    kind: 'local' | 'upstream' | 'conflict' | 'unknown' }>;
}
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
