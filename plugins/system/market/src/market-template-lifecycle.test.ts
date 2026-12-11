import { strict as assert } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { invalidArgument } from '@vortex-of-ai/ai-law-contracts';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { validateGroup, writeResource } from '@vortex-of-ai/ai-scroll-spec';
import type { Document } from '@vortex-of-ai/ai-scroll-spec';
import type { VerifiedMarketPackage } from './market-catalog.js';
import { hash } from '@shiko-ai/system-shared';
import { jsonFile } from '@shiko-ai/system-shared';
import { MarketSupplyRefresher } from './market-supply-refresh.js';
import { mergeGroupMembers, validTemplateField } from '@shiko-ai/system-shared';
import { MarketTemplates } from './market-template-lifecycle.js';
import { templateEntries, templatePaths, templateReceiptKey } from '@shiko-ai/system-shared';
import type { TemplateType } from '@shiko-ai/system-shared';
import { fixtureCatalog, fixtureRelease, pin } from './testing/catalog.js';
import { temporaryHome } from './testing/home.js';

const owner = 'local-template';
const lock = (pkg: VerifiedMarketPackage) => ({
  id: pkg.id, version: pkg.version, commit_sha: pkg.commit_sha, content_sha256: pkg.content_sha256,
});
const seat = (id: string, identity = 'old-person') => ({ id, name: id, role: 'operator', identity });
function template(type: TemplateType, version: number, document: Document, deps: VerifiedMarketPackage[] = []) {
  const entry = templateEntries[type];
  const release = fixtureRelease(String(version).repeat(40), { id: templatePaths[type] + '/example', version: `${version}.0.0`,
    type, market_group: 'templates', name: 'Example', entrypoints: { [entry]: entry + '.json' } },
  { [entry + '.json']: JSON.stringify(document) });
  release.dependency_lock = deps.map(lock);
  return release;
}
function identity(id: string) {
  return fixtureRelease('a'.repeat(40), { id: 'identity-templates/' + id, type: 'identity_template', market_group: 'people', name: id,
    compat: { target_id: 'codex' }, entrypoints: { identity: 'identity.json' } },
  { 'identity.json': JSON.stringify({ specVersion: '1', name: id, harness: 'codex' }) });
}
const old = identity('old-person');

async function fixture(t: Parameters<typeof temporaryHome>[0], type: TemplateType, before: VerifiedMarketPackage,
  after: VerifiedMarketPackage, native: Document, packages: VerifiedMarketPackage[], secretaryMode?: 'legacy' | 'reject' | 'warning') {
  const home = await temporaryHome(t);
  const path = join(home, 'templates', 'groups', owner + '.json'), receipt = join(home, 'market', 'installations.json');
  const oldLocal = { 'identity-templates/old-person': 'local-person' };
  await writeResource(home, 'identity', 'local-person', { specVersion: '1', name: 'Local person', harness: 'codex' });
  await mkdir(dirname(receipt), { recursive: true });
  await writeFile(receipt, jsonFile({ schemaVersion: 2, packages: {}, templateInstances: {
    [templateReceiptKey(type, owner)]: { resourceType: type, localId: owner, marketId: before.id,
      base: { ...lock(before), commit: before.commit_sha }, bindings: oldLocal },
  } }).bytes);
  if (type === 'group_template') {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, jsonFile(native).bytes);
  }
  const memory = join(home, 'secretaries', owner, 'MEMORY.md');
  let snapshot: { revision: string; document: Document } = { revision: 'original', document: native };
  let patch: Document | undefined;
  const calls: string[] = [];
  const host: PluginHostBridge = {
    listCapabilities: () => [], listCapabilityProviders: () => [], onEvent: () => () => {}, emitEvent() {},
    async callCapability<T>(_capability: string, method: string, input?: unknown) {
      calls.push(method);
      const body = input as Document;
      if (method === 'gateways.list') return { gateways: [] } as T;
      if (method === 'harnesses.list') return { harnesses: [{ id: 'codex', name: 'Codex', available: true, targetId: 'codex' }] } as T;
      if (method === 'harnesses.listModels') return { models: [], degraded: true } as T;
      if (method === 'market.templates.inspect' || method === 'market.templates.save') {
        const bytes = await readFile(path), current = { revision: hash(bytes), document: JSON.parse(bytes.toString('utf8')) };
        validateGroup(body.group);
        if (method === 'market.templates.inspect') return { current, proposed: body.group } as T;
        assert.equal(body.expectedRevision, current.revision);
        await writeFile(path, jsonFile(body.group).bytes);
        return {} as T;
      }
      if (method === 'market.secretaries.inspect') return snapshot as T;
      if (method === 'market.secretaries.update') {
        assert.equal(body.expectedRevision, snapshot.revision);
        patch = body.patch as Document;
        assert.ok(!Object.hasOwn(patch, 'memory'));
        if (secretaryMode === 'legacy' && ('dispatchOnly' in patch || 'fallbackIdentities' in patch)) {
          throw invalidArgument('Unrecognized keys', { issues: [{ code: 'unrecognized_keys', message: 'Unrecognized key: dispatchOnly' }] });
        }
        if (secretaryMode === 'reject') return { committed: false } as T;
        snapshot = { revision: 'updated', document: { ...snapshot.document, ...patch } };
        return { revision: snapshot.revision, committed: true,
          ...(secretaryMode === 'warning' && { warning: { code: 'SECRETARY_SESSION_CLEANUP_FAILED' } }) } as T;
      }
      return {} as T;
    },
  };
  const catalog = { ...fixtureCatalog(1, [...packages, after]), templateBase: async () => before };
  const lifecycle = new MarketTemplates(home, catalog, host, new MarketSupplyRefresher(host));
  return { home, lifecycle, path, receipt, memory, calls, patch: () => patch, snapshot: () => snapshot, request: {
    resourceType: type, localId: owner, target: pin(after),
  } };
}

