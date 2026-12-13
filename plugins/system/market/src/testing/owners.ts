import * as assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fingerprint, jsonFile, readSnapshot, type MarketInstallOptions } from '@shiko-ai/system-shared';
import { assertIdentityIdAvailable, type Document } from '@vortex-of-ai/ai-scroll-spec';

const owners: Record<string, [string, string[]]> = {
  identities: ['identities', ['harness', 'gateway', 'accountId', 'permissionMode', 'login']],
  templates: ['templates/groups', ['members[].harness']],
  secretaries: ['secretaries', ['memory', 'harness', 'approvalMode', 'permissions']],
  skills: ['skills', []],
};

export async function ownerRpc(home: string, method: string, params: unknown) {
  const [, noun, verb] = method.split('.');
  if (!owners[noun] || (verb !== 'export' && verb !== 'apply')) return {};
  const input = params as { id: string; document: Document; expectedRevision: string | null; initialBindings?: Document; initialLocalOptions?: Document };
  const [dir, excludedFields] = owners[noun], skill = noun === 'skills';
  const path = join(home, dir, input.id + (skill ? '' : '.json'));
  const stored = await readSnapshot(path);
  const current: Document | null = stored?.kind === 'file' ? JSON.parse(stored.bytes.toString()) : stored?.kind === 'directory'
    ? { files: Object.fromEntries(stored.files.map(file => [file.path, { contentBase64: file.bytes.toString('base64'), mode: '100644' }])) } : null;
  const revision = current && fingerprint(current);
  if (verb === 'export') return { exists: Boolean(current), document: current, revision, excludedFields, localBindings: current };
  if (noun === 'identities' && input.expectedRevision === null) await assertIdentityIdAvailable(home, input.id);
  assert.equal(input.expectedRevision, revision);
  const retained = current && Object.fromEntries(excludedFields.filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]));
  const document = { ...input.document, ...input.initialBindings, ...input.initialLocalOptions, ...retained };
  if (skill) {
    for (const [name, file] of Object.entries(document.files as Record<string, { contentBase64: string }>)) {
      await mkdir(dirname(join(path, name)), { recursive: true });
      await writeFile(join(path, name), Buffer.from(file.contentBase64, 'base64'));
    }
  } else {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, jsonFile(document).bytes);
  }
  return { revision: fingerprint(document) };
}

export function identityOptions(id: string, harness = 'codex-cli'): MarketInstallOptions {
  return { harnesses: { ['identity:' + id + ':harness']: harness },
    identities: { [id]: { supply: { mode: 'native' }, modelChoice: { mode: 'engine-default' } } } };
}
