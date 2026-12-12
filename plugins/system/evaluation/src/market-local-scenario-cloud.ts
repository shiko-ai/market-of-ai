import { z } from '@vortex-of-ai/ai-tide-core';
import {
  contentDigest,
  namedText,
  privateScenarioOption,
  type ScenarioOption,
} from './market-assessment-library.js';
import { fullCommit, version as semverSchema } from '@shiko-ai/system-shared';
import { error } from '@shiko-ai/system-shared';
import type { PublicationAccount } from '@shiko-ai/system-shared';
import {
  computeLocalScenarioDigest,
  localScenarioSlugSchema,
  normalizeScenarioEffort,
  normalizeScenarioFocusTags,
  normalizeScenarioTrack,
  scanSensitiveFields,
  type LocalScenarioDetail,
  type LocalScenarioStore,
} from './market-local-scenarios.js';

type CoreRpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;

export const localScenarioSyncPrivateInput = z.strictObject({
  slug: localScenarioSlugSchema,
  allowSensitivePrivate: z.boolean().default(false),
});

export const localScenarioPreviewPublicInput = z.strictObject({
  slug: localScenarioSlugSchema,
  summary: z.string().trim().max(240).optional(),
  categories: z.array(z.string().trim().min(1).max(64)).max(4).optional(),
  license: z.string().trim().min(1).max(64).default('CC-BY-4.0'),
});

export const localScenarioConfirmPublicInput = z.strictObject({
  slug: localScenarioSlugSchema,
  draftId: z.uuid(),
  previewSha256: contentDigest,
});

const scenarioPrReceiptSchema = z.object({
  number: z.number().int().positive(),
  branch: z.string().min(1),
  commit_sha: fullCommit.or(z.literal('')).optional(),
  state: z.string().min(1),
  url: z.string(),
});

export const scenarioContributionReviewSchema = z.object({
  draft_id: z.uuid(),
  private_scenario_id: z.uuid(),
  version: semverSchema,
  content_sha256: contentDigest,
  preview_sha256: contentDigest,
  status: z.string().min(1),
  files: z.array(namedText).min(1),
  pr: scenarioPrReceiptSchema.optional(),
});

export type ScenarioContributionReview = z.infer<typeof scenarioContributionReviewSchema>;

export interface LocalScenarioSyncPrivateResult {
  scenario: LocalScenarioDetail;
  cloud: Extract<ScenarioOption, { private_scenario_id: string }>;
}

export interface LocalScenarioContributionResult {
  scenario: LocalScenarioDetail;
  review: ScenarioContributionReview;
}

function extractIntakeError(status: number, body: unknown, fallback: string): string {
  const parsed = z
    .object({
      code: z.string().optional(),
      message: z.string().min(1),
      issues: z
        .array(z.object({ path: z.string().optional(), file: z.string().optional(), message: z.string() }))
        .optional(),
    })
    .safeParse(body);
  if (!parsed.success) return `${fallback}（HTTP ${status}）`;
  const detail = parsed.data.issues?.length
    ? `：${parsed.data.issues.map(i => `${i.path ?? i.file ?? '题包'} ${i.message}`).join('；')}`
    : '';
  return `${parsed.data.message}${detail}`;
}

function collectScenarioTexts(detail: LocalScenarioDetail): string[] {
  return [
    detail.name,
    detail.prompt,
    ...detail.followUpTurns,
    detail.rubric,
    ...detail.materials.map(m => m.text),
  ];
}

function hasLegacyUnnormalizedFields(detail: LocalScenarioDetail): boolean {
  const normTrack = normalizeScenarioTrack(detail.track);
  const normFocus = normalizeScenarioFocusTags(detail.focusTags);
  const normEffort = normalizeScenarioEffort(detail.effort);
  if (
    detail.track !== normTrack ||
    detail.effort !== normEffort ||
    detail.focusTags.length !== normFocus.length ||
    detail.focusTags.some((t, idx) => t !== normFocus[idx])
  ) {
    return true;
  }
  const scenFile = detail.files.find(f => f.name === 'scenario.json');
  if (!scenFile) return false;
  try {
    const raw = JSON.parse(scenFile.text) as {
      acceptance?: { auto_checks?: Array<{ core_for?: unknown[] }> };
    };
    return Boolean(raw.acceptance?.auto_checks?.some(c => Array.isArray(c.core_for) && c.core_for.length === 0));
  } catch {
    return false;
  }
}

