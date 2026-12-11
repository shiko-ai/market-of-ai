import { createHash } from 'node:crypto';
import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  failedPrecondition,
  isVortexError,
  type PlatformEndpointId,
  type PluginHostBridge,
} from '@vortex-of-ai/ai-law-contracts';
import { readJsonFile, SerialQueue, writeJsonAtomic, z } from '@vortex-of-ai/ai-tide-core';
import {
  hash,
  intakeResponseError,
  MarketInstallError,
  privateAcceptanceRepository,
  type PublicationAccount,
} from '@shiko-ai/system-shared';
import {
  emptyPublicationDirectory, publicationDownloadTree, stagePublicationDownload, verifyEmptyPublicationDirectory, type PublicationDownloadReceipt,
  type PublicationDownloadRequest,
} from './market-publication-download.js';
import { receivePublicationIntake, type PublicationIntakeFileResponse, type PublicationIntakePreflight } from './market-publication-intake.js';
import { withPublicationDiskOutcome } from './market-publication-worker.js';

export type { PublicationAccount };
export { intakeResponseError };

const receipt = z.discriminatedUnion('status', [
  z.object({ status: z.literal('PR_CREATED'), pr_number: z.number().int().positive(), pr_url: z.string(), branch: z.string().optional() }),
  z.object({ status: z.enum(['PUSHED_TO_FORK_AWAITING_COMPARE_PR', 'PUSHED_TO_OWN_BRANCH_AWAITING_COMPARE_PR']),
    forkRepo: z.string().min(1), branch: z.string().min(1), compareUrl: z.string().min(1),
    pr_number: z.undefined().optional(), pr_url: z.undefined().optional() }),
]);
const publicationKind = z.enum(['submissions', 'contributions']);
const writeAuthorization = z.object({ draft_id: z.uuid(), repository: z.string(), purpose: z.literal('contribution_fork_pr'),
  authorized: z.boolean(), status: z.enum(['required', 'pending', 'ready', 'denied', 'failed', 'expired']),
  expires_at: z.string().nullish() }).refine(grant => grant.authorized === (grant.status === 'ready'));
const problem = z.object({ path: z.string(), message: z.string() });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const fileExcerpt = z.object({ bytes: z.number().int().nonnegative(), text: z.string().optional(), truncated: z.boolean(),
  sha256: sha256.optional(), binary: z.boolean().optional() });
const desktopFileStatus = z.enum(['added', 'modified', 'deleted', 'unchanged']);
type ReviewChange = Exclude<z.infer<typeof desktopFileStatus>, 'deleted'> | 'removed';
const draftResponse = z.object({
  id: z.uuid(), kind: publicationKind, item_id: z.string(), version: z.string(), repository: z.string(), owner_github: z.string(),
  path: z.string().optional(), commit: z.string().regex(/^[a-f0-9]{40}$/).optional(), package_files_hash: sha256.optional(),
  base_item_id: z.string().optional(), base_version: z.string().optional(),
  base_commit: z.string().regex(/^[a-f0-9]{40}$/).optional(), base_content_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  files: z.array(z.object({ path: z.string(), mode: z.string().nullish(), old_mode: z.string().nullish(),
    before_base64: z.string().nullish(), after_base64: z.string().nullish(),
    before: fileExcerpt.nullish(), after: fileExcerpt.nullish(), status: desktopFileStatus.optional() })),
  issues: z.array(problem).nullish(), result: receipt.nullish(), write_authorization: writeAuthorization.nullish(),
});
const taxonomyResponse = z.object({
  officialCategories: z.array(z.string()), allowedLicenses: z.array(z.string()),
  identity_targets: z.array(z.string()).optional(),
});

