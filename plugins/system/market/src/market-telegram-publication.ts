import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { forbidden, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import { hash } from '@shiko-ai/system-shared';
import { MarketInstallError } from '@shiko-ai/system-shared';
import { MarketPublication, type PublicationDraft, type PublicationReview, type PublicationSlot } from './market-publication.js';

const itemId = 'channels/telegram';
const type = 'channel_plugin';
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const releaseProof = z.object({
  pluginId: z.literal('shiko.channel-telegram'), version: z.string().min(1),
  target: z.string().min(1), sha256: digest, signature: z.string().min(1),
});
const invalid = (message: string) => new MarketInstallError('PUBLICATION_CHANNEL_INVALID', message);
const privateOnly = () => forbidden('此试签包仅供私有试用。', { code: 'TRIAL_PRIVATE_ONLY' });
const notAllowed = () => forbidden('当前账号未获 Telegram 试用授权。', { code: 'CHANNEL_TRIAL_NOT_ALLOWED' });

interface SelectedTelegramRelease {
  path: string;
  version: string;
  target: string;
  files: { path: string; bytes: number; sha256: string }[];
}
export interface TelegramPublicationDraft extends PublicationDraft {
  selected?: SelectedTelegramRelease;
}

async function readReleaseFile(path: string, limit: number): Promise<Buffer> {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw invalid('当前宿主无法安全核验所选文件。');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw invalid('无法读取归档或同目录的签名文件。请核对文件并重新选择。'); });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw invalid('归档或签名文件的类型或大小无效。');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw invalid('所选文件已变化，请重新选择。');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw invalid('所选文件已变化，请重新选择。');
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

async function readTelegramRelease(path: string) {
  if (!isAbsolute(path) || path.includes('\0') || !path.endsWith('.tar.gz')) {
    throw invalid('请选择 Telegram 的 .tar.gz 试签归档。');
  }
  const signaturePath = basename(path) === 'plugin.tar.gz' ? join(dirname(path), 'release.signature.json') : path + '.signature.json';
  const [archive, signature] = await Promise.all([
    readReleaseFile(path, 100 * 1024 * 1024), readReleaseFile(signaturePath, 64 * 1024),
  ]);
  const files = [
    { path: itemId + '/plugin.tar.gz', bytes: archive.length, sha256: hash(archive) },
    { path: itemId + '/release.signature.json', bytes: signature.length, sha256: hash(signature) },
  ];
  let raw: unknown;
  try { raw = JSON.parse(signature.toString('utf8')); } catch { throw invalid('试签文件格式无效。'); }
  const signed = releaseProof.safeParse(raw);
  if (!signed.success || signed.data.sha256 !== files[0].sha256) {
    throw invalid('Telegram 归档的 SHA-256 与签名文件不符。');
  }
  // The server verifies Ed25519 and the official author against its scoped test configuration.
  const { version, target } = signed.data;
  return { selected: { path, version, target, files }, archive, signature };
}

function checkReview(review: PublicationReview, selected: SelectedTelegramRelease) {
  if (review.item_id !== itemId || review.version !== selected.version || review.result ||
      !review.package_files_hash || review.files.length !== selected.files.length ||
      selected.files.some(file => !review.files.some(actual =>
        actual.path === file.path && actual.mode === '100644' && actual.bytes === file.bytes && actual.sha256 === file.sha256))) {
    throw invalid('私稿的版本、归档或签名摘要与所选文件不一致。');
  }
}

export class MarketTelegramPublication extends MarketPublication<TelegramPublicationDraft> {
  constructor(home: string, host: PluginHostBridge) {
    super(home, host, 'publication-telegram.json', () => ({}));
  }

  async access() {
    const response = await this.intakeData('market.submissions.inspect', { body: { type } });
    return z.object({ can_submit: z.boolean() }).parse(response);
  }

  private async requireAccess(slot: PublicationSlot) {
    if (!slot.owner || !(await this.access()).can_submit) throw notAllowed();
    await this.verifyOwner(slot);
  }

  select({ path, origin, accountId }: { path: string; origin: string; accountId: string }) {
    return this.change(async (draft, slot) => {
      if (slot.owner?.origin !== origin || slot.owner.accountId !== accountId) throw notAllowed();
      await this.requireAccess(slot);
      if (draft.remote) throw invalid('当前 Telegram 私稿已封存。');
      const { selected } = await readTelegramRelease(path);
      await this.verifyOwner(slot);
      return this.save(slot, { selected });
    });
  }

  preview() {
    return this.change(async (draft, slot) => {
      await this.requireAccess(slot);
      if (draft.remote || !draft.selected) throw invalid('请先选择 Telegram 试签归档。');
      const original = draft.selected;
      const { selected, archive, signature } = await readTelegramRelease(original.path);
      if (original.files.length !== selected.files.length ||
          original.files.some((file, index) => selected.files[index].sha256 !== file.sha256)) {
        throw invalid('归档或签名已变化，请重新选择。');
      }
      return this.previewSubmission(slot, draft, { type, channel_archive: {
        archive_base64: archive.toString('base64'), signature_base64: signature.toString('base64'),
      } }, itemId, review => checkReview(review, original));
    });
  }

  protected override async refreshReview(draft: TelegramPublicationDraft) {
    const next = await super.refreshReview(draft);
    if (next.remote) {
      if (!next.selected) throw invalid('私稿缺少原归档和签名摘要。');
      checkReview(next.remote.review, next.selected);
    }
    return next;
  }

  override async confirm(): Promise<TelegramPublicationDraft> {
    throw privateOnly();
  }
}
