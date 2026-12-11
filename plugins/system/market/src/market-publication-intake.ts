import { constants, fstatSync, lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { mkdir, open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { hash } from '@shiko-ai/system-shared';
import { MarketInstallError } from '@shiko-ai/system-shared';
import { publicationIntakeWorker } from './market-publication-intake-worker.js';
import { publicationWorkerOutcome, startPublicationWorker, withPublicationDiskOutcome,
  type PublicationDiskOutcome, type PublicationRetainedEntry } from './market-publication-worker.js';

export interface PublicationIntakeFileResponse {
  status: number;
  responseFile?: string;
  responseBytes?: number;
  responseDev?: string;
  responseIno?: string;
  responseSha256?: string;
}

export interface PublicationIntakePreflight {
  verifyDraft: () => Promise<void>;
  verifyDestination: () => void;
}

type Identity = { dev: bigint; ino: bigint };
const same = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino;
const invalid = () => new MarketInstallError('PUBLICATION_DRAFT_INVALID', '无法核验市场草稿缓存目录或响应文件，操作已停止。');
const maxResponseBytes = 160 * 1024 * 1024; // Host file response limit.
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function readResponse(responseFile: string, result: PublicationIntakeFileResponse) {
  const { responseBytes: size, responseDev: dev, responseIno: ino, responseSha256: digest } = result;
  if (result.responseFile !== responseFile || size === undefined || !Number.isSafeInteger(size) ||
      size < 0 || size > maxResponseBytes || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw invalid();
  const handle = await open(responseFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw invalid(); });
  try {
    const matches = (stat: BigIntStats) =>
      stat.isFile() && stat.nlink === 1n && stat.dev.toString() === dev &&
      stat.ino.toString() === ino && stat.size === BigInt(size);
    const first = await handle.stat({ bigint: true });
    if (!matches(first)) throw invalid();
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (!matches(after) || hash(bytes) !== digest) throw invalid();
    return { bytes, handle, identity: { dev: first.dev, ino: first.ino, size: first.size } };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function receivePublicationIntake(home: string, payload: unknown,
  request: (files: { bodyFile?: string; responseFile: string }) => Promise<PublicationIntakeFileResponse>,
  beforeRequest?: PublicationIntakePreflight) {
  if (!constants.O_DIRECTORY || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw invalid();
  await mkdir(home, { recursive: true, mode: 0o700 });
  let intake = await realpath(home);
  for (const segment of ['cache', 'market', 'intake']) {
    intake = join(intake, segment);
    await mkdir(intake, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (await realpath(intake) !== intake) throw invalid();
  }
  const parentHandle = await open(intake, directoryFlags);
  try {
    const parent = await parentHandle.stat({ bigint: true });
    const worker = await startPublicationWorker(intake, publicationIntakeWorker);
    let handle: FileHandle | undefined;
    let response: Awaited<ReturnType<typeof readResponse>> | undefined;
    let directory: string | undefined;
    let requested = false;
    let cache: PublicationDiskOutcome | undefined;
    const retained = (): PublicationRetainedEntry[] => [
      { path: directory ? '.' : 'publication-*', kind: 'directory', state: 'unconfirmed' },
      ...(payload === undefined ? [] : [{ path: 'request.json', kind: 'file', state: 'unconfirmed', verifiedZero: false } as const]),
      ...(requested ? [{ path: 'response.json', kind: 'file', state: 'unconfirmed', verifiedZero: false } as const] : []),
    ];
    try {
      const { temp } = await worker.command({ type: 'prepare', root: { intake, parent: { dev: parent.dev, ino: parent.ino } },
        payload: payload === undefined ? undefined : Buffer.from(JSON.stringify(payload)) }, 'prepared');
      if (!temp || !/^publication-[0-9A-Za-z]+$/.test(temp.name)) throw invalid();
      const { dev, ino, name } = temp;
      const tempPath = join(intake, name);
      directory = tempPath;
      const pinned = await open(tempPath, directoryFlags);
      handle = pinned;
      function verifyDirectory() {
        try {
          const held = fstatSync(pinned.fd, { bigint: true });
          const current = lstatSync(tempPath, { bigint: true });
          const currentParent = lstatSync(intake, { bigint: true });
          if (!held.isDirectory() || !current.isDirectory() || !currentParent.isDirectory() ||
              !same(held, { dev, ino }) || !same(current, held) || !same(currentParent, parent) ||
              (current.mode & 0o7777n) !== 0o700n ||
              realpathSync(tempPath) !== tempPath) throw invalid();
        } catch {
          throw invalid();
        }
      }

      await beforeRequest?.verifyDraft();
      verifyDirectory();
      beforeRequest?.verifyDestination();
      const responseFile = join(tempPath, 'response.json');
      const bodyFile = payload === undefined ? undefined : join(tempPath, 'request.json');
      requested = true;
      const result = await request({ responseFile, ...(bodyFile && { bodyFile }) });
      verifyDirectory();
      response = await readResponse(responseFile, result);
      verifyDirectory();
      const { bytes } = response;
      const body: unknown = bytes.length ? JSON.parse(bytes.toString('utf8')) : undefined;

      // A2 applies only after parsing bytes from the verified response handle.
      try {
        const reply = await worker.command({ type: 'clean', response: response.identity }, 'cleaned');
        cache = publicationWorkerOutcome(tempPath, reply.outcome, retained(), true);
        if (!cache.cleaned) throw invalid();
        await worker.waitForExit();
      } catch (error) {
        cache ??= publicationWorkerOutcome(tempPath, error, retained(), true);
        throw error;
      }
      return { status: result.status, body, cache };
    } catch (error) {
      throw withPublicationDiskOutcome(error, 'cache', cache ?? {
        directory: directory ?? intake, truncated: false, verifiedZero: false, cleaned: false, retained: retained(),
        reason: requested ? '响应核验尚未完成，本次缓存保留，数据状态未确认。' : '取件前已停止，本次临时目录保留。',
        ...(directory === undefined && { receiptMissing: true }),
      });
    } finally {
      try {
        await worker.stop();
      } finally {
        await Promise.all([handle?.close(), response?.handle.close()]);
      }
    }
  } finally {
    await parentHandle.close();
  }
}