export type PublicationTaxonomy = z.infer<typeof taxonomyResponse>;
export type PublicationReview = ReturnType<typeof reviewSummary>;
export type PublicationReceipt = z.infer<typeof receipt>;
type PublicationOwner = { origin: string; accountId: string };
export interface PublicationSlot { file: string; owner?: PublicationOwner }
export interface PublicationDraft {
  remote?: PublicationOwner & { review: PublicationReview };
  reviewExpired?: true;
}
type PrivateReviewState = 'needs-review' | 'scope-denied';
export type PublicationDraftView<T extends PublicationDraft> = T & {
  canClaimPreloginDraft?: true;
  privateReview?: PublicationOwner & { draftId: string; state: PrivateReviewState };
};
export const publicationMetadata = {
  slug: z.string(), name: z.string(), summary: z.string(), license: z.string(), categories: z.array(z.string()),
};
export const emptyPublicationMetadata = () => ({ slug: '', name: '', summary: '', license: '', categories: [] as string[] });
export const publicationSlug = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

const invalid = (message: string) => new MarketInstallError('PUBLICATION_DRAFT_INVALID', message);
const loginRequired = () => failedPrecondition('请登录市场账号后继续。', { code: 'MARKET_LOGIN_REQUIRED' });
const accountOwner = ({ origin, user, state }: PublicationAccount): PublicationOwner | undefined =>
  state === 'logged-in' && user ? { origin, accountId: user.id } : undefined;
const sameOwner = (left?: PublicationOwner, right?: PublicationOwner) =>
  left?.origin === right?.origin && left?.accountId === right?.accountId;

function excerpt(encoded: string | null | undefined): z.infer<typeof fileExcerpt> {
  const truncated = !!encoded && encoded.length > 4096;
  const sample = encoded && Buffer.from(encoded.slice(0, 4096), 'base64');
  let text: string | undefined;
  if (sample && !sample.includes(0)) {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: truncated }); }
    catch { /* Binary attachments are represented by path and size. */ }
  }
  return { bytes: encoded ? Buffer.byteLength(encoded, 'base64') : 0, truncated, text,
    ...(encoded != null && { sha256: hash(Buffer.from(encoded, 'base64')) }) };
}

function submissionReceipt(result: PublicationReceipt): Extract<PublicationReceipt, { status: 'PR_CREATED' }> {
  if (result.status !== 'PR_CREATED') throw invalid('服务端尚未返回已创建的 PR。');
  return { status: result.status, pr_number: result.pr_number, pr_url: result.pr_url };
}

function reviewSummary(value: unknown) {
  const { files, base_item_id, base_version, base_commit, base_content_sha256, path, commit, write_authorization, result, ...draft } =
    draftResponse.parse(value);
  const base = (!base_item_id || base_item_id === draft.item_id) && base_version && base_commit && base_content_sha256
    ? { version: base_version, commit: base_commit, content_sha256: base_content_sha256 } : undefined;
  return { ...draft, base, ...(draft.kind === 'contributions' && { path, commit, write_authorization }),
    result: draft.kind === 'submissions' && result ? submissionReceipt(result) : result, files: files.map(file => {
    const { path, mode, old_mode, before_base64, after_base64 } = file;
    const before = file.before ?? (old_mode != null || before_base64 != null ? excerpt(before_base64) : undefined);
    const after = file.after ?? (mode != null || after_base64 != null ? excerpt(after_base64 ?? '') : undefined);
    const sameBytes = before_base64 === after_base64 && (!old_mode || old_mode === mode);
    const change: ReviewChange = (file.status === 'deleted' ? 'removed' : file.status)
      ?? (before ? !after ? 'removed' : sameBytes ? 'unchanged' : 'modified' : 'added');
    return { path, mode: mode ?? undefined, oldMode: old_mode ?? undefined, change: !base && change === 'added' ? undefined : change,
      ...(after ?? excerpt(undefined)), ...(before && { before, unchanged: change === 'unchanged' }) };
  }) };
}

export class MarketPublication<T extends PublicationDraft> {
  private readonly queue = new SerialQueue();
  private readonly legacyFile: string;

  protected readonly route: string;

