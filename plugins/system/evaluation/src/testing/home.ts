import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export async function temporaryHome(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'market-test-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
