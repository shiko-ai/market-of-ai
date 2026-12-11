import type { MarketPin } from './market-install-contract.js';

export interface SkillUpstream { repository: string; path: string; commit: string; subtree_sha256: string }
export interface SkillFork { id: string; version: string; commit: string; owner_github: string }
export interface SkillBase {
  version: string;
  commit: string;
  content_sha256: string;
  approvedEditableDigest?: string;
  upstream?: SkillUpstream;
}
export interface SkillInstanceReceipt { localId: string; marketId: string; base: SkillBase; forkedFrom?: SkillFork; updatedAt?: string }

export type SkillResolution = 'keep-local' | 'use-upstream' | 'manual';
export interface SkillMergeChoice { resolution: SkillResolution; text?: string }
export interface SkillHunk {
  id: string;
  path: string;
  kind: 'text' | 'file';
  line?: number;
  base: string;
  local: string;
  upstream: string;
  conflict: boolean;
  suggested?: Exclude<SkillResolution, 'manual'>;
}
export interface SkillMergeRequest { localId: string; target: MarketPin }
export interface SkillMergeApply extends SkillMergeRequest { previewId: string; choices?: Record<string, SkillMergeChoice> }
export interface SkillMergePreview {
  localId: string;
  target: MarketPin;
  base?: SkillBase;
  previewId: string;
  status: 'fast-forward' | 'three-way' | 'no-base';
  issue?: 'BASE_SNAPSHOT_UNAVAILABLE_OFFLINE';
  currentEditableDigest: string;
  previewSnapshotDigest: string;
  previewReceiptDigest: string;
  hunks: SkillHunk[];
}

export type SkillGitMode = '100644' | '100755' | '120000';
export interface SkillContributionFile {
  path: string;
  old_mode: SkillGitMode | null;
  new_mode: SkillGitMode | null;
  old_sha256: string | null;
  new_bytes_base64: string | null;
}
export interface SkillContribution {
  schema: 'shiko-skill-contribution-v1';
  market_id: string;
  local_id: string;
  base: Pick<SkillBase, 'version' | 'commit' | 'content_sha256'>;
  target: { repository: string; path: string; commit: string };
  files: SkillContributionFile[];
}
export interface SkillContributionPreview {
  localId: string;
  previewId: string;
  target: SkillContribution['target'];
  hunks: SkillHunk[];
}

export const sealedSkillEntry = 'payload/SKILL.md';
export const privateAcceptanceRepository = 'Xiao-Lu-Liu/agora-m1-acceptance';