  constructor(protected readonly home: string, private readonly host: PluginHostBridge,
    private readonly fileName: string, private readonly empty: () => T,
    private readonly kind: z.infer<typeof publicationKind> = 'submissions') {
    this.legacyFile = join(home, 'market', fileName);
    this.route = '/api/market/' + kind;
  }

  protected rpc<R>(method: string, params: Record<string, unknown> = {}) {
    return this.host.callCapability<R>('shiko.core', method, params, { pluginId: 'vortex.core' });
  }

  account() { return this.rpc<PublicationAccount>('platform.account.status'); }
  signIn() { return this.rpc('platform.account.start'); }
  cancelSignIn() { return this.rpc('platform.account.cancel'); }
  signOut() { return this.rpc('platform.account.logout'); }
  protected async intakeData(
    endpoint: PlatformEndpointId,
    options?: { pathParams?: Record<string, string>; query?: Record<string, string>; body?: object },
  ) {
    const owner = accountOwner(await this.account());
    if (!owner) throw loginRequired();
    const result = await this.request(endpoint, owner.accountId, options);
    await this.verifyOwner(this.slot(owner));
    return result;
  }

  async taxonomy(includeIdentityTargets = false) {
    return taxonomyResponse.parse(
      await this.intakeData('market.taxonomy', includeIdentityTargets ? { query: { include: 'identity_targets' } } : undefined),
    );
  }

  private slot(owner?: PublicationOwner): PublicationSlot {
    const root = join(this.home, 'market', 'publication-drafts');
    if (!owner) return { file: join(root, 'prelogin', this.fileName) };
    const id = createHash('sha256').update(JSON.stringify([owner.origin, owner.accountId])).digest('hex');
    return { owner, file: join(root, 'accounts', id, this.fileName) };
  }

  private async readSlot(slot: PublicationSlot) {
    const draft = (await readJsonFile<T>(slot.file)) ?? this.empty();
    if (draft.remote && !sameOwner(slot.owner, draft.remote)) throw invalid('本机草稿与保存的账号不符。');
    return draft;
  }

  private async migrateLegacy() {
    const legacy = await readJsonFile<T>(this.legacyFile);
    if (!legacy) return;
    const target = this.slot(legacy.remote).file;
    // An existing slot takes precedence. Leave any conflicting legacy record available on disk.
    if (await readJsonFile<T>(target)) return;
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await rename(this.legacyFile, target);
  }

  protected async verifyOwner(slot: PublicationSlot) {
    if (!sameOwner(slot.owner, accountOwner(await this.account()))) {
      throw failedPrecondition('市场账号已切换，请重新打开当前账号的草稿。', {
        code: 'MARKET_LOGIN_REQUIRED', reason: 'SESSION_CHANGED',
      });
    }
  }

  protected async change<R>(update: (draft: T, slot: PublicationSlot) => Promise<R>,
    commit?: (slot: PublicationSlot) => Promise<void>) {
    // Bind before waiting on the draft queue, since another operation may span an OAuth switch.
    const slot = this.slot(accountOwner(await this.account()));
    return this.queue.run(async () => {
      await this.migrateLegacy();
      await this.verifyOwner(slot);
      const result = await update(await this.readSlot(slot), slot);
      await this.verifyOwner(slot);
      if (commit) await commit(slot);
      return result;
    });
  }

  protected async save(slot: PublicationSlot, draft: T) {
    await writeJsonAtomic(slot.file, draft);
    return draft;
  }

  private hasContent(draft: T) { return !isDeepStrictEqual(draft, this.empty()); }

  private privateReviewView(draft: T, state: PrivateReviewState): PublicationDraftView<T> | undefined {
    const remote = draft.remote;
    if (this.kind !== 'contributions' || remote?.review.repository.toLowerCase() !== privateAcceptanceRepository.toLowerCase())
      return undefined;
    const { origin, accountId, review } = remote;
    // Keep the original binding on disk for readback, and send only its identity until the server authorizes access.
    return { ...draft, remote: undefined, privateReview: { origin, accountId, draftId: review.id, state } };
  }

