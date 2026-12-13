import * as assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { lockedPin, type MarketInstallOptions, type VerifiedMarketPackage } from '@shiko-ai/system-shared';
import { MarketInstaller } from './market-install.js';
import { threeWayMerge } from './market-merge-engine.js';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';
import { identityOptions, ownerRpc } from './testing/owners.js';

test('whole documents use empty-base installs, owner exclusions and keyed arrays', () => {
  const one = { kind: 'skill', id: 'notes' }, two = { kind: 'mcp', id: 'notes' }, three = { kind: 'skill', id: 'review' };
  const base = { model: 'new', reasoningEffort: 'high', gateway: 'template', systemPrompt: 'shared baseline',
    members: [{ id: 'lead', name: 'Lead', harness: 'template', tools: [one, two] }], sharedTools: [one] };
  const local = { ...base, model: 'old', reasoningEffort: 'low', gateway: 'local', systemPrompt: 'local edit',
    members: [{ id: 'lead', name: 'Reviewer', harness: 'local', tools: [one, two, three] }], sharedTools: [one, two] };
  const remote = { ...base, systemPrompt: 'upstream edit', newField: true, tools: [],
    members: [{ id: 'lead', name: 'Lead', harness: 'other', tools: [two] }, { id: 'dev', name: 'Developer', tools: [] }],
    sharedTools: [one, three] };
  const excludedFields = ['gateway', 'members[].harness'];
  const initial = threeWayMerge({ base: null, local: null, remote, excludedFields });
  assert.equal(initial.status, 'install');
  const { gateway: _gateway, ...portable } = remote;
  assert.deepEqual(initial.apply({}), { ...portable, members: [
    { id: 'lead', name: 'Lead', tools: [two] }, remote.members[1],
  ] });
  const merge = threeWayMerge({ base, local, remote, excludedFields, driftWatchFields: ['model', 'reasoningEffort'] });
  assert.deepEqual(merge.fields.filter(field => field.kind === 'historical-drift').map(field => field.id), ['model', 'reasoningEffort']);
  assert.deepEqual(merge.fields.filter(field => field.kind === 'conflict').map(field => field.id), ['systemPrompt']);
  assert.deepEqual(merge.apply({ systemPrompt: 'use-upstream', model: 'use-upstream' }), {
    model: 'new', reasoningEffort: 'low', systemPrompt: 'upstream edit', newField: true, tools: [],
    members: [{ id: 'lead', name: 'Reviewer', tools: [two, three] }, remote.members[1]], sharedTools: [one, three, two],
  });
});

