import * as assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { writeIntakeResponseFixture } from './testing/publication.js';
import { MarketSkillContribution } from './market-skill-contribution.js';
import { temporaryHome } from './testing/home.js';
import { publicationResultLink } from './market-publication-links.js';
import { privateAcceptanceRepository } from '@shiko-ai/system-shared';

test('publication links require the real GitHub target and the matching PR or compare head', () => {
  const target = 'alice/notes';
  const created = { status: 'PR_CREATED', pr_number: 2, pr_url: 'https://github.com/alice/notes/pull/2' } as const;
  const compare = { status: 'PUSHED_TO_FORK_AWAITING_COMPARE_PR', forkRepo: 'bob/notes', branch: 'shiko-review/draft',
    compareUrl: 'https://github.com/alice/notes/compare/main...bob:shiko-review%2Fdraft?expand=1' } as const;
  assert.equal(publicationResultLink(created, target), created.pr_url);
  assert.equal(publicationResultLink({ ...created, pr_number: 0 }, target), undefined);
  assert.equal(publicationResultLink({ ...created, pr_url: created.pr_url.replace('github.com', 'github.example') }, target), undefined);
  assert.equal(publicationResultLink(compare, target), compare.compareUrl);
  assert.equal(publicationResultLink({ ...compare, branch: 'another-branch' }, target), undefined);
  assert.equal(publicationResultLink(compare, 'other/notes'), undefined);
});

test('confirmation requires the grant for the original draft and rechecks private access before showing receipts', async t => {
  for (const repository of ['alice/notes', privateAcceptanceRepository]) await t.test(repository, async test => {
    const home = await temporaryHome(test);
    const owner = { origin: 'https://market.example', accountId: 'bob' };
    const id = '724c6770-9862-4898-9a50-83740878a942';
    const draft = { id, repository, kind: 'contributions', item_id: 'skills/notes', version: '1.0.0', owner_github: 'bob', files: [] };
    await mkdir(join(home, 'market'));
    await writeFile(join(home, 'market/publication-skill-contribution.json'), JSON.stringify({ remote: { ...owner, review: draft } }));
    let grantRepository = 'other/notes', authorized = true, scope = true, writes = 0;
    const receipt = { status: 'PR_CREATED', branch: 'shiko-review/' + id, pr_number: 7, pr_url: 'https://github.com/' + repository + '/pull/7' };
    const host = { async callCapability(_capability: string, method: string, params: Record<string, unknown>) {
      if (method === 'platform.account.status') return { origin: owner.origin, user: { id: owner.accountId }, state: 'logged-in' };
      assert.equal(method, 'platform.account.request');
      assert.equal(params.expectedUserId, owner.accountId);
      if (!scope) return writeIntakeResponseFixture(String(params.responseFile), 403,
        { code: 'PRIVATE_ACCEPTANCE_SCOPE', message: 'Private acceptance access was withdrawn.' });
      if (params.endpoint === 'market.contributions.get') return writeIntakeResponseFixture(String(params.responseFile), 200, {
        ...draft, result: writes ? receipt : undefined, write_authorization: {
          draft_id: id, repository: grantRepository, purpose: 'contribution_fork_pr', authorized, status: authorized ? 'ready' : 'required',
        },
      });
      assert.deepEqual([params.endpoint, params.pathParams], ['market.contributions.confirm', { draftId: id }]);
      writes++;
      throw Error('connection closed after confirmation');
    } } as unknown as PluginHostBridge;
    const contribution = new MarketSkillContribution(home, host, { contributionExport: async () => assert.fail() });
    await assert.rejects(contribution.confirm(), /不同稿件的写授权/);
    grantRepository = repository;
    authorized = false;
    await assert.rejects(contribution.confirm(), /GitHub 仓库写授权/);
    authorized = true;
    await assert.rejects(contribution.confirm(), /connection closed/);
    assert.deepEqual((await contribution.confirm()).remote?.review.result, receipt);
    if (repository === privateAcceptanceRepository) {
      assert.deepEqual((await contribution.view()).privateReview, { ...owner, draftId: id, state: 'needs-review' });
      scope = false;
      const blocked = await contribution.readReview();
      assert.deepEqual([blocked.remote, blocked.privateReview?.state], [undefined, 'scope-denied']);
      scope = true;
      assert.deepEqual((await contribution.readReview()).remote?.review.result, receipt);
    }
    assert.equal(writes, 1);
  });
});
