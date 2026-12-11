import { lstat, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import { hash } from '@shiko-ai/system-shared';

export async function writeIntakeResponseFixture(responseFile: string, status: number, response: unknown) {
  const bytes = Buffer.from(JSON.stringify(response));
  await writeFile(responseFile, bytes, { flag: 'wx', mode: 0o600 });
  const { dev, ino } = await lstat(responseFile, { bigint: true });
  return { status, responseFile, responseBytes: bytes.length, responseDev: dev.toString(), responseIno: ino.toString(),
    responseSha256: hash(bytes) };
}

export function instrumentPublicationWorker(t: TestContext, program: string, prelude: string) {
  const childProcess = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
  const spawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, 'spawn', (...args: unknown[]) => {
    const launch = args[1];
    if (Array.isArray(launch) && launch[2] === program) args[1] = [launch[0], launch[1], prelude + program];
    return Reflect.apply(spawn, childProcess, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}