  private async draftView(draft: T, slot: PublicationSlot): Promise<PublicationDraftView<T>> {
    if (slot.owner && !this.hasContent(draft) && this.hasContent(await this.readSlot(this.slot()))) {
      return { ...draft, canClaimPreloginDraft: true };
    }
    return this.privateReviewView(draft, 'needs-review') ?? draft;
  }

  view() { return this.change((draft, slot) => this.draftView(draft, slot)); }

  claimPrelogin() {
    return this.change(async (draft, slot) => {
      if (!slot.owner) throw loginRequired();
      const prelogin = this.slot();
      const pending = await this.readSlot(prelogin);
      if (!this.hasContent(pending)) return draft;
      if (this.hasContent(draft)) throw invalid('当前账号已有草稿。请先处理该草稿，再认领登录前草稿。');
      await mkdir(dirname(slot.file), { recursive: true, mode: 0o700 });
      await this.verifyOwner(slot);
      await rename(prelogin.file, slot.file);
      return pending;
    });
  }

  private async request(
    endpoint: PlatformEndpointId,
    expectedUserId: string,
    options: {
      pathParams?: Record<string, string>;
      query?: Record<string, string>;
      body?: unknown;
      responseInFile?: true;
      beforeRequest?: PublicationIntakePreflight;
    } = {},
  ) {
    const params = {
      endpoint,
      expectedUserId,
      ...(options.pathParams ? { pathParams: options.pathParams } : {}),
      ...(options.query ? { query: options.query } : {}),
    };
    const { status, body } = options.responseInFile
      ? await receivePublicationIntake(this.home, options.body, files =>
        this.rpc<PublicationIntakeFileResponse>('platform.account.request', { ...params, ...files }), options.beforeRequest)
      : await this.rpc<{ status: number; body?: unknown }>('platform.account.request',
        { ...params, ...(options.body !== undefined && { body: options.body }) });
    if (status >= 200 && status < 300) return body;
    throw intakeResponseError(status, body);
  }

  private async requestReview(
    endpoint: PlatformEndpointId,
    accountId: string,
    pathParams?: Record<string, string>,
    payload?: object,
  ) {
    const baseOptions = { pathParams, body: payload, responseInFile: true } as const;
    let value: unknown;
    try {
      value = await this.request(endpoint, accountId, { ...baseOptions, query: { view: 'desktop' } });
    } catch (error) {
      if (!isVortexError(error)) throw error;
      const olderHost = error.code === 'INVALID_ARGUMENT' && error.message === 'Unexpected query parameters for market endpoint.';
      const detail = error.details as { status?: number; code?: string } | undefined;
      const olderContributionRoute = this.kind === 'contributions' && detail?.status === 400 && detail.code === 'INVALID_VIEW';
      // These guards reject the view before the preview handler can create a draft.
      if (!olderHost && !olderContributionRoute) throw error;
      value = await this.request(endpoint, accountId, baseOptions);
    }
    const review = reviewSummary(value);
    if (review.kind !== this.kind) throw invalid('服务端返回了不同类型的稿件。');
    const authorization = review.write_authorization;
    if (authorization && (authorization.draft_id !== review.id || authorization.repository !== review.repository))
      throw invalid('服务端返回了不同稿件的写授权。');
    if (this.kind === 'contributions' && review.result && review.result.branch !== `shiko-review/${review.id}`)
      throw invalid('服务端返回了不同稿件的分支。');
    return review;
  }

  protected async previewSubmission(slot: PublicationSlot, draft: T, payload: object, itemId: string,
    check?: (review: PublicationReview) => void) {
    const { owner } = slot;
    if (!owner) throw loginRequired();
    await this.verifyOwner(slot);
    const endpoint = this.kind === 'submissions' ? 'market.submissions.preview' : 'market.contributions.preview';
    const review = await this.requestReview(endpoint, owner.accountId, undefined, payload);
    if (review.item_id !== itemId) throw invalid('服务端返回了不同的市场资源。');
    check?.(review);
    return this.save(slot, { ...draft, reviewExpired: undefined, remote: { ...owner, review } });
  }