test('a failed parent advances only the successful dependency baseline and retries without recreating it', async t => {
  const home = await temporaryHome(t), commit = 'c'.repeat(40);
  const identity = fixtureRelease(commit, { id: 'identity-templates/lead', type: 'identity_template', name: 'Lead',
    market_group: 'people', compat: { target_id: 'codex-cli' }, entrypoints: { identity: 'identity.json' } },
  { 'identity.json': JSON.stringify({ name: 'Lead', harness: 'codex-cli' }) });
  const group = fixtureRelease(commit, { id: 'group-templates/team', type: 'group_template', name: 'Team',
    market_group: 'people', dependencies: { identity_templates: [identity.id] }, entrypoints: { group: 'group.json' } },
  { 'group.json': JSON.stringify({ name: 'Team', leadMemberId: 'lead', members: [{ id: 'lead', name: 'Lead', identity: 'lead' }] }) });
  group.dependency_lock = [lockedPin(identity)];
  const writes: string[] = [];
  let fail = true;
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', available: true, targetId: 'codex-cli', name: 'Codex' }] };
    if (method === 'gateways.list') return { gateways: [] };
    if (method.endsWith('.apply')) writes.push(method);
    if (method === 'market.templates.apply' && fail) throw new Error('Template storage unavailable');
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [identity, group]), host);
  const request = { ...pin(group), options: { ...identityOptions(identity.id), identityBindings: { [identity.id]: { mode: 'install-new' as const } } } };
  const run = async () => installer.install({ ...request, previewId: (await installer.preview(request)).previewId });
  const failed = await run();
  assert.deepEqual(failed.succeeded?.map(row => row.packageId), [identity.id]);
  assert.equal(!failed.ok && failed.failed?.packageId, group.id);
  const state = JSON.parse(await readFile(join(home, 'market', 'installations.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.packages), [identity.id]);
  fail = false;
  assert.equal((await run()).ok, true);
  assert.deepEqual(writes, ['market.identities.apply', 'market.templates.apply', 'market.templates.apply']);
  const applied = JSON.parse(await readFile(join(home, 'templates/groups/team.json'), 'utf8'));
  assert.equal(applied.members[0].identity, 'lead');
});

test('shared tool copies require an explicit operation target and keep each parent binding', async t => {
  const home = await temporaryHome(t), commit = 'd'.repeat(40);
  const tool = fixtureRelease(commit, { id: 'skills/notes', type: 'skill', name: 'Notes', market_group: 'tooling',
    entrypoints: { skill: 'SKILL.md' } }, { 'SKILL.md': '---\nname: notes\ndescription: Market notes.\n---\n' });
  const notes = [{ kind: 'skill', id: 'notes' }];
  function identity(version: string) {
    const release = fixtureRelease(commit, { id: 'identity-templates/lead', version, type: 'identity_template', name: 'Lead',
      market_group: 'people', compat: { target_id: 'codex-cli' }, dependencies: { skills: [tool.id] },
      entrypoints: { identity: 'identity.json' } }, { 'identity.json': JSON.stringify({ name: 'Lead', description: version, tools: notes }) });
    release.dependency_lock = [lockedPin(tool)];
    return release;
  }
  function group(member: VerifiedMarketPackage) {
    const release = fixtureRelease(commit, { id: 'group-templates/team', version: member.version, type: 'group_template', name: 'Team',
      market_group: 'teams', dependencies: { skills: [tool.id], identity_templates: [member.id] }, entrypoints: { group: 'group.json' } },
    { 'group.json': JSON.stringify({ name: 'Team', description: member.version, sharedTools: notes, leadMemberId: 'lead',
      members: [{ id: 'lead', name: 'Lead', identity: 'lead' }] }) });
    release.dependency_lock = [lockedPin(tool), lockedPin(member)];
    return release;
  }
  const v1 = identity('1.0.0'), v2 = identity('2.0.0'), group1 = group(v1), group2 = group(v2);
  const host = { async callCapability(_: string, method: string, params: unknown) {
    if (method === 'harnesses.list') return { harnesses: [{ id: 'codex-cli', targetId: 'codex-cli', name: 'Codex', available: true }] };
    if (method === 'gateways.list') return { gateways: [] };
    return ownerRpc(home, method, params);
  } } as PluginHostBridge;
  const installer = new MarketInstaller(home, fixtureCatalog(1, [tool], [tool, v1], [tool, v1, group1], [tool, v2, group2]), host);
  const apply = async (release: VerifiedMarketPackage, options: MarketInstallOptions) => {
    const request = { ...pin(release), options };
    const preview = await installer.preview(request);
    assert.equal(preview.ready, true, JSON.stringify(preview.issues));
    assert.equal((await installer.install({ ...request, previewId: preview.previewId })).ok, true);
  };
  const localNotes = join(home, 'skills', 'notes');
  await mkdir(localNotes, { recursive: true });
  await writeFile(join(localNotes, 'SKILL.md'), 'Local notes');
  await apply(tool, { localIds: { [tool.id]: 'notes-2' } });
  await apply(v1, identityOptions(v1.id));
  await apply(group1, { identityBindings: { [v1.id]: { mode: 'use-existing', localId: 'lead' } },
    keepExisting: [tool.id], localIds: { [tool.id]: 'notes' } });
  const conflict = await installer.preview(pin(group2));
  const issue = conflict.issues.find(issue => issue.code === 'MARKET_COPY_REQUIRED');
  assert.deepEqual([conflict.ready, issue?.packageId, issue?.field, issue?.localIdOptions], [false, tool.id, 'localId', ['notes', 'notes-2']]);
  await apply(group2, { localIds: { [tool.id]: 'notes' } });
  const parent = JSON.parse(await readFile(join(home, 'templates/groups/team.json'), 'utf8'));
  const child = JSON.parse(await readFile(join(home, 'identities/lead.json'), 'utf8'));
  assert.deepEqual([parent.description, parent.sharedTools[0].id], ['2.0.0', 'notes']);
  assert.deepEqual([child.description, child.tools[0].id], ['2.0.0', 'notes-2']);
  assert.equal(await readFile(join(localNotes, 'SKILL.md'), 'utf8'), 'Local notes');
});
