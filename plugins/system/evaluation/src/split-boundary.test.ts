import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import {
  encodeResolvedPackages,
  encodeVerifiedPackage,
  manifestSchema,
  packageDigest,
  type VerifiedMarketPackage,
} from '@shiko-ai/system-shared';
import { migrateLegacyEvaluationState } from './legacy-migration.js';
import { createMarketPackageClient } from './market-package-client.js';
import { temporaryHome } from './testing/home.js';

function makePkg(id: string, text: string): VerifiedMarketPackage {
  const files = [{ path: 'identity.json', mode: '100644', bytes: Buffer.from(text, 'utf8') }];
  return {
    id,
    version: '1.0.0',
    commit_sha: 'a'.repeat(40),
    content_sha256: packageDigest(files, []),
    path: id,
    dependency_lock: [],
    source: 'official',
    manifest: manifestSchema.parse({
      id,
      version: '1.0.0',
      type: 'identity_template',
      market_group: 'people',
      name: id,
      summary: 'fixture',
      owner_github: 'official',
      entrypoints: { identity: 'identity.json' },
      compat: { target_id: 'codex-cli' },
    }),
    files,
  };
}

test('createMarketPackageClient resolves via market capability and verifies content_sha256', async () => {
  const pkg = makePkg('identity-templates/demo', '{"name":"demo"}');
  const calls: Array<[string, string]> = [];
  let tamper = false;
  const host = {
    async callCapability(capability: string, method: string) {
      calls.push([capability, method]);
      if (method === 'market.package.resolve') {
        const wire = encodeResolvedPackages({ catalog_revision: 7, packages: [pkg] });
        if (tamper) wire.packages[0].files[0].bytesBase64 = Buffer.from('{"name":"evil"}').toString('base64');
        return wire;
      }
      if (method === 'market.package.approvedBase') {
        return encodeVerifiedPackage(pkg);
      }
      throw new Error('unexpected method ' + method);
    },
  } as unknown as PluginHostBridge;

  const client = createMarketPackageClient(host);
  const resolved = await client.resolve({ id: pkg.id, version: pkg.version, commit: pkg.commit_sha });
  assert.equal(resolved.catalog_revision, 7);
  assert.equal(resolved.packages[0].files[0].bytes.toString('utf8'), '{"name":"demo"}');
  const base = await client.identityBase({
    id: pkg.id,
    version: pkg.version,
    commit: pkg.commit_sha,
    content_sha256: pkg.content_sha256,
  });
  assert.equal(base.id, pkg.id);
  assert.deepEqual(calls, [
    ['market', 'market.package.resolve'],
    ['market', 'market.package.approvedBase'],
  ]);

  tamper = true;
  await assert.rejects(client.resolve({ id: pkg.id, version: pkg.version, commit: pkg.commit_sha }), /摘要校验失败/);
});

test('migrateLegacyEvaluationState moves legacy ~/.shiko/market evaluation dirs to ~/.shiko/evaluation idempotently', async t => {
  const home = await temporaryHome(t);
  await mkdir(join(home, 'market', 'local-evaluation-runs', 'run-1'), { recursive: true });
  await mkdir(join(home, 'market', 'local-scenarios', 'demo'), { recursive: true });
  await writeFile(join(home, 'market', 'local-evaluation-runs', 'run-1', 'run.json'), '{"ok":true}');
  await writeFile(join(home, 'market', 'local-scenarios', 'demo', 'scenario.json'), '{"slug":"demo"}');

  await migrateLegacyEvaluationState(home);
  assert.equal(await readFile(join(home, 'evaluation', 'runs', 'run-1', 'run.json'), 'utf8'), '{"ok":true}');
  assert.equal(await readFile(join(home, 'evaluation', 'local-scenarios', 'demo', 'scenario.json'), 'utf8'), '{"slug":"demo"}');

  // Second run is a safe no-op.
  await migrateLegacyEvaluationState(home);
  assert.equal(await readFile(join(home, 'evaluation', 'runs', 'run-1', 'run.json'), 'utf8'), '{"ok":true}');
});
