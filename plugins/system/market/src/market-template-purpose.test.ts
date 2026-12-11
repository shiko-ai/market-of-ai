import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { revisionPurpose } from './market-publication-purpose.js';
import { publicPurposeTemplate, purposePrompt } from './market-purpose-prompt.js';
import { MarketPurposeSummarizer } from './market-purpose-summarizer.js';
import { templatePurpose } from '@shiko-ai/system-shared';

const authored = '把你手里的改动交给它做审校 🚀。\n  找到可复现的问题后，它会按影响范围列清核对步骤。';
const input = '\u0085\uFEFF ' + authored + '\u3000\u0085';
const publicTemplate = { type: 'identity_template' as const, name: '代码审校员', categories: ['研发'], tags: ['审校'],
  systemPrompt: '对照需求查回归并记录复验步骤。', description: authored, tools: [] };

test('purpose counts scalar characters after the required edge trim and preserves the author’s inner whitespace', () => {
  const eight = '请核对这份结果🚀';
  assert.deepEqual(templatePurpose('\u0085\uFEFF' + eight + '\u2003'), { text: eight, count: 8, valid: true });
  assert.equal(templatePurpose('\u0085\uFEFF' + '请先核对这份稿').valid, false);
  assert.equal(templatePurpose('\u0085' + '🚀'.repeat(240) + '\uFEFF').valid, true);
  assert.equal(templatePurpose('🚀'.repeat(241)).valid, false);
  assert.deepEqual(templatePurpose('\u0085\uFEFF \n'), { text: '', count: 0, valid: false });
  assert.equal(templatePurpose(input).text, authored);
  assert.equal(templatePurpose('\u200babc\u200b').count, 5);
});

test('a revision uses its selected description or its verified archived description with the same validation', () => {
  const change = { path: ['description'], before: '原发行文案逐字保留。', after: input };
  assert.deepEqual(revisionPurpose([change], 'unused'), [{ ...change, after: authored }]);
  const other = [{ path: ['name'], before: 'Before', after: 'After' }];
  assert.deepEqual(revisionPurpose(other, input), other);
  assert.throws(() => revisionPurpose([{ ...change, after: '\u0085\uFEFF' }], input), { code: 'PUBLICATION_PURPOSE_INVALID' });
  assert.throws(() => revisionPurpose(other, '旧稿'), { code: 'PUBLICATION_PURPOSE_INVALID' });
});

test('the prompt accepts the current public fields only and rejects credential-like values before any host call', async () => {
  assert.ok(!publicPurposeTemplate.safeParse({ ...publicTemplate, vaultToken: 'private' }).success);
  assert.ok(!publicPurposeTemplate.safeParse({ type: 'secretary_template', identity: 'reviewer', name: '秘书', categories: [],
    tags: [], bio: '', soul: '', memoryHeadings: [], privateMemory: 'private' }).success);
  const prompt = purposePrompt(publicTemplate);
  assert.match(prompt, /【工作准则】/);
  assert.ok(prompt.includes(authored));
  const blocked = new MarketPurposeSummarizer(async () => assert.fail('no host call after the privacy check fails'));
  await assert.rejects(blocked.summarize({ operationId: randomUUID(), requestId: 1,
    publicTemplate: { ...publicTemplate, systemPrompt: 'Authorization: Bearer fixture-secret-token' } }),
  { code: 'PUBLICATION_PURPOSE_PRIVATE_INPUT' });
});

test('cancelling a Path draft ignores a late result and only reports confirmed host closure', async () => {
  let hostId: unknown;
  let notifyStarted!: () => void;
  const invocation = new Promise<void>(resolve => { notifyStarted = resolve; });
  let finish!: (value: string) => void;
  const result = new Promise<string>(resolve => { finish = resolve; });
  const summarizer = new MarketPurposeSummarizer(async (method, params) => {
    if (method === 'host.text.status') return { available: true };
    if (method === 'host.text.complete') {
      hostId = params.requestId;
      notifyStarted();
      return result;
    }
    assert.equal(method, 'host.text.cancel');
    assert.equal(params.requestId, hostId);
    return { closed: true };
  });
  const operationId = randomUUID();
  const completion = summarizer.summarize({ operationId, requestId: 3, publicTemplate });
  const rejection = assert.rejects(completion, { code: 'PUBLICATION_PURPOSE_CANCELLED' });
  await invocation;
  assert.deepEqual(await summarizer.cancel(operationId), { closed: true });
  finish(authored);
  await rejection;
  assert.deepEqual(await summarizer.cancel(randomUUID()), { closed: false });
});