export class LocalScenarioCloudService {
  constructor(
    private readonly store: LocalScenarioStore,
    private readonly core: CoreRpc,
  ) {}

  private async requireOwner(): Promise<{ origin: string; accountId: string; githubLogin?: string }> {
    const account = await this.core<PublicationAccount>('platform.account.status', {});
    if (account.state !== 'logged-in' || !account.user?.id) {
      throw error('MARKET_LOGIN_REQUIRED', '请先登录市场 GitHub 账号，再将本机考题封存到云端或投稿公开题库。');
    }
    return {
      origin: account.origin,
      accountId: account.user.id,
      githubLogin: account.user.github_login,
    };
  }

  private async loadCloudCompliantScenario(slug: string): Promise<LocalScenarioDetail> {
    const detail = await this.store.get(slug);
    if (!detail) {
      throw error('EVAL_SCENARIO_UNAVAILABLE', `找不到本机考题「${slug}」。`);
    }
    if (!hasLegacyUnnormalizedFields(detail)) {
      return detail;
    }
    return this.store.save({
      slug: detail.slug,
      version: detail.version,
      name: detail.name,
      subjectTypes: detail.subjectTypes,
      track: normalizeScenarioTrack(detail.track),
      focusTags: normalizeScenarioFocusTags(detail.focusTags),
      effort: normalizeScenarioEffort(detail.effort),
      prompt: detail.prompt,
      followUpTurns: detail.followUpTurns,
      deliverables: detail.deliverables,
      materials: detail.materials,
      rubric: detail.rubric,
      autoChecks: detail.autoChecks,
      ...(detail.sourceKind ? { sourceKind: detail.sourceKind } : {}),
      ...(detail.sourceTitle ? { sourceTitle: detail.sourceTitle } : {}),
      overwrite: true,
    });
  }

  private buildPrivateUploadFiles(detail: LocalScenarioDetail): Array<{ name: string; text: string }> {
    const files = [...detail.files, { name: 'rubric.md', text: detail.rubric.trim() + '\n' }];
    const recomputed = computeLocalScenarioDigest(detail.files, detail.rubric);
    if (recomputed !== detail.contentSha256) {
      throw error('EVAL_SNAPSHOT_MISMATCH', '本机题包内容摘要核对不一致，请重新保存后再同步。');
    }
    const totalBytes = files.reduce((sum, f) => sum + Buffer.byteLength(f.text, 'utf8'), 0);
    if (totalBytes > 4 * 1024 * 1024) {
      throw error('PACKAGE_TOO_LARGE', '本机题包总大小超过云端 4MB 限额，请精简参考材料后再同步。');
    }
    for (const file of files) {
      if (Buffer.byteLength(file.text, 'utf8') > 128 * 1024) {
        throw error('PACKAGE_TOO_LARGE', `题包文件「${file.name}」超过单文件 128KB 限额，请精简后再同步。`);
      }
    }
    return files;
  }