  readReview() {
    return this.changeReview(async (draft, slot) => {
      if (!draft.remote) return draft;
      return this.save(slot, await this.refreshReview(draft));
    });
  }

  openSkillReview(draftId: string, expected: PublicationOwner) {
    return this.change(async (_draft, slot) => {
      if (!slot.owner) throw loginRequired();
      if (!sameOwner(slot.owner, expected)) throw invalid('市场来源或账号已变化，请重新打开草稿。');
      const id = draftId.toLowerCase();
      const endpoint = this.kind === 'submissions' ? 'market.submissions.get' : 'market.contributions.get';
      const review = await this.requestReview(endpoint, slot.owner.accountId, { draftId: id });
      if (review.id !== id || !review.item_id.startsWith('skills/') || !publicationSlug.test(review.item_id.slice(7))) {
        throw invalid('服务端返回的稿号或 Skill 类型与输入不符。');
      }
      await this.verifyOwner(slot);
      return this.save(slot, { ...this.empty(), remote: { ...slot.owner, review } });
    });
  }

  protected changeReview(update: (draft: T, slot: PublicationSlot) => Promise<T>) {
    return this.change(async (draft, slot): Promise<PublicationDraftView<T>> => {
      try {
        return await update(draft, slot);
      } catch (error) {
        const details = isVortexError(error) ? error.details as { status?: number; code?: string } | undefined : undefined;
        if (details?.status === 403 && details.code === 'PRIVATE_ACCEPTANCE_SCOPE') {
          const blocked = this.privateReviewView(draft, 'scope-denied');
          if (blocked) return blocked;
        }
        throw error;
      }
    });
  }

  private downloadDraft(draft: T, slot: PublicationSlot, request: PublicationDownloadRequest) {
    if (!slot.owner) throw loginRequired();
    if (slot.owner.origin !== request.origin || slot.owner.accountId !== request.accountId ||
        draft.remote?.review.id !== request.draftId) {
      throw invalid('市场来源、账号或草稿已变化，请重新打开要下载的草稿。');
    }
    return draft.remote;
  }

  async saveFiles(request: PublicationDownloadRequest): Promise<PublicationDownloadReceipt> {
    if (this.kind !== 'submissions') throw invalid('仅本人投稿草稿可下载原件。');
    let target: Awaited<ReturnType<typeof emptyPublicationDirectory>> | undefined;
    let pending: Awaited<ReturnType<typeof stagePublicationDownload>> | undefined;
    try {
      return await this.change(async (draft, slot) => {
        const { review, origin, accountId } = this.downloadDraft(draft, slot, request);
        const { directory: path, dev, ino, parentDev, parentIno } = request;
        const selected = await emptyPublicationDirectory({ path, dev, ino, parentDev, parentIno });
        target = selected;
        const verifyDraft = async () => {
          this.downloadDraft(await this.readSlot(slot), slot, request);
          await this.verifyOwner(slot);
        };
        const response = draftResponse.parse(await this.request('market.submissions.get', accountId, {
          pathParams: { draftId: review.id },
          responseInFile: true,
          beforeRequest: { verifyDraft, verifyDestination: () => verifyEmptyPublicationDirectory(selected) },
        }));
        if (response.kind !== 'submissions' || response.id !== review.id || response.item_id !== review.item_id ||
            response.version !== review.version ||
            (review.package_files_hash && response.package_files_hash !== review.package_files_hash)) {
          throw invalid('服务端返回了不同的稿件，请先读回草稿。');
        }
        const tree = publicationDownloadTree(review, response.files);
        await verifyDraft();
        pending = await stagePublicationDownload(selected, tree);
        return { directory: selected.directory, fileCount: tree.files.length, origin, accountId,
          draftId: review.id, itemId: review.item_id, version: review.version };
      }, async slot => {
        this.downloadDraft(await this.readSlot(slot), slot, request);
        await this.verifyOwner(slot);
        await pending!.commit();
      });
    } catch (error) {
      const rollback = await pending?.rollback();
      throw rollback ? withPublicationDiskOutcome(error, 'rollback', rollback) : error;
    } finally {
      await target?.handle.close();
    }
  }

