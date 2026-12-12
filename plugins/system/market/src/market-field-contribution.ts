import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import { sealedPurposeTemplate } from '@shiko-ai/system-shared';
import type { MarketCatalog } from './market-catalog.js';
import type { IdentityContribution } from '@shiko-ai/system-shared';
import { MarketInstallError } from '@shiko-ai/system-shared';
import type { McpContribution } from '@shiko-ai/system-shared';
import { MarketPublication, intakeResponseError, type PublicationDraft } from './market-publication.js';
import { revisionPurpose } from './market-publication-purpose.js';
import { publicTemplateValue } from '@shiko-ai/system-shared';
import type { TemplateContribution, TemplateType } from '@shiko-ai/system-shared';

export type FieldContributionType = 'identity' | 'mcp' | TemplateType;
export type FieldContributionSelection = IdentityContribution | McpContribution | TemplateContribution;
export interface FieldContributionDraft extends PublicationDraft {
  selection?: FieldContributionSelection;
  version?: string;
}

const invalid = (message: string) => new MarketInstallError('PUBLICATION_CONTRIBUTION_INVALID', message);
const started = z.object({
  status: z.number().int(),
  draftId: z.uuid(),
  origin: z.string(),
  body: z.unknown().optional(),
  repository: z.string().optional(),
  expiresAt: z.string().optional(),
});

function nextPatch(base: string) {
  const parts = /^(\d+\.\d+\.)(\d+)$/.exec(base);
  return parts ? parts[1] + (BigInt(parts[2]) + 1n).toString() : '';
}

export class MarketFieldContribution extends MarketPublication<FieldContributionDraft> {
  constructor(
    home: string,
    host: PluginHostBridge,
    private readonly type: FieldContributionType,
    private readonly catalog: Pick<MarketCatalog, 'identityBase' | 'templateBase'>,
  ) {
    super(home, host, `publication-${type}-contribution.json`, () => ({}), 'contributions');
  }

  stage(select: () => Promise<FieldContributionSelection>) {
    return this.change(async (draft, slot) => {
      if (draft.remote) throw invalid('已有贡献草稿，请先核对或取消原草稿后再重新选取。');
      const selection = await select();
      if (this.type === 'identity' && !selection.changes.every(c => publicTemplateValue(c.before) && publicTemplateValue(c.after))) {
        throw invalid('请仅选择可公开且不含凭据的字段。');
      }
      return this.save(slot, {
        selection,
        ...(this.type === 'mcp' && { version: nextPatch(selection.base.version) }),
      });
    });
  }

  editVersion(version: string) {
    return this.change(async (draft, slot) => {
      if (!draft.remote && draft.selection) return this.save(slot, { ...draft, version });
    });
  }

  preview(version?: string) {
    return this.change(async (draft, slot) => {
      if (draft.remote || !draft.selection) throw invalid('请先从本机副本勾选要向原作者提交的改动。');
      const { selection } = draft;
      if (this.type === 'identity') {
        const archived = await this.catalog.identityBase({ id: selection.market_id, ...selection.base });
        const changes = revisionPurpose(selection.changes, sealedPurposeTemplate(archived, 'identity_template')?.description);
        return this.previewSubmission(slot, draft, { identity_selection: { ...selection, changes } }, selection.market_id);
      }
      if (this.type === 'mcp') {
        const next = (version ?? draft.version ?? '').trim();
        if (!next) throw invalid('请填写递增的新版本号。');
        const before = await this.save(slot, { ...draft, version: next });
        return this.previewSubmission(slot, before, { mcp_selection: selection, next_version: next }, selection.market_id);
      }
      if (this.type === 'provider_preset') {
        return this.previewSubmission(slot, draft, { template_selection: selection }, selection.market_id);
      }
      if (!('resource_type' in selection) || selection.resource_type !== this.type) {
        throw invalid('所选模板的类型已变化。');
      }
      const archived = await this.catalog.templateBase({ id: selection.market_id, ...selection.base }, this.type);
      const changes = revisionPurpose(selection.changes, sealedPurposeTemplate(archived, this.type)?.description);
      return this.previewSubmission(slot, draft, { template_selection: { ...selection, changes } }, selection.market_id);
    });
  }

  authorize() {
    return this.changeReview(async (draft, slot) => {
      if (!draft.remote) throw invalid('请先预览脱敏贡献内容。');
      const current = await this.refreshReview(draft);
      const remote = current.remote;
      if (!remote || remote.review.result?.status === 'PR_CREATED' || remote.review.write_authorization?.authorized) {
        return this.save(slot, current);
      }
      const review = remote.review;
      if (review.issues?.length) throw invalid('请先解决预览中的问题后再授权。');
      if (!review.write_authorization) throw invalid('市场服务尚未开启贡献写入授权，请稍后重试。');
      if (review.write_authorization.status === 'pending') {
        await this.rpc('platform.contribution.cancel', { draftId: review.id });
      }
      const flow = started.parse(await this.rpc('platform.contribution.authorize', { draftId: review.id, expectedUserId: remote.accountId }));
      if (flow.draftId !== review.id || flow.origin !== remote.origin || (flow.repository && flow.repository !== review.repository)) {
        throw invalid('写授权响应与原草稿不符。');
      }
      if (flow.status !== 200) throw intakeResponseError(flow.status, flow.body);
      const pending = {
        ...review,
        write_authorization: {
          draft_id: review.id,
          repository: review.repository,
          purpose: 'contribution_fork_pr' as const,
          status: 'pending' as const,
          authorized: false,
          expires_at: flow.expiresAt,
        },
      };
      return this.save(slot, await this.refreshReview({ ...current, remote: { ...remote, review: pending } }));
    });
  }
}