  async syncPrivate(rawInput: z.input<typeof localScenarioSyncPrivateInput>): Promise<LocalScenarioSyncPrivateResult> {
    const input = localScenarioSyncPrivateInput.parse(rawInput);
    const owner = await this.requireOwner();
    const detail = await this.loadCloudCompliantScenario(input.slug);

    const findings = scanSensitiveFields(collectScenarioTexts(detail));
    if (findings.some(f => f.kind === 'secret_token')) {
      throw error(
        'SENSITIVE_CONTENT',
        '检测到疑似密钥或访问令牌，为保障凭据安全已拦截上传，请先执行「一键脱敏替换」并保存。',
      );
    }
    if (!input.allowSensitivePrivate && findings.length > 0) {
      throw error(
        'SENSITIVE_CONTENT',
        `检测到潜在敏感信息（${findings.map(f => `${f.label} ${f.count} 处`).join('、')}）。请先一键脱敏，或明确确认仅作为本人可见云端私题封存。`,
      );
    }

    const files = this.buildPrivateUploadFiles(detail);
    const sameOwnerPrevId =
      detail.cloudSync &&
      detail.cloudSync.origin === owner.origin &&
      detail.cloudSync.accountId === owner.accountId
        ? detail.cloudSync.privateScenarioId
        : undefined;

    const reply = await this.core<{ status: number; body: unknown }>('platform.account.request', {
      endpoint: 'eval.privateScenarios.sync',
      expectedUserId: owner.accountId,
      body: {
        ...(sameOwnerPrevId ? { private_scenario_id: sameOwnerPrevId } : {}),
        version: detail.version,
        name: detail.name,
        files,
      },
    });

    if (reply.status !== 200 && reply.status !== 201) {
      throw error(
        'CLOUD_SCENARIO_SYNC_FAILED',
        extractIntakeError(reply.status, reply.body, '上传封存云端私题失败'),
      );
    }

    const parsed = privateScenarioOption.safeParse(reply.body);
    if (!parsed.success || parsed.data.content_sha256 !== detail.contentSha256) {
      throw error('EVAL_SNAPSHOT_MISMATCH', '云端返回的私题封存记录或摘要与本机原件不符。');
    }

    const updated = await this.store.updateCloudSync(detail.slug, prev => ({
      origin: owner.origin,
      accountId: owner.accountId,
      privateScenarioId: parsed.data.private_scenario_id,
      version: parsed.data.version,
      contentSha256: parsed.data.content_sha256,
      syncedAt: new Date().toISOString(),
      ...(prev &&
      prev.origin === owner.origin &&
      prev.accountId === owner.accountId &&
      prev.contentSha256 === parsed.data.content_sha256 &&
      prev.contribution
        ? { contribution: prev.contribution }
        : {}),
    }));

    return {
      scenario: updated,
      cloud: parsed.data,
    };
  }

  async previewPublic(
    rawInput: z.input<typeof localScenarioPreviewPublicInput>,
  ): Promise<LocalScenarioContributionResult> {
    const input = localScenarioPreviewPublicInput.parse(rawInput);
    const owner = await this.requireOwner();
    const initial = await this.loadCloudCompliantScenario(input.slug);

    const summary = input.summary?.trim() || initial.name;
    const findings = scanSensitiveFields([...collectScenarioTexts(initial), summary]);
    if (findings.length > 0) {
      throw error(
        'SENSITIVE_CONTENT',
        `投稿社区公开题库前须移除所有敏感信息（检测到：${findings.map(f => `${f.label} ${f.count} 处`).join('、')}），请先脱敏保存后再预览。`,
      );
    }

    // Ensure the exact version & digest are sealed in Cloud Private Scenarios first
    const { scenario: synced, cloud } = await this.syncPrivate({
      slug: input.slug,
      allowSensitivePrivate: false,
    });

    const categories =
      input.categories && input.categories.length > 0 ? [...new Set(input.categories)] : ['知识沉淀'];
    const license = input.license || 'CC-BY-4.0';

    const manifestDoc = {
      schema_version: '1.0',
      type: 'scenario',
      market_group: 'scenario',
      id: synced.id,
      name: synced.name,
      summary,
      version: synced.version,
      owner_github: owner.githubLogin || 'author',
      owner_github_id: '1',
      license,
      categories,
      tags: synced.focusTags.slice(0, 3),
      entrypoints: {
        scenario: 'scenario.json',
        readme: 'readme.md',
      },
    };

    const reviewFiles = [
      ...this.buildPrivateUploadFiles(synced),
      { name: 'manifest.json', text: JSON.stringify(manifestDoc, null, 2) + '\n' },
      { name: 'readme.md', text: `# ${synced.name}\n\n${summary}\n` },
    ];

    const reply = await this.core<{ status: number; body: unknown }>('platform.account.request', {
      endpoint: 'eval.privateScenarios.contributionPreview',
      pathParams: { scenarioId: cloud.private_scenario_id },
      expectedUserId: owner.accountId,
      body: {
        version: synced.version,
        content_sha256: synced.contentSha256,
        files: reviewFiles,
        license,
      },
    });

    if (reply.status !== 200 && reply.status !== 201) {
      throw error(
        'CLOUD_SCENARIO_REVIEW_FAILED',
        extractIntakeError(reply.status, reply.body, '生成社区公开考题送审预览失败'),
      );
    }

    const parsed = scenarioContributionReviewSchema.safeParse(reply.body);
    if (
      !parsed.success ||
      parsed.data.private_scenario_id !== cloud.private_scenario_id ||
      parsed.data.content_sha256 !== synced.contentSha256
    ) {
      throw error('EVAL_SNAPSHOT_MISMATCH', '服务端返回的公开考题预览记录与封存版本不一致。');
    }

    const updated = await this.store.updateCloudSync(synced.slug, prev =>
      prev
        ? {
            ...prev,
            contribution: {
              draftId: parsed.data.draft_id,
              previewSha256: parsed.data.preview_sha256,
              status: parsed.data.status,
              updatedAt: new Date().toISOString(),
            },
          }
        : prev,
    );

    return {
      scenario: updated,
      review: parsed.data,
    };
  }