  private async getReview(remote: NonNullable<PublicationDraft['remote']>) {
    const endpoint = this.kind === 'submissions' ? 'market.submissions.get' : 'market.contributions.get';
    const review = await this.requestReview(endpoint, remote.accountId, { draftId: remote.review.id });
    const previous = remote.review;
    if (review.id !== previous.id || review.item_id !== previous.item_id || (this.kind === 'contributions' &&
        (review.version !== previous.version || review.repository !== previous.repository || review.path !== previous.path ||
          review.commit !== previous.commit || !isDeepStrictEqual(review.base, previous.base))))
      throw invalid('服务端返回了不同的稿件。');
    return review;
  }

  private async cancelPendingAuthorization(review: PublicationReview) {
    if (this.kind === 'contributions' && review.write_authorization?.status === 'pending')
      await this.rpc('platform.contribution.cancel', { draftId: review.id });
  }

  protected async refreshReview(draft: T): Promise<T> {
    if (!draft.remote) return draft;
    try {
      const review = await this.getReview(draft.remote);
      return { ...draft, remote: { ...draft.remote, review } };
    } catch (error) {
      if (this.kind !== 'contributions' || draft.remote.review.result || !isVortexError(error) ||
          (error.details as { code?: string } | undefined)?.code !== 'DRAFT_NOT_FOUND') throw error;
      await this.cancelPendingAuthorization(draft.remote.review);
      return { ...draft, remote: undefined, reviewExpired: true };
    }
  }

  confirm(changeNote?: string) {
    return this.changeReview(async (draft, slot) => {
      if (!draft.remote) throw invalid('请先生成送审预览。');
      const current = await this.refreshReview(draft);
      const remote = current.remote;
      if (!remote || remote.review.result?.status === 'PR_CREATED' || (remote.review.result && !draft.remote.review.result))
        return this.save(slot, current);
      const review = remote.review;
      if (review.issues?.length) throw invalid('请解决预览中的问题后再确认。');
      const grant = review.write_authorization;
      if (this.kind === 'contributions' && (!grant?.authorized || grant.status !== 'ready')) {
        throw failedPrecondition('请先为原草稿完成 GitHub 仓库写授权。', { code: 'WRITE_AUTH_REQUIRED' });
      }
      const note = typeof changeNote === 'string' ? changeNote.trim().slice(0, 400) : '';
      const confirmEndpoint = this.kind === 'submissions' ? 'market.submissions.confirm' : 'market.contributions.confirm';
      const confirmed = receipt.parse(await this.request(confirmEndpoint,
        remote.accountId, { pathParams: { draftId: review.id }, body: note ? { change_note: note } : {} }));
      if (this.kind === 'contributions' && confirmed.branch !== `shiko-review/${review.id}`)
        throw invalid('服务端返回了不同稿件的分支。');
      const result = this.kind === 'submissions' ? submissionReceipt(confirmed) : confirmed;
      return this.save(slot, { ...current, remote: { ...remote, review: { ...review, result, write_authorization: undefined } } });
    });
  }

  editAgain() {
    return this.change(async (draft, slot) => {
      if (draft.remote?.review.result) throw invalid('当前稿件已送审，请新建投稿。');
      if (!draft.remote) return draft;
      await this.cancelPendingAuthorization(draft.remote.review);
      return this.save(slot, { ...draft, remote: undefined });
    });
  }

  protected async afterReset(_previous: T) {}

  startNew() {
    return this.change(async (draft, slot) => {
      if (!draft.remote?.review.result) throw invalid('请先完成当前投稿。');
      await this.cancelPendingAuthorization(draft.remote.review);
      const next = await this.save(slot, this.empty());
      await this.afterReset(draft);
      return this.draftView(next, slot);
    });
  }
}
