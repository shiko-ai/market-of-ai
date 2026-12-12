import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { writeJsonAtomic } from '@vortex-of-ai/ai-tide-core';
import { temporaryHome } from './testing/home.js';
import { join } from 'node:path';
import { test } from 'node:test';
import { MarketCatalog } from './market-catalog.js';
import { hash, lockedPin, packageDigest } from '@shiko-ai/system-shared';

function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Market test', '-c', 'user.email=market@invalid.test',
    '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function commit(dir: string, message: string) {
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}
type TestPin = { id: string; version: string; commit_sha: string; content_sha256: string };

test('cards use their sealed payload and a secretary keeps the identity name at its locked version', async t => {
  const dir = await temporaryHome(t), repo = join(dir, 'repo');
  git(dir, 'init', '-q', repo);
  const jsonFile = (name: string, data: unknown) => writeJsonAtomic(join(repo, name), data);
  const taxonomy = { version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'] };
  await jsonFile('taxonomy.json', taxonomy);
  const identityId = 'identity-templates/fixture-editor', secretaryId = 'secretary-templates/fixture-coordinator';
  const root = { name: 'Fixture', summary: '把变更交给它安排复验。', market_group: 'people', owner_github: 'official', source: 'official' };
  const identity = { ...root, id: identityId, version: '1.0.0', type: 'identity_template', dependencies: {},
    entrypoints: { identity: 'identity.json' }, compat: { target_id: 'codex-cli' } };
  const secretary = { ...root, id: secretaryId, version: '1.0.0', type: 'secretary_template',
    dependencies: { identity_templates: [identityId] }, entrypoints: { secretary: 'secretary.json' } };
  await jsonFile(identityId + '/manifest.json', identity);
  await jsonFile(identityId + '/identity.json', { name: '旧版审校员', harness: 'codex-cli', model: 'sealed-model',
    reasoningEffort: 'high', systemPrompt: 'Review changes' });
  await jsonFile(secretaryId + '/manifest.json', secretary);
  await jsonFile(secretaryId + '/secretary.json', { name: '事务总管', identity: 'fixture-editor', soul: 'Ask first.', memory: '' });
  const first = commit(repo, 'Seal the old identity and its secretary');
  async function seal(item: typeof identity | typeof secretary, entry: string, commit_sha: string, dependency_lock: TestPin[]) {
    const files = await Promise.all(['manifest.json', entry].map(async path => ({
      path, mode: '100644', bytes: await readFile(join(repo, item.id, path)),
    })));
    return { id: item.id, version: item.version, commit_sha, content_sha256: packageDigest(files, dependency_lock),
      path: item.id, dependency_lock };
  }
  const base = await seal(identity, 'identity.json', first, []);
  const locked = await seal(secretary, 'secretary.json', first, [lockedPin(base)]);
  const current = { ...identity, version: '1.0.1' };
  await jsonFile(identityId + '/manifest.json', current);
  await jsonFile(identityId + '/identity.json', { name: '当前身份', harness: 'codex-cli', model: 'new-model', tools: [] });
  const head = commit(repo, 'Publish the renamed identity');
  const latest = await seal(current, 'identity.json', head, []);
  const assessments = ['scenario', 'judge'].map(type => {
    const id = type + 's/fixture-eval';
    return { ...root, ...base, id, path: id, type, entrypoints: { [type]: 'payload.txt' } };
  });
  await jsonFile('manifest.json', { schema_version: '1.1', repo: 'shiko-ai/market-of-ai', catalog_revision: 2,
    head_sha: head, taxonomy_sha: hash(await readFile(join(repo, 'taxonomy.json'))).slice(0, 16), item_count: 4,
    releases: [base, latest, locked, ...assessments], rollbacks: [],
    items: [...assessments, { ...latest, ...current }, { ...locked, ...secretary, card_profile: { identity_name: '忽略索引上的派生资料' } }] });
  commit(repo, 'Write the catalog');
  const catalog = new MarketCatalog(join(dir, 'home'), repo);
  const view = await catalog.list();
  const pin = { id: secretaryId, version: secretary.version, commit: first };
  assert.deepEqual(view.items.map(row => row.id), [identityId, secretaryId]);
  for (const { id } of assessments) await assert.rejects(catalog.resolve({ ...pin, id }), /Market 完整资源 ID/);
  const resolved = await catalog.resolve(pin);
  assert.deepEqual(resolved.packages.map(pkg => pkg.content_sha256), [base.content_sha256, locked.content_sha256]);
  await assert.rejects(catalog.resolve({ ...pin, commit: head }), /commit/);
  assert.deepEqual(view.items.find(row => row.id === secretaryId)?.card_profile, {
    kind: 'secretary_template', identity_id: identityId, identity_name: '旧版审校员', has_soul: true, has_memory_template: false,
  });
  const card = view.items.find(row => row.id === identityId)?.card_profile;
  assert.equal(card?.kind, 'identity_template');
  assert.equal(card.model, 'new-model');
});

test('market catalog projects identity avatar and inherits it for secretary templates without an explicit avatar', async t => {
  const dir = await temporaryHome(t), repo = join(dir, 'repo');
  git(dir, 'init', '-q', repo);
  const jsonFile = (name: string, data: unknown) => writeJsonAtomic(join(repo, name), data);
  const avatarDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const ownAvatarUri = 'https://example.com/custom-secretary.png';
  await jsonFile('taxonomy.json', { version: '1.0.0', officialCategories: [], allowedLicenses: ['MIT'] });
  const identityId = 'identity-templates/neko';
  const inheritedSecId = 'secretary-templates/neko-secretary';
  const customSecId = 'secretary-templates/custom-secretary';
  const root = { summary: '猫猫配置', market_group: 'people', owner_github: 'official', source: 'official' };
  const identityManifest = { ...root, id: identityId, type: 'identity_template', name: '猫猫', version: '1.0.0',
    dependencies: {}, entrypoints: { identity: 'identity.json' }, compat: { target_id: 'codex-cli' } };
  const inheritedManifest = { ...root, id: inheritedSecId, type: 'secretary_template', name: '秘书（猫猫）', version: '1.0.0',
    dependencies: { identity_templates: [identityId] }, entrypoints: { secretary: 'secretary.json' } };
  const customManifest = { ...root, id: customSecId, type: 'secretary_template', name: '定制秘书', version: '1.0.0',
    dependencies: { identity_templates: [identityId] }, entrypoints: { secretary: 'secretary.json' } };
  await jsonFile(identityId + '/manifest.json', identityManifest);
  await jsonFile(identityId + '/identity.json', { name: '猫猫', harness: 'codex-cli', avatar: avatarDataUri, tools: [] });
  await jsonFile(inheritedSecId + '/manifest.json', inheritedManifest);
  await jsonFile(inheritedSecId + '/secretary.json', { name: '秘书{identity}', identity: 'neko', soul: '严谨', memory: '' });
  await jsonFile(customSecId + '/manifest.json', customManifest);
  await jsonFile(customSecId + '/secretary.json', { name: '定制秘书', identity: 'neko', avatar: ownAvatarUri, soul: '严谨', memory: '' });
  const first = commit(repo, 'Add avatar fixtures');
  const seal = async (item: { id: string; version: string }, entry: string, commit_sha: string, dependency_lock: TestPin[]) => {
    const files = await Promise.all(['manifest.json', entry].map(async path => ({
      path, mode: '100644', bytes: await readFile(join(repo, item.id, path)),
    })));
    return { id: item.id, version: item.version, commit_sha, content_sha256: packageDigest(files, dependency_lock),
      path: item.id, dependency_lock };
  };
  const idRel = await seal(identityManifest, 'identity.json', first, []);
  const inhRel = await seal(inheritedManifest, 'secretary.json', first, [lockedPin(idRel)]);
  const cusRel = await seal(customManifest, 'secretary.json', first, [lockedPin(idRel)]);
  await jsonFile('manifest.json', {
    schema_version: '1.1', repo: 'shiko-ai/market-of-ai', catalog_revision: 1, head_sha: first,
    taxonomy_sha: hash(await readFile(join(repo, 'taxonomy.json'))).slice(0, 16), item_count: 3,
    releases: [idRel, inhRel, cusRel], rollbacks: [],
    items: [{ ...idRel, ...identityManifest }, { ...inhRel, ...inheritedManifest }, { ...cusRel, ...customManifest }],
  });
  commit(repo, 'Write catalog');
  const catalog = new MarketCatalog(join(dir, 'home'), repo);
  const view = await catalog.list();
  const idProfile = view.items.find(row => row.id === identityId)?.card_profile;
  assert.equal(idProfile?.kind, 'identity_template');
  assert.equal(idProfile.avatar, avatarDataUri);
  const inhProfile = view.items.find(row => row.id === inheritedSecId)?.card_profile;
  assert.equal(inhProfile?.kind, 'secretary_template');
  assert.equal(inhProfile.identity_name, '猫猫');
  assert.equal(inhProfile.avatar, avatarDataUri);
  const cusProfile = view.items.find(row => row.id === customSecId)?.card_profile;
  assert.equal(cusProfile?.kind, 'secretary_template');
  assert.equal(cusProfile.avatar, ownAvatarUri);
});