  async confirmPublic(
    rawInput: z.input<typeof localScenarioConfirmPublicInput>,
  ): Promise<LocalScenarioContributionResult> {
    const input = localScenarioConfirmPublicInput.parse(rawInput);
    const owner = await this.requireOwner();
    const detail = await this.store.get(input.slug);
    if (!detail) {
      throw error('EVAL_SCENARIO_UNAVAILABLE', `找不到本机考题「${input.slug}」。`);
    }
    const cloudSync = detail.cloudSync;
    if (!cloudSync || cloudSync.origin !== owner.origin || cloudSync.accountId !== owner.accountId) {
      throw error('EVAL_ACCOUNT_CHANGED', '当前登录的市场账号与封存该私题的账号不一致，请先重新同步云端私题。');
    }

    const reply = await this.core<{ status: number; body: unknown }>('platform.account.request', {
      endpoint: 'eval.privateScenarios.contributionConfirm',
      pathParams: { scenarioId: cloudSync.privateScenarioId, draftId: input.draftId },
      expectedUserId: owner.accountId,
      body: {
        confirm: true,
        preview_sha256: input.previewSha256,
      },
    });

    if (reply.status !== 200 && reply.status !== 201) {
      throw error(
        'CLOUD_SCENARIO_CONFIRM_FAILED',
        extractIntakeError(reply.status, reply.body, '确认提交社区公开考题 PR 失败'),
      );
    }

    const parsed = scenarioContributionReviewSchema.safeParse(reply.body);
    if (!parsed.success || parsed.data.draft_id !== input.draftId) {
      throw error('EVAL_SNAPSHOT_MISMATCH', '服务端返回的公开考题送审回执不完整。');
    }

    const updated = await this.store.updateCloudSync(detail.slug, prev =>
      prev
        ? {
            ...prev,
            contribution: {
              draftId: parsed.data.draft_id,
              previewSha256: parsed.data.preview_sha256,
              status: parsed.data.status,
              ...(parsed.data.pr?.number ? { prNumber: parsed.data.pr.number } : {}),
              ...(parsed.data.pr?.url ? { prUrl: parsed.data.pr.url } : {}),
              updatedAt: new Date().toISOString(),
            },
          }
        : prev,
    );

    return {
      scenario: updated,
      review: parsed.data,
    };
  }
}
