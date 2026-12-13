import type { MarketRelease } from './market-install-contract.js';

export const identityPublicFields = ['name', 'description', 'systemPrompt', 'categories', 'tags'] as const;
export type IdentityPublicField = typeof identityPublicFields[number];
export type IdentityFieldValue = string | string[] | null;

export interface IdentityBase {
  version: string;
  commit: string;
  content_sha256: string;
}

export interface MarketResourceBaseline {
  baseDocument?: Record<string, unknown>;
  bindings?: Record<string, string>;
  dependencyLock?: MarketRelease['dependency_lock'];
}

export interface IdentityInstanceReceipt extends MarketResourceBaseline {
  localId: string;
  marketId: string;
  base: IdentityBase;
  updatedAt?: string;
  installedFor?: string;
}

export interface IdentityFieldChange {
  path: [IdentityPublicField];
  before: IdentityFieldValue;
  after: IdentityFieldValue;
}
export interface IdentityContributionPreview {
  localId: string;
  previewId: string;
  changes: Array<IdentityFieldChange & { id: string; selectable: boolean }>;
}
export interface IdentityContribution {
  schema: 'shiko-identity-contribution-v1';
  market_id: string;
  local_id: string;
  base: IdentityBase;
  changes: IdentityFieldChange[];
}
