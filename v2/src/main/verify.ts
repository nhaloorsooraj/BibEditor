// Checks each citation against Crossref / DOI / ISBN records and corrects it.
//
// For every item:
//   1. If it has a DOI, fetch the DOI record. Accept it if the titles match
//      (or the item has no usable title).
//   2. Else if it has an ISBN, fetch the book record the same way.
//   3. Otherwise search Crossref with everything the entry contains and accept the
//      best hit only if its title closely matches, or partly matches with the same
//      year or first author.
// An accepted record fills in or replaces the bibliographic fields. The citation key,
// id, notes and abstract are kept. Items with no trustworthy match are left as they
// are and marked "unverified".
import type { CslItem, CslName, VerifyInfo } from '../shared/types';
import { byDoi, byIsbn, crossrefSearch } from './lookup';

const REPLACE = ['type', 'title', 'author', 'editor', 'container-title', 'container-title-short', 'issued', 'volume', 'issue', 'page', 'DOI', 'ISSN', 'ISBN', 'publisher', 'publisher-place', 'edition', 'collection-title'];
const LABELS: Record<string, string> = {
  type: 'type', title: 'title', author: 'authors', editor: 'editors', 'container-title': 'journal/book', 'container-title-short': 'abbreviation',
  issued: 'year', volume: 'volume', issue: 'issue', page: 'pages', DOI: 'DOI', ISSN: 'ISSN', ISBN: 'ISBN', publisher: 'publisher',
  'publisher-place': 'place', edition: 'edition', 'collection-title': 'series',
};

function norm(s: unknown): string {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[{}\\]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Token overlap between two titles: 1 = same words, 0 = nothing in common. */
export function titleSimilarity(a: unknown, b: unknown): number {
  const A = new Set(norm(a).split(' ').filter((w) => w.length > 1));
  const B = new Set(norm(b).split(' ').filter((w) => w.length > 1));
  if (!A.size || !B.size) return 0;
  let common = 0;
  const rest = [...B];
  for (const w of A) {
    // Count near-identical words too: "nanometer"/"nanometre", "cel"/"cell", "colour"/"color".
    const i = rest.findIndex((x) => x === w || closeWords(w, x));
    if (i >= 0) {
      common++;
      rest.splice(i, 1);
    }
  }
  return (2 * common) / (A.size + B.size);
}

function closeWords(a: string, b: string): boolean {
  if (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5)) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 3) return false;
  // edit distance <= 1
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function year(item: CslItem | Record<string, any>): number | undefined {
  const y = item.issued?.['date-parts']?.[0]?.[0] ?? String(item.issued?.raw ?? '').match(/\d{4}/)?.[0];
  return y ? Number(y) : undefined;
}

function firstFamily(names: unknown): string {
  const n = (names as CslName[] | undefined)?.[0];
  return norm(n?.family ?? n?.literal ?? '').split(' ').pop() ?? '';
}

function sameValue(a: unknown, b: unknown, key: string): boolean {
  if (key === 'issued') return year({ issued: a }) === year({ issued: b });
  if (key === 'author' || key === 'editor') {
    const x = (a as CslName[] | undefined) ?? [];
    const y = (b as CslName[] | undefined) ?? [];
    return x.length === y.length && x.every((n, i) => norm(n.family ?? n.literal) === norm(y[i]?.family ?? y[i]?.literal));
  }
  if (key === 'page') return norm(a).replace(/ /g, '') === norm(b).replace(/ /g, '');
  return norm(a) === norm(b);
}

function merge(item: CslItem, found: CslItem): { item: CslItem; changed: string[] } {
  const out: CslItem = { ...item };
  const changed: string[] = [];
  for (const k of REPLACE) {
    const v = found[k];
    if (v === undefined || v === null || v === '') continue;
    if (!sameValue(item[k], v, k)) {
      changed.push(LABELS[k] ?? k);
      out[k] = v;
    }
  }
  if (!out.URL && found.URL) out.URL = found.URL;
  if (!out.abstract && found.abstract) out.abstract = found.abstract;
  return { item: out, changed };
}

function allText(item: CslItem): string {
  const names = ((item.author as CslName[] | undefined) ?? []).slice(0, 3).map((n) => n.family ?? n.literal ?? '').join(' ');
  return [item.title, names, item['container-title'], year(item), item.publisher, item.volume, item.page]
    .filter((x) => x !== undefined && x !== '')
    .join(' ');
}

