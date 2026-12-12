import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { validPublicAvatarDataURI, validPublicAvatarUrl } from '@shiko-ai/system-shared';

const MAX_AVATAR_BYTES = 512 * 1024;
const SAFE_AVATAR_FILE = /^[a-zA-Z0-9._-]+$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function detectAvatarMime(data: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (data.length >= 3 && data.subarray(0, 3).equals(JPEG_MAGIC)) return 'image/jpeg';
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function readLocalAvatarDataUri(home: string, raw: string): Promise<string | undefined> {
  if (validPublicAvatarDataURI(raw)) return raw;
  if (!raw.startsWith('avatar://')) return undefined;
  const name = raw.slice('avatar://'.length);
  if (!SAFE_AVATAR_FILE.test(name) || name === '.' || name === '..' || name.includes('..')) return undefined;
  let handle;
  try {
    handle = await open(join(home, 'avatars', name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_AVATAR_BYTES) return undefined;
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const slice = data.subarray(0, offset);
    const mime = detectAvatarMime(slice);
    if (!mime) return undefined;
    return `data:${mime};base64,${slice.toString('base64')}`;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Validates a local or already-hosted avatar reference for draft form preview without
 * bloating the draft JSON with inline base64 bytes.
 */
export async function resolvePublishableAvatar(home: string, raw: unknown): Promise<string | undefined> {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (validPublicAvatarUrl(trimmed)) return trimmed;
  if (trimmed.startsWith('avatar://')) {
    const validBytes = await readLocalAvatarDataUri(home, trimmed);
    return validBytes ? trimmed : undefined;
  }
  if (validPublicAvatarDataURI(trimmed)) return trimmed;
  return undefined;
}

/**
 * Resolves a publishable avatar reference to a canonical platform-hosted immutable URL,
 * uploading local `avatar://` files via `market.avatars.upload` when needed.
 */
export async function resolveOrUploadPublicAvatar(
  home: string,
  upload: (dataUri: string) => Promise<unknown>,
  raw: unknown,
): Promise<string | undefined> {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (validPublicAvatarUrl(trimmed)) return trimmed;
  const dataUri = await readLocalAvatarDataUri(home, trimmed);
  if (!dataUri) return undefined;
  const result = await upload(dataUri) as { url?: unknown; message?: unknown } | undefined;
  const url = typeof result?.url === 'string' ? result.url.trim() : '';
  if (!validPublicAvatarUrl(url)) {
    throw new Error(typeof result?.message === 'string' && result.message ? result.message : '上传公开头像至平台失败，请确认已登录并重试。');
  }
  return url;
}