test('per-seat merge isolates overlapping field edits and honors relative placement of new seats', () => {
  const a = { ...seat('alpha'), instructions: 'Before' }, b = seat('beta');
  const local = [{ ...a, instructions: 'Local' }, b];
  const newRef = 'other-person';
  const upstream = [{ ...a, instructions: 'Remote', fallbackIdentities: [newRef] }, { ...b, instructions: 'Remote only' }];
  const rows = mergeGroupMembers([a, b], local, upstream);
  assert.deepEqual(rows.map(row => [row.path.slice(1), row.kind]), [
    [['alpha', 'instructions'], 'conflict'], [['alpha', 'fallbackIdentities'], 'upstream'], [['beta', 'instructions'], 'upstream'],
  ]);
});

test('nine seats share two reviewed identities with -2 mapping, preserve private member fields and clean removed seats', async t => {
  const left = identity('new-left'), right = identity('new-right');
  const initial = { name: 'Team', leadMemberId: 'alpha', rules: 'Rules',
    members: [seat('alpha'), seat('beta'), seat('retired')] };
  const before = template('group_template', 1, initial, [old]);
  const added = Array.from({ length: 9 }, (_, i) => ({
    ...seat('seat-' + i, i % 2 ? 'new-left' : 'new-right'),
    fallbackIdentities: [i % 2 ? 'new-right' : 'new-left'],
  }));
  const upstream = { ...initial, leadDispatchOnly: true, allowNonLeadSecretaryContact: true, fallback: { mode: 'auto', maxWaitHours: 1 },
    sharedTools: [{ kind: 'combination', id: 'ui-polish-kit' }],
    members: [{ ...seat('alpha'), overrideName: '{identity} reviewer', fallbackIdentities: ['new-left'],
      tools: [{ kind: 'combination', id: 'ui-polish-kit' }] }, ...added, { ...seat('beta'), instructions: 'Upstream B' }] };
  const after = template('group_template', 2, upstream, [old, left, right]);
  const native = { ...initial, specVersion: '1', patrol: { enabled: true, memberId: 'retired' },
    idleWatch: { lanes: [{ id: 'line', name: 'Line', memberIds: ['alpha', 'retired'] }] },
    members: initial.members.map(member => ({ ...member, identity: 'local-person',
      ...(member.id === 'alpha' ? { instructions: 'Local A', overrideAvatar: 'avatar://alpha.png' } : {}) })) };
  const { home, lifecycle, path, receipt, request, calls } = await fixture(t, 'group_template', before, after, native, [old, left, right]);
  await writeResource(home, 'combination', 'ui-polish-kit', { specVersion: '1', name: 'UI', items: [] });
  await writeResource(home, 'identity', 'new-left', { specVersion: '1', name: 'Mine', harness: 'codex' });
  const conflict = await lifecycle.mergePreview(request);
  assert.deepEqual(conflict.fields.filter(row => row.kind === 'conflict'), []);
  const delta = conflict.dependencyDeltas.find(delta => delta.marketId === left.id);
  assert.equal(delta?.collision?.suggestedLocalId, 'new-left-2');
  assert.equal(delta?.referencedBy?.length, added.length + 1);
  assert.equal(conflict.dependencyDeltas.filter(delta => delta.kind === 'identity').length, 2);
  assert.equal(calls.filter(method => method === 'harnesses.list').length, 1);
  const selection = { ...request, dependencyOptions: { [left.id]: { action: 'save-as-new' as const } } };
  const plan = await lifecycle.mergePreview(selection);
  const confirmations = plan.dependencyDeltas.flatMap(delta => delta.confirmationId ? [delta.confirmationId] : []);
  const approved = { ...selection, confirmations };
  const ready = await lifecycle.mergePreview(approved);
  assert.equal(ready.ready, true, JSON.stringify(ready.issues));
  await lifecycle.mergeApply({ ...approved, previewId: ready.previewId });
  const written = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(written.members.map((member: Document) => member.id), ['alpha', ...added.map(member => member.id), 'beta']);
  assert.deepEqual(written.members[0], { ...native.members[0], overrideName: '{identity} reviewer', fallbackIdentities: ['new-left-2'],
    tools: [{ kind: 'combination', id: 'ui-polish-kit' }] });
  assert.equal(written.members.at(-1).instructions, 'Upstream B');
  assert.deepEqual(written.members[1].fallbackIdentities, ['new-left-2']);
  assert.equal(written.members[2].identity, 'new-left-2');
  assert.equal(written.allowNonLeadSecretaryContact, true);
  assert.equal(written.leadDispatchOnly, true);
  assert.deepEqual(written.fallback, { mode: 'auto', maxWaitHours: 1 });
  assert.equal(written.sharedTools[0].id, 'ui-polish-kit');
  assert.deepEqual(written.patrol, { enabled: false });
  assert.deepEqual(written.idleWatch.lanes[0].memberIds, ['alpha']);
  const state = JSON.parse(await readFile(receipt, 'utf8'));
  assert.equal(state.templateInstances[templateReceiptKey('group_template', owner)].bindings[left.id], 'new-left-2');
});