async function findRecord(item: CslItem): Promise<{ found: CslItem; via: string } | { reason: string }> {
  const title = item.title;
  const doi = typeof item.DOI === 'string' ? item.DOI.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim() : '';
  if (doi) {
    try {
      const [rec] = await byDoi(doi);
      // A DOI is a strong identifier: accept it unless the record is clearly a different work.
      const sim = titleSimilarity(title, rec.title);
      const y = year(item);
      const ry = year(rec);
      const sameish = (!!y && !!ry && Math.abs(y - ry) <= 1) || (!!firstFamily(item.author) && titleSimilarity(firstFamily(item.author), firstFamily(rec.author)) > 0);
      if (!title || sim >= 0.5 || (sim >= 0.3 && sameish)) return { found: rec, via: `DOI ${doi}` };
    } catch {
      /* broken DOI: try a search */
    }
  }
  const isbn = typeof item.ISBN === 'string' ? item.ISBN.replace(/[^0-9Xx]/g, '').slice(0, 13) : '';
  if (isbn.length === 10 || isbn.length === 13) {
    try {
      const [rec] = await byIsbn(isbn);
      if (!title || titleSimilarity(title, rec.title) >= 0.5) return { found: { ...rec, ISBN: isbn }, via: `ISBN ${isbn}` };
    } catch {
      /* fall through */
    }
  }
  const query = allText(item);
  if (norm(query).length < 6) return { reason: 'Not enough information to look it up.' };
  let hits: any[];
  try {
    hits = await crossrefSearch(query, 6);
  } catch (e) {
    return { reason: `Crossref couldn't be reached (${(e as Error).message}).` };
  }
  const y = year(item);
  const fam = firstFamily(item.author);
  let best: { hit: any; score: number } | null = null;
  for (const h of hits) {
    const sim = titleSimilarity(title, h.title?.[0]);
    const hy = h.issued?.['date-parts']?.[0]?.[0];
    const yearOk = !!y && !!hy && Math.abs(y - hy) <= 1;
    const authorOk = !!fam && firstFamily(h.author) === fam;
    const containerOk = titleSimilarity(item['container-title'], h['container-title']?.[0]) >= 0.6;
    // Many papers share a title, so a title match alone is only trusted when the entry has nothing else to compare.
    const ok =
      (sim >= 0.9 && (authorOk || yearOk || (!fam && !y))) ||
      (sim >= 0.7 && authorOk && yearOk) ||
      (sim >= 0.5 && authorOk && yearOk && containerOk);
    const score = sim + (yearOk ? 0.1 : 0) + (authorOk ? 0.1 : 0) + (containerOk ? 0.05 : 0);
    if (ok && h.DOI && (!best || score > best.score)) best = { hit: h, score };
  }
  if (!best) return { reason: hits.length ? 'No published record matches this entry closely enough.' : 'Nothing was found for this entry.' };
  try {
    const [rec] = await byDoi(best.hit.DOI);
    return { found: rec, via: `Crossref (DOI ${best.hit.DOI})` };
  } catch (e) {
    return { reason: `A match was found but its record couldn't be read (${(e as Error).message}).` };
  }
}

export async function verifyItem(item: CslItem): Promise<CslItem> {
  const res = await findRecord(item);
  const checkedAt = Date.now();
  if ('reason' in res) {
    return { ...item, _verify: { status: 'unverified', note: res.reason, checkedAt } satisfies VerifyInfo };
  }
  const { item: merged, changed } = merge(item, res.found);
  const info: VerifyInfo = changed.length
    ? { status: 'corrected', note: `Corrected from ${res.via}: ${changed.join(', ')}.`, checkedAt }
    : { status: 'verified', note: `Matches ${res.via}.`, checkedAt };
  return { ...merged, _verify: info };
}

/** Checks all items, a few at a time, reporting progress. */
export async function verifyAll(items: CslItem[], onProgress: (done: number, total: number) => void, concurrency = 2): Promise<CslItem[]> {
  const out = [...items];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await verifyItem(items[i]);
      } catch (e) {
        out[i] = { ...items[i], _verify: { status: 'unverified', note: (e as Error).message, checkedAt: Date.now() } };
      }
      onProgress(++done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}
