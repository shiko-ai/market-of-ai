import type { Selection } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketIssue, MarketPin, MarketReview } from './market-install-contract.js';
import type { MarketSupplyPlan, DependencyChoice, DependencyDelta, IdentitySupplyChoice } from './market-supply-types.js';

export const identityPublicFields = ['name', 'description', 'systemPrompt', 'categories', 'tags', 'model', 'reasoningEffort'] as const;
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

export interface IdentityMergeRequest {
  localId: string;
  target: MarketPin;
  forceRefresh?: boolean;
  choices?: Record<string, 'keep-local' | 'use-upstream'>;
  supplyChoice?: IdentitySupplyChoice;
  dependencyOptions?: Record<string, DependencyChoice>;
  confirmations?: string[];
}
export interface IdentityMergeApply extends IdentityMergeRequest {
  previewId: string;
}
export interface IdentityMergePreview {
  localId: string;
  base: IdentityBase;
  target: MarketPin;
  status: 'fast-forward' | 'three-way';
  previewId: string;
  previewSnapshotDigest: string;
  previewReceiptDigest: string;
  fields: Array<{ id: string; path: [IdentityPublicField | 'tools']; base: IdentityFieldValue | Selection[];
    local: IdentityFieldValue | Selection[]; upstream: IdentityFieldValue | Selection[]; kind: 'local' | 'upstream' | 'conflict' }>;
  ready: boolean;
  supplyPlan: MarketSupplyPlan;
  dependencyDeltas: DependencyDelta[];
  reviews: MarketReview[];
  issues: MarketIssue[];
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
