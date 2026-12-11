import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

export class MarketInstallError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function fingerprint(value: unknown): string {
  const json = JSON.stringify(value ?? null, (_, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1));
  });
  return createHash('sha256').update(json).digest('hex');
}

const infoAt = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
});

export interface InstallFile { path: string; bytes: Buffer; mode: number; link?: boolean }
export type FileSnapshot = { kind: 'file'; bytes: Buffer; mode: number }
  | { kind: 'directory'; files: InstallFile[]; directories: string[] };

export function jsonFile(document: unknown): Extract<FileSnapshot, { kind: 'file' }> {
  return { kind: 'file', bytes: Buffer.from(JSON.stringify(document, null, 2) + '\n'), mode: 0o600 };
}

export function fileFingerprint(snapshot: FileSnapshot | undefined): string {
  const file = ({ bytes, mode, link }: Omit<InstallFile, 'path'>) => [link ? 'link' : mode, createHash('sha256').update(bytes).digest('hex')];
  if (!snapshot) return fingerprint(null);
  if (snapshot.kind === 'file') return fingerprint(file(snapshot));
  return fingerprint({ directories: [...snapshot.directories].sort(), files: [...snapshot.files].sort((a, b) => a.path < b.path ? -1 : 1)
    .map(entry => [entry.path, ...file(entry)]) });
}

const unsupported = () => new MarketInstallError('LOCAL_RESOURCE_UNSAFE', '本机目标含有链接或特殊文件，请选择另一个本机 ID。');

export async function readSnapshot(path: string, allowLinks = false, options?: {
  skip?: (relative: string) => boolean;
  limitBytes: number;
}): Promise<FileSnapshot | undefined> {
  const info = await infoAt(path);
  if (!info) return undefined;
  if (info.isFile()) {
    try {
      return { kind: 'file', bytes: await readFile(path), mode: info.mode & 0o777 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  if (!info.isDirectory()) throw unsupported();
  const files: InstallFile[] = [], directories: string[] = [];
  let totalBytes = 0;
  function checkSize(bytes: number) {
    if (options && totalBytes + bytes > options.limitBytes)
      throw new MarketInstallError('PACKAGE_TOO_LARGE', `选取的文件总量超过 ${options.limitBytes / 1024 ** 2} MiB。`);
  }
  async function walk(prefix: string) {
    for (const name of (await readdir(join(path, prefix))).sort()) {
      const local = prefix ? `${prefix}/${name}` : name, entry = join(path, local);
      if (options?.skip?.(local)) continue;
      const member = await lstat(entry);
      if (member.isDirectory()) { directories.push(local); await walk(local); }
      else {
        let file: InstallFile;
        if (member.isFile()) {
          checkSize(member.size);
          file = { path: local, bytes: await readFile(entry), mode: member.mode & 0o777 };
        } else if (allowLinks && member.isSymbolicLink()) {
          file = { path: local, bytes: await readlink(entry, { encoding: 'buffer' }), mode: 0, link: true };
        } else throw unsupported();
        checkSize(file.bytes.length);
        totalBytes += file.bytes.length;
        files.push(file);
      }
    }
  }
  await walk('');
  return { kind: 'directory', files, directories };
}

async function resourceParentsExist(home: string, path: string) {
  let parent = home;
  for (const part of relative(home, dirname(path)).split(sep).filter(Boolean)) {
    parent = join(parent, part);
    const info = await infoAt(parent);
    if (!info) return false;
    if (!info.isDirectory()) throw unsupported();
  }
  return true;
}

export async function resourceSnapshot(home: string, path: string, allowLinks = false) {
  if (await resourceParentsExist(home, path)) return readSnapshot(path, allowLinks);
}

export async function isLocalResourceFile(home: string, path: string) {
  return await resourceParentsExist(home, path) && (await infoAt(path))?.isFile() === true;
}

export async function writeDirectory(path: string, tree: Extract<FileSnapshot, { kind: 'directory' }>) {
  for (const dir of tree.directories) await mkdir(join(path, dir), { mode: 0o700 });
  for (const entry of tree.files) {
    const destination = join(path, entry.path);
    if (entry.link) await symlink(entry.bytes.toString('utf8'), destination);
    else await writeFile(destination, entry.bytes, { flag: 'wx', mode: entry.mode });
  }
}

const changed = () => new MarketInstallError('LOCAL_RESOURCE_CHANGED', '本机资源在预览后发生了变化，请重新预览。');

/** Roll back owned writes in reverse order. Replaced originals keep their exact bytes and modes. */
export class MarketInstallTransaction {
  private readonly undos: Array<() => Promise<unknown>> = [];
  private readonly backups: string[] = [];
  private readonly createdDirs: string[] = [];

  constructor(private readonly home: string) {}

  defer(undo: () => Promise<unknown>) { this.undos.push(undo); }

  private async ensureParents(path: string) {
    let parent = this.home;
    for (const part of relative(this.home, dirname(path)).split(sep).filter(Boolean)) {
      parent = join(parent, part);
      const info = await infoAt(parent);
      if (info?.isDirectory()) continue;
      if (info) throw unsupported();
      await mkdir(parent, { mode: 0o700 });
      this.createdDirs.push(parent);
    }
  }

  async write(path: string, previous: FileSnapshot | undefined, next: FileSnapshot) {
    const expected = fileFingerprint(previous);
    const links = next.kind === 'directory';
    if (fileFingerprint(await resourceSnapshot(this.home, path, links)) !== expected) throw changed();
    await this.ensureParents(path);
    const staging = await mkdtemp(join(dirname(path), '.shiko-stage-'));
    this.backups.push(staging);
    const backup = join(staging, 'original');
    let backedUp = false, written = false;
    this.defer(async () => {
      if (written) {
        if (fileFingerprint(await readSnapshot(path, links)) !== fileFingerprint(next)) throw changed();
        await rm(path, { recursive: next.kind === 'directory' });
      }
      if (backedUp) {
        if (await infoAt(path)) throw changed();
        await rename(backup, path);
      }
    });
    if (previous) {
      await rename(path, backup);
      backedUp = true;
      if (fileFingerprint(await readSnapshot(backup, links)) !== expected) throw changed();
    }
    if (next.kind === 'file') {
      const staged = join(staging, 'file');
      await writeFile(staged, next.bytes, { flag: 'wx', mode: next.mode });
      await link(staged, path);
    } else {
      await mkdir(path, { mode: 0o700 });
      try {
        await writeDirectory(path, next);
      } catch (error) {
        await rm(path, { recursive: true });
        throw error;
      }
    }
    written = true;
  }

  async rollback() {
    const failures = [];
    for (const undo of this.undos.reverse()) {
      try { await undo(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, '市场安装回滚未完成，已保留原文件备份。');
    await this.cleanup();
    for (const directory of this.createdDirs.reverse()) {
      await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
      });
    }
  }

  async cleanup() {
    await Promise.allSettled(this.backups.map(path => rm(path, { recursive: true, force: true })));
  }
}
