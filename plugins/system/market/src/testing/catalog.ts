import { strict as assert } from 'node:assert';
import { manifestSchema, packageDigest, type VerifiedMarketPackage } from '@shiko-ai/system-shared';
import type { MarketPin } from '@shiko-ai/system-shared';

export const pin = ({ id, version, commit_sha }: VerifiedMarketPackage): MarketPin => ({ id, version, commit: commit_sha });

export function fixtureRelease(commit_sha: string, fields: Record<string, unknown>, payload: Record<string, string> = {}): VerifiedMarketPackage {
  const manifest = manifestSchema.parse({ version: '1.0.0', owner_github: 'official', summary: '', ...fields });
  const { id, version } = manifest;
  const files = Object.entries({ 'manifest.json': JSON.stringify(manifest), ...payload })
    .map(([path, text]) => ({ path, mode: '100644', bytes: Buffer.from(text) }));
  return { id, version, path: id, commit_sha, source: 'official', manifest, files, dependency_lock: [], content_sha256: packageDigest(files, []) };
}

export function fixtureCatalog(catalog_revision: number, ...releases: VerifiedMarketPackage[][]) {
  return { list: async () => assert.fail('Unexpected catalog listing'), approvedBase: async (target: MarketPin & { content_sha256: string }) => {
    const row = releases.flat().find(row => row.id === target.id && row.version === target.version && row.commit_sha === target.commit);
    assert.ok(row);
    assert.equal(row.content_sha256, target.content_sha256);
    return row;
  }, resolve: async (target: MarketPin) => {
    const packages = releases.find(rows => rows.some(row => row.id === target.id && row.version === target.version && row.commit_sha === target.commit));
    assert.ok(packages, 'Unexpected release pin');
    return { catalog_revision, packages };
  } };
}
