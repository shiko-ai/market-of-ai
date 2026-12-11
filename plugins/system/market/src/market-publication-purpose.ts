import { MarketInstallError } from '@shiko-ai/system-shared';
import { PURPOSE_LENGTH_HINT, templatePurpose } from '@shiko-ai/system-shared';

export function publicationPurpose(value: unknown): string {
  const purpose = templatePurpose(typeof value === 'string' ? value : '');
  if (!purpose.valid) throw new MarketInstallError('PUBLICATION_PURPOSE_INVALID', PURPOSE_LENGTH_HINT);
  return purpose.text;
}

export function revisionPurpose<T extends { path: string[]; after: unknown }>(changes: T[], archived: unknown): T[] {
  const description = changes.find(change => change.path.length === 1 && change.path[0] === 'description');
  const text = publicationPurpose(description ? description.after : archived);
  return changes.map(change => change === description ? { ...change, after: text } : change);
}
