import type { MarketPin } from './market-install-contract.js';

export const identityPublicFields = ['name', 'description', 'systemPrompt', 'categories', 'tags'] as const;
export type IdentityPublicField = typeof identityPublicFields[number];
export type IdentityFieldValue = string | string[] | null;

export interface IdentityBase {
  version: string;
  commit: string;
  content_sha256: string;
}

export interface IdentityInstanceReceipt {
  localId: string;
  marketId: string;
  base: IdentityBase;
  updatedAt?: string;
}

export interface IdentityMergeRequest { localId: string; target: MarketPin }
export interface IdentityMergeApply extends IdentityMergeRequest {
  previewId: string;
  choices?: Record<string, 'keep-local' | 'use-upstream'>;
}
export interface IdentityMergePreview {
  localId: string;
  base: IdentityBase;
  target: MarketPin;
  status: 'fast-forward' | 'three-way';
  previewId: string;
  previewSnapshotDigest: string;
  previewReceiptDigest: string;
  fields: Array<{ id: string; path: [IdentityPublicField]; base: IdentityFieldValue; local: IdentityFieldValue;
    upstream: IdentityFieldValue; kind: 'local' | 'upstream' | 'conflict' }>;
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