test('making a seat MCP shared requires confirmation and retains a direct Harness seat', async t => {
  const mcp = fixtureRelease('c'.repeat(40), { id: 'mcps/notes', type: 'mcp', market_group: 'tools', name: 'Notes',
    entrypoints: { mcp: 'mcp.json' } }, { 'mcp.json': JSON.stringify({ specVersion: '1', name: 'Notes', type: 'http', url: 'https://example.test/notes' }) });
  const tool = { kind: 'mcp', id: 'notes' };
  const harnessSeat = { id: 'beta', name: 'Beta', role: 'operator', harness: 'codex' };
  const first = { name: 'Team', leadMemberId: 'alpha', rules: 'Rules', members: [{ ...seat('alpha'), tools: [tool] }, harnessSeat] };
  const before = template('group_template', 1, first, [old, mcp]);
  const after = template('group_template', 2, { ...first,
    members: [{ ...seat('alpha'), instructions: 'New guidance' }, harnessSeat], sharedTools: [tool] }, [old, mcp]);
  const directSeat = { ...harnessSeat, harness: 'local-codex', overrideAvatar: 'avatar://beta.png' };
  const { home, lifecycle, path, receipt, request } = await fixture(t, 'group_template', before, after,
    { ...first, specVersion: '1', members: [{ ...first.members[0], identity: 'local-person' }, directSeat] }, [old, mcp]);
  await writeResource(home, 'mcp', 'notes', { specVersion: '1', name: 'Notes', type: 'http', url: 'https://example.test/notes' });
  const saved = JSON.parse(await readFile(receipt, 'utf8'));
  saved.templateInstances[templateReceiptKey('group_template', owner)].bindings[mcp.id] = 'notes';
  await writeFile(receipt, jsonFile(saved).bytes);
  const blocked = await lifecycle.mergePreview(request);
  assert.equal(blocked.ready, false, JSON.stringify(blocked.issues));
  assert.deepEqual(blocked.reviews.filter(row => row.kind === 'tools').map(row => row.detail),
    [{ code: 'TOOL_SCOPE_EXPANDED', params: { tools: [mcp.id], seats: ['Beta'] } }]);
  await assert.rejects(lifecycle.mergeApply({ ...request, previewId: blocked.previewId }), { code: 'CONFIRMATION_REQUIRED' });
  const confirmations = blocked.reviews.map(row => row.confirmationId);
  const ready = await lifecycle.mergePreview({ ...request, confirmations });
  assert.equal(ready.ready, true, JSON.stringify(ready.issues));
  await lifecycle.mergeApply({ ...request, confirmations, previewId: ready.previewId });
  const final = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(final.members[1], directSeat);
  assert.equal(final.members[0].instructions, 'New guidance');
  assert.deepEqual(final.sharedTools, [tool]);
});

