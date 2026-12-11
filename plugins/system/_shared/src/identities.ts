import { readFile } from 'node:fs/promises';
import {
  object, parseJson, readCatalog, requireIdentityFile,
  type Catalog, type Document, type Kind,
} from '@vortex-of-ai/ai-scroll-spec';

function labelText(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  const label = value.trim();
  return label && [...label].length <= 40 ? label : undefined;
}

function legacyIdentityDocument(document: Document): Document {
  const { tags, categories, ...readable } = document;
  if (typeof readable.avatar === 'string' && !readable.avatar.trim()) delete readable.avatar;
  const readableTags = Array.isArray(tags) ? [...new Set(tags.map(labelText).filter(tag => tag !== undefined))] : [];
  const readableCategories = [...new Set((Array.isArray(categories) ? categories : [categories])
    .map(labelText).filter(category => category !== undefined))].slice(0, 16);
  if (readableTags.length) readable.tags = readableTags;
  if (readableCategories.length) readable.categories = readableCategories;
  return readable;
}

/** Read open-directory identity definitions without coupling to the Identity plugin. */
export async function readIdentityCatalog(home: string, kinds: Kind[]): Promise<Catalog> {
  const catalog = await readCatalog(home, kinds);
  const errors: Catalog['errors'] = [];
  for (const issue of catalog.errors) {
    if (issue.kind === 'identity' && issue.file.endsWith('.json')) {
      try {
        const key = issue.file.slice(0, -5);
        const file = await requireIdentityFile(home, key);
        const document = object(JSON.parse(await readFile(file, 'utf8')), 'document');
        const resource = parseJson('identity', key, legacyIdentityDocument(document));
        catalog.resources.push({ ...resource, document });
        continue;
      } catch {
        // Keep the diagnostic when the legacy identity still cannot be read.
      }
    }
    errors.push(issue);
  }
  return { resources: catalog.resources, errors };
}
