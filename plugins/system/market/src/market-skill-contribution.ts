import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { readJsonFile, writeJsonAtomic, z } from '@vortex-of-ai/ai-tide-core';
import { MarketInstallError } from '@shiko-ai/system-shared';
import { MarketPublication, intakeResponseError, type PublicationDraft } from './market-publication.js';
import type { MarketSkills } from './market-skill-lifecycle.js';
import type { SkillContribution } from '@shiko-ai/system-shared';

type Selection = Omit<SkillContribution, 'files' | 'schema'> & { snapshotId: string; paths: string[]; requiresVersion: boolean };
export interface SkillContributionDraft extends PublicationDraft { selection?: Selection; version?: string }

const invalid = (message: string) => new MarketInstallError('PUBLICATION_CONTRIBUTION_INVALID', message);
const started = z.object({ status: z.number().int(), draftId: z.uuid(), origin: z.string(),
  body: z.unknown().optional(), repository: z.string().optional(), expiresAt: z.string().optional() });

export class MarketSkillContribution extends MarketPublication<SkillContributionDraft> {
  constructor(home: string, host: PluginHostBridge, private readonly skills: Pick<MarketSkills, 'contributionExport'>) {
    super(home, host, 'publication-skill-contribution.json', () => ({}), 'contributions');
  }

  private snapshotPath(id: string) {
    return join(this.home, 'market', 'publication-drafts', `${z.uuid().parse(id)}.json`);
  }

  stage(localId: string, previewId: string, selected: string[]) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('已有回传草稿，请在市场「投稿 → 回传改动」查看原稿。');
      const selection = await this.skills.contributionExport(localId, previewId, selected);
      const snapshotId = randomUUID();
      const { market_id, local_id, base, target, files } = selection;
      const requiresVersion = target.commit === base.commit && target.path === `${market_id}/payload`;
      const path = this.snapshotPath(snapshotId);
      await writeJsonAtomic(path, selection);
      let next: SkillContributionDraft;
      try {
        next = await this.save(slot, { selection: { snapshotId, market_id, local_id, base, target, requiresVersion,
          paths: files.map(file => file.path) } });
      } catch (error) {
        await rm(path, { force: true }).catch(() => undefined);
        throw error;
      }
      await this.afterReset(draft);
      return next;
    });
  }

  editVersion(version: string) {
    return this.change(async (draft, slot) => {
      if (!draft.remote && draft.selection) return this.save(slot, { ...draft, version });
    });
  }

  preview(version?: string) {
    return this.change(async (draft, slot) => {
      const staged = draft.selection;
      if (draft.remote || !staged) throw invalid('请先从已安装的 Skill 副本勾选要回传的改动。');
      const selection = await readJsonFile<SkillContribution>(this.snapshotPath(staged.snapshotId));
      if (!selection) throw invalid('所选改动已不可用，请回到本机副本重新选取。');
      const next = staged.requiresVersion ? (version ?? draft.version ?? '').trim() : undefined;
      if (staged.requiresVersion && !next) throw invalid('请填写递增的新版本。');
      const saved = await this.save(slot, { ...draft, version: next });
      return this.previewSubmission(slot, saved, { selection, ...(next && { next_version: next }) }, staged.market_id, review => {
        if (review.base?.commit !== staged.base.commit || review.base?.version !== staged.base.version ||
            review.base?.content_sha256 !== staged.base.content_sha256 || review.commit !== staged.target.commit ||
            review.repository.toLowerCase() !== staged.target.repository.toLowerCase() || review.path !== staged.target.path ||
            review.version !== (next ?? staged.base.version)) throw invalid('服务端返回的回传目标或封存基线与选稿不符。');
      });
    });
  }

  authorize() {
    return this.changeReview(async (draft, slot) => {
      if (!draft.remote) throw invalid('请先核对回传预览。');
      const current = await this.refreshReview(draft);
      const remote = current.remote;
      if (!remote || remote.review.result?.status === 'PR_CREATED' || remote.review.write_authorization?.authorized)
        return this.save(slot, current);
      const review = remote.review;
      if (review.issues?.length) throw invalid('请解决预览中的问题后再授权。');
      if (!review.write_authorization) throw invalid('市场服务尚未提供桌面写授权，请稍后重试。');
      if (review.write_authorization?.status === 'pending')
        await this.rpc('platform.contribution.cancel', { draftId: review.id });
      const flow = started.parse(await this.rpc('platform.contribution.authorize', { draftId: review.id, expectedUserId: remote.accountId }));
      if (flow.draftId !== review.id || flow.origin !== remote.origin || (flow.repository && flow.repository !== review.repository))
        throw invalid('写授权响应与原草稿不符。');
      if (flow.status !== 200) throw intakeResponseError(flow.status, flow.body);
      const pending = { ...review, write_authorization: { draft_id: review.id, repository: review.repository,
        purpose: 'contribution_fork_pr' as const, status: 'pending' as const, authorized: false, expires_at: flow.expiresAt } };
      return this.save(slot, await this.refreshReview({ ...current, remote: { ...remote, review: pending } }));
    });
  }

  protected override async afterReset(draft: SkillContributionDraft) {
    const snapshot = z.uuid().safeParse(draft.selection?.snapshotId);
    if (snapshot.success) await rm(this.snapshotPath(snapshot.data), { force: true }).catch(() => undefined);
  }
}