test('merged templates reject a removed lead and fallbacks that resolve to the seat’s own identity', async t => {
  const initial = { name: 'Team', leadMemberId: 'alpha', rules: '', members: [seat('alpha'), seat('beta')] };
  const before = template('group_template', 1, initial, [old]);
  const after = template('group_template', 2, { ...initial, members: [{ ...seat('beta'), fallbackIdentities: ['old-person'] }] }, [old]);
  const native = { ...initial, specVersion: '1', members: initial.members.map(member => ({ ...member, identity: 'local-person' })) };
  const { lifecycle, request } = await fixture(t, 'group_template', before, after, native, [old]);
  const preview = await lifecycle.mergePreview(request);
  assert.equal(preview.ready, false);
  assert.equal(preview.issues[0].code, 'TEMPLATE_LEAD_REQUIRED');
  const keepLead = preview.fields.find(field => field.path.join('.') === 'members.alpha')!.id;
  const kept = await lifecycle.mergePreview({ ...request, choices: { [keepLead]: 'keep-local' } });
  assert.equal(kept.issues[0].code, 'FALLBACK_SELF_IDENTITY');
  assert.equal(validTemplateField('secretary_template', 'dispatchOnly', 'true', new Set()), false);
});

test('secretary review remaps primary and fallback identities while preserving runtime memory bytes', async t => {
  const next = identity('new-chief');
  const before = template('secretary_template', 1, { name: 'Desk', identity: 'old-person', bio: 'Bio', soul: 'Old soul', memory: 'Seed' }, [old]);
  const after = template('secretary_template', 2, { name: 'Desk', identity: 'new-chief', fallbackIdentities: ['old-person'],
    dispatchOnly: true, bio: 'Bio', soul: 'New soul', memory: 'New seed' }, [old, next]);
  const { lifecycle, request, memory, snapshot, patch } = await fixture(t, 'secretary_template', before, after,
    { name: 'Desk', identity: 'local-person', soul: 'Old soul', bio: 'Bio', memory: 'PRIVATE' }, [old, next]);
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x4d, 0x0d, 0x0a]);
  await mkdir(dirname(memory), { recursive: true });
  await writeFile(memory, bytes);
  const preview = await lifecycle.mergePreview(request);
  assert.equal(preview.ready, false);
  assert.equal(preview.reviews.filter(review => review.kind === 'auth').length, 1);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE/);
  const confirmations = [...preview.reviews.map(review => review.confirmationId),
    ...preview.dependencyDeltas.flatMap(delta => delta.confirmationId ? [delta.confirmationId] : [])];
  const confirmed = { ...request, confirmations };
  const updated = await lifecycle.mergePreview(confirmed);
  assert.equal(updated.ready, true, JSON.stringify(updated.issues));
  await lifecycle.mergeApply({ ...confirmed, previewId: updated.previewId });
  assert.deepEqual(patch(), { identity: 'new-chief', fallbackIdentities: ['local-person'], dispatchOnly: true, soul: 'New soul' });
  assert.equal(snapshot().document.memory, 'PRIVATE');
  assert.deepEqual(await readFile(memory), bytes);
});

test('an older secretary host preserves the receipt when it rejects new fields and can still accept independent changes', async t => {
  const fields = { name: 'Desk', identity: 'old-person', bio: 'Bio', soul: 'Old', memory: 'Seed' };
  const before = template('secretary_template', 1, fields, [old]);
  const after = template('secretary_template', 2, { ...fields, soul: 'New', dispatchOnly: false }, [old]);
  const { lifecycle, request, receipt, snapshot } = await fixture(t, 'secretary_template', before, after,
    { ...fields, identity: 'local-person' }, [old], 'legacy');
  const oldReceipt = await readFile(receipt);
  const preview = await lifecycle.mergePreview(request);
  await assert.rejects(lifecycle.mergeApply({ ...request, previewId: preview.previewId }),
    { code: 'SECRETARY_TEMPLATE_FIELDS_UNSUPPORTED' });
  assert.deepEqual(await readFile(receipt), oldReceipt);
  assert.equal(snapshot().document.soul, 'Old');
  const dispatch = preview.fields.find(field => field.path[0] === 'dispatchOnly')!;
  const skip = { ...request, choices: { [dispatch.id]: 'keep-local' as const } };
  const supported = await lifecycle.mergePreview(skip);
  assert.equal(supported.ready, true);
  await lifecycle.mergeApply({ ...skip, previewId: supported.previewId });
  assert.equal(snapshot().document.soul, 'New');
});

