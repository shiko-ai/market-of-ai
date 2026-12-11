import type { PublicationReceipt } from './market-publication.js';

const githubRepo = /^[\w.-]+\/[\w.-]+$/;

export function publicationResultLink(result: PublicationReceipt, repository: string): string | undefined {
  const created = result.status === 'PR_CREATED';
  const repo = repository.toLowerCase();
  if (!githubRepo.test(repo)) return;
  try {
    const url = new URL(created ? result.pr_url : result.compareUrl);
    if (url.origin !== 'https://github.com' || url.username || url.password || url.hash) return;
    const path = url.pathname.toLowerCase();
    if (created) {
      if (Number.isSafeInteger(result.pr_number) && result.pr_number > 0 && !url.search && path === `/${repo}/pull/${result.pr_number}`)
        return url.href;
      return;
    }
    const prefix = `/${repo}/compare/`;
    if (!path.startsWith(prefix) || !githubRepo.test(result.forkRepo) || url.search !== '?expand=1') return;
    const range = decodeURIComponent(url.pathname.slice(prefix.length));
    const separator = range.indexOf('...');
    if (separator < 1) return;
    const head = range.slice(separator + 3);
    const owner = result.forkRepo.split('/')[0];
    if (result.status === 'PUSHED_TO_OWN_BRANCH_AWAITING_COMPARE_PR') {
      if (result.forkRepo.toLowerCase() === repo && (head === result.branch || head === `${owner}:${result.branch}`)) return url.href;
      return;
    }
    const colon = head.indexOf(':');
    if (colon > 0 && head.slice(0, colon).toLowerCase() === owner.toLowerCase() && head.slice(colon + 1) === result.branch)
      return url.href;
  } catch { /* Leave invalid external links unavailable. */ }
}