test('provider presets reject merge before touching any native resource or draft', async t => {
  const before = template('provider_preset', 1, {}), after = template('provider_preset', 2, {});
  const { home, lifecycle, request, calls } = await fixture(t, 'provider_preset', before, after, {}, []);
  await assert.rejects(lifecycle.mergePreview(request), { code: 'PROVIDER_PRESET_LOCAL_OWNED' });
  await assert.rejects(lifecycle.mergeApply({ ...request, previewId: 'ignored' }), { code: 'PROVIDER_PRESET_LOCAL_OWNED' });
  assert.deepEqual(calls, []);
  await assert.rejects(readFile(join(home, 'market', 'template-copies', 'provider_preset', owner + '.json')), { code: 'ENOENT' });
});

test('a secretary update distinguishes refusal before commit and a cleanup warning after commit', async t => {
  const next = identity('new-chief');
  const fields = { name: 'Desk', identity: 'old-person', bio: 'Bio', soul: 'Old soul', memory: 'Seed' };
  const before = template('secretary_template', 1, fields, [old]);
  const after = template('secretary_template', 2, { ...fields, identity: 'new-chief', soul: 'New soul', memory: 'New seed' }, [next]);
  for (const mode of ['reject', 'warning'] as const) await t.test(mode, async child => {
    const { home, lifecycle, request, receipt, memory, snapshot } = await fixture(child, 'secretary_template', before, after,
      { ...fields, identity: 'local-person', memory: 'Runtime memory' }, [old, next], mode);
    const bytes = Buffer.from('Existing private notes\r\n');
    await mkdir(dirname(memory), { recursive: true });
    await writeFile(memory, bytes);
    const oldReceipt = await readFile(receipt);
    const review = await lifecycle.mergePreview(request);
    const confirmations = [...review.reviews.map(row => row.confirmationId),
      ...review.dependencyDeltas.flatMap(row => row.confirmationId ? [row.confirmationId] : [])];
    const confirmed = { ...request, confirmations };
    const ready = await lifecycle.mergePreview(confirmed);
    assert.equal(ready.ready, true, JSON.stringify(ready.issues));
    const applying = lifecycle.mergeApply({ ...confirmed, previewId: ready.previewId });
    const identityPath = join(home, 'identities', 'new-chief.json');
    if (mode === 'reject') {
      await assert.rejects(applying, { code: 'SECRETARY_UPDATE_NOT_COMMITTED' });
      assert.equal(snapshot().document.identity, 'local-person');
      assert.deepEqual(await readFile(receipt), oldReceipt);
      await assert.rejects(readFile(identityPath), { code: 'ENOENT' });
    } else {
      assert.deepEqual((await applying).warning, { code: 'SECRETARY_SESSION_CLEANUP_FAILED' });
      assert.equal(snapshot().document.identity, 'new-chief');
      assert.equal(JSON.parse(await readFile(identityPath, 'utf8')).name, 'new-chief');
      assert.equal(JSON.parse(await readFile(receipt, 'utf8')).templateInstances[templateReceiptKey('secretary_template', owner)].base.version, after.version);
    }
    assert.deepEqual(await readFile(memory), bytes);
  });
});

test('secretary merge uses the configured primary while a fallback identity is running', async t => {
  const fields = { name: 'Desk', identity: 'old-person', bio: 'Bio', soul: 'Old soul', memory: 'Seed' };
  const before = template('secretary_template', 1, fields, [old]);
  const after = template('secretary_template', 2, { ...fields, soul: 'New soul' }, [old]);
  const { lifecycle, request, memory, patch, snapshot } = await fixture(t, 'secretary_template', before, after,
    { ...fields, identity: 'local-person', activeIdentity: 'running-fallback', fallbackIdentities: ['running-fallback'] }, [old]);
  const bytes = Buffer.from('Runtime notes\r\n');
  await mkdir(dirname(memory), { recursive: true });
  await writeFile(memory, bytes);
  const preview = await lifecycle.mergePreview(request);
  assert.equal(preview.ready, true, JSON.stringify(preview.issues));
  await lifecycle.mergeApply({ ...request, previewId: preview.previewId });
  assert.deepEqual(patch(), { soul: 'New soul' });
  assert.equal(snapshot().document.identity, 'local-person');
  assert.deepEqual(snapshot().document.fallbackIdentities, ['running-fallback']);
  assert.deepEqual(await readFile(memory), bytes);
});
