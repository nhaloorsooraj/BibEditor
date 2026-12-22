// Turns what the user typed (URL, DOI, ISBN, PMID, arXiv ID or a title) into CSL items.
//
// Like ZoteroBib, it first asks a Zotero translation-server (if one is configured),
// which runs Zotero's site translators. When no server is configured or it fails,
// it falls back to open metadata services:
//   DOI    -> doi.org content negotiation (Crossref, DataCite, mEDRA...)
//   arXiv  -> DataCite DOI 10.48550/arXiv.<id>
//   ISBN   -> Open Library, then Google Books
//   PMID   -> NCBI E-utilities (and the article's DOI when it has one)
//   URL    -> the page's embedded metadata (Highwire/citation_*, Dublin Core, Open Graph, JSON-LD)
//   title  -> Crossref and Open Library search, shown as a list to pick from
import type { Choice, CslItem, CslName, LookupResult } from '../shared/types';
import { cleanItem } from './citation';

const UA = 'Bibliographer/0.1 (desktop bibliography app)';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

type Resolver = (key: string) => Promise<CslItem[]>;
const pending = new Map<string, { resolve: Resolver; source: string; created: number }>();

async function fetchT(url: string, init: RequestInit = {}, timeoutMs = 20000): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(init.headers || {}) } });
  } finally {
    clearTimeout(t);
  }
}

// ---------- identifier detection ----------

export type Ident =
  | { type: 'DOI'; value: string }
  | { type: 'ISBN'; value: string }
  | { type: 'PMID'; value: string }
  | { type: 'arXiv'; value: string }
  | { type: 'URL'; value: string }
  | { type: 'title'; value: string };

export function detect(input: string): Ident {
  const q = input.trim();
  const doiUrl = q.match(/^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/\S+)$/i);
  if (doiUrl) return { type: 'DOI', value: decodeURIComponent(doiUrl[1]) };
  const arxivUrl = q.match(/^(?:https?:\/\/)?(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:\.pdf)?(?:[?#].*)?$/i);
  if (arxivUrl) return { type: 'arXiv', value: arxivUrl[1] };
  if (/^https?:\/\//i.test(q) || /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*$/i.test(q) || /^www\.\S+\.[a-z]{2,}$/i.test(q)) {
    return { type: 'URL', value: /^https?:/i.test(q) ? q : 'https://' + q };
  }
  const doi = q.match(/^(?:doi:\s*)?(10\.\d{4,9}\/\S+)$/i);
  if (doi) return { type: 'DOI', value: doi[1].replace(/[.,;]+$/, '') };
  const arxiv = q.match(/^(?:arxiv:\s*)?(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i);
  if (arxiv) return { type: 'arXiv', value: arxiv[1] };
  const isbn = q.replace(/^isbn[:\s]*/i, '').replace(/[\s-]/g, '');
  if (/^(\d{9}[\dXx]|\d{13})$/.test(isbn) && validIsbn(isbn)) return { type: 'ISBN', value: isbn.toUpperCase() };
  const pmid = q.match(/^(?:pmid:\s*)?(\d{1,9})$/i);
  if (pmid) return { type: 'PMID', value: pmid[1] };
  return { type: 'title', value: q };
}

function validIsbn(s: string): boolean {
  if (s.length === 10) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i].toUpperCase() === 'X' ? 10 : +s[i]) * (10 - i);
    return sum % 11 === 0;
  }
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += +s[i] * (i % 2 ? 3 : 1);
  return sum % 10 === 0;
}

// ---------- entry point ----------

/** Zotero's own translation-server, the one zbib.org uses. */
export const ZOTERO_ONLINE_URL = 'https://t0guvf0w17.execute-api.us-east-1.amazonaws.com/Prod';
export const DOCKER_URL = 'http://localhost:1969';

/** Tries each translation-server in order, then the built-in lookups. */
export async function lookup(query: string, servers: { url: string; name: string }[]): Promise<LookupResult> {
  const q = query.trim();
  if (!q) return { kind: 'error', error: 'Type a URL, DOI, ISBN, PMID, arXiv ID or title.' };
  const id = detect(q);
  const errors: string[] = [];

  for (const server of servers) {
    if (!server.url.trim()) continue;
    try {
      const r = await viaTranslationServer(id, server.url.trim().replace(/\/+$/, ''), server.name);
      if (r) return r;
    } catch (e) {
      errors.push(`${server.name}: ${msg(e)}`);
    }
  }

  try {
    const r = await viaFallback(id);
    if (r) return r;
  } catch (e) {
    errors.push(msg(e));
  }
  return { kind: 'error', error: errors.length ? `No result. ${errors.join(' · ')}` : `No result found for “${q}”.` };
}

export async function choose(token: string, key: string): Promise<LookupResult> {
  const p = pending.get(token);
  if (!p) return { kind: 'error', error: 'That search has expired; please search again.' };
  try {
    const items = await p.resolve(key);
    if (!items.length) return { kind: 'error', error: 'No metadata could be retrieved for that result.' };
    return { kind: 'items', items, source: p.source };
  } catch (e) {
    return { kind: 'error', error: msg(e) };
  }
}

function offer(choices: Choice[], resolve: Resolver, source: string): LookupResult {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.created > 30 * 60_000) pending.delete(k);
  const token = Math.random().toString(36).slice(2);
  pending.set(token, { resolve, source, created: now });
  return { kind: 'choices', token, choices, source };
}

function msg(e: unknown): string {
  if (e instanceof Error) return e.name === 'AbortError' ? 'timed out' : e.message;
  return String(e);
}

// ---------- Zotero translation-server ----------

async function viaTranslationServer(id: Ident, base: string, source = 'Zotero translation-server'): Promise<LookupResult | null> {
  if (id.type === 'URL') {
    const r = await fetchT(`${base}/web`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: id.value }, 60000);
    if (r.status === 300) {
      const data = (await r.json()) as { items: Record<string, string | { title?: string }> };
      const choices = Object.entries(data.items).map(([key, v]) => ({ key, label: typeof v === 'string' ? v : v.title ?? key }));
      return offer(
        choices,
        async (key) => {
          const r2 = await fetchT(
            `${base}/web`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...data, items: { [key]: data.items[key] } }) },
            60000,
          );
          if (!r2.ok) throw new Error(`translation-server returned ${r2.status}`);
          return exportCsl(base, await r2.json());
        },
        source,
      );
    }
    if (r.status === 501 || r.status === 400 || r.status === 404) return null; // no translator; try fallbacks
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const items = await exportCsl(base, await r.json());
    return items.length ? { kind: 'items', items: withAccessed(items, id.value), source } : null;
  }

  if (id.type === 'title') return null; // translation-server /search only takes identifiers
  const ident = id.type === 'arXiv' ? `arXiv:${id.value}` : id.value;
  const r = await fetchT(`${base}/search`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: ident }, 30000);
  if (r.status === 300) {
    const data = (await r.json()) as Record<string, { title?: string; [k: string]: unknown }>;
    const entries = Object.entries(data);
    if (entries.length && typeof entries[0][1] === 'object' && entries[0][1].itemType) {
      return offer(
        entries.map(([key, v]) => ({ key, label: describeZotero(v) })),
        async (key) => exportCsl(base, [data[key]]),
        source,
      );
    }
    return null;
  }
  if (r.status === 501 || r.status === 400 || r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const items = await exportCsl(base, await r.json());
  return items.length ? { kind: 'items', items, source } : null;
}

function describeZotero(v: Record<string, unknown>): string {
  const creators = (v.creators as { lastName?: string; name?: string }[] | undefined) ?? [];
  const who = creators[0] ? creators[0].lastName ?? creators[0].name ?? '' : '';
  const year = String(v.date ?? '').match(/\d{4}/)?.[0] ?? '';
  return [v.title, who && `${who}${creators.length > 1 ? ' et al.' : ''}`, year].filter(Boolean).join(' — ');
}

async function exportCsl(base: string, zoteroItems: unknown): Promise<CslItem[]> {
  const r = await fetchT(`${base}/export?format=csljson`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(zoteroItems),
  });
  if (!r.ok) throw new Error(`export failed (HTTP ${r.status})`);
  const data = (await r.json()) as Record<string, unknown>[];
  return data.map((d) => cleanItem({ ...d, id: undefined }));
}

// ---------- fallbacks ----------

async function viaFallback(id: Ident): Promise<LookupResult | null> {
  switch (id.type) {
    case 'DOI':
      return items(await byDoi(id.value), 'doi.org');
    case 'arXiv':
      return items(await byDoi(`10.48550/arXiv.${id.value.replace(/v\d+$/, '')}`), 'arXiv (DataCite)');
    case 'ISBN':
      return items(await byIsbn(id.value), 'Open Library / Google Books');
    case 'PMID':
      return items(await byPmid(id.value), 'PubMed');
    case 'URL':
      return items(await byUrl(id.value), 'page metadata');
    case 'title':
      return byTitle(id.value);
  }
}

function items(list: CslItem[], source: string): LookupResult | null {
  return list.length ? { kind: 'items', items: list, source } : null;
}

export async function byDoi(doi: string): Promise<CslItem[]> {
  const r = await fetchT(`https://doi.org/${doi.split('/').map(encodeURIComponent).join('/').replace(/%2F/g, '/')}`, {
    headers: { Accept: 'application/vnd.citationstyles.csl+json' },
    redirect: 'follow',
  });
  if (r.status === 404) throw new Error(`DOI ${doi} was not found`);
  if (!r.ok) throw new Error(`doi.org returned HTTP ${r.status}`);
  const text = await r.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('The DOI registry did not return citation data for this DOI');
  }
  const item = cleanItem({ ...data, id: undefined });
  if (!item.DOI) item.DOI = doi;
  if (typeof item.URL === 'string' && /^https?:\/\/(dx\.)?doi\.org\//i.test(item.URL)) delete item.URL;
  return [item];
}

export async function byIsbn(isbn: string): Promise<CslItem[]> {
  try {
    const r = await fetchT(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
    if (r.ok) {
      const data = (await r.json()) as Record<string, any>;
      const b = data[`ISBN:${isbn}`];
      if (b) {
        return [
          cleanItem({
            type: 'book',
            title: b.subtitle ? `${b.title}: ${b.subtitle}` : b.title,
            author: (b.authors ?? []).map((a: { name: string }) => parseName(a.name)),
            publisher: b.publishers?.[0]?.name,
            'publisher-place': b.publish_places?.[0]?.name,
            issued: dateFrom(b.publish_date),
            'number-of-pages': b.number_of_pages,
            ISBN: isbn,
          }),
        ];
      }
    }
  } catch {
    /* try Google Books */
  }
  const r = await fetchT(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`);
  if (!r.ok) throw new Error(`Book lookup failed (HTTP ${r.status})`);
  const data = (await r.json()) as { items?: { volumeInfo: any }[] };
  const v = data.items?.[0]?.volumeInfo;
  if (!v) throw new Error(`No book found for ISBN ${isbn}`);
  return [
    cleanItem({
      type: 'book',
      title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
      author: (v.authors ?? []).map(parseName),
      publisher: v.publisher,
      issued: dateFrom(v.publishedDate),
      'number-of-pages': v.pageCount,
      language: v.language,
      ISBN: isbn,
    }),
  ];
}

async function byPmid(pmid: string): Promise<CslItem[]> {
  const r = await fetchT(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${pmid}`);
  if (!r.ok) throw new Error(`PubMed returned HTTP ${r.status}`);
  const data = (await r.json()) as { result?: Record<string, any> };
  const s = data.result?.[pmid];
  if (!s || s.error) throw new Error(`PMID ${pmid} was not found`);
  const doi = (s.articleids ?? []).find((a: { idtype: string }) => a.idtype === 'doi')?.value;
  if (doi) {
    try {
      const [item] = await byDoi(doi);
      item.PMID = pmid;
      return [item];
    } catch {
      /* use PubMed's own data */
    }
  }
  return [
    cleanItem({
      type: 'article-journal',
      title: s.title?.replace(/\.$/, ''),
      author: (s.authors ?? []).filter((a: any) => a.authtype === 'Author').map((a: { name: string }) => {
        const m = a.name.match(/^(.*\S)\s+([A-Z]+)$/);
        return m ? { family: m[1], given: m[2].split('').join('. ') + '.' } : { literal: a.name };
      }),
      'container-title': s.fulljournalname || s.source,
      'container-title-short': s.source,
      volume: s.volume,
      issue: s.issue,
      page: s.pages,
      issued: dateFrom(s.pubdate),
      ISSN: s.issn || s.essn,
      PMID: pmid,
      DOI: doi,
    }),
  ];
}

async function byTitle(q: string): Promise<LookupResult | null> {
  const choices: Choice[] = [];
  const [cr, ol] = await Promise.allSettled([
    fetchT(`https://api.crossref.org/works?rows=8&query.bibliographic=${encodeURIComponent(q)}&select=DOI,title,author,issued,container-title,type`).then((r) =>
      r.ok ? r.json() : null,
    ),
    fetchT(`https://openlibrary.org/search.json?limit=4&fields=title,author_name,first_publish_year,isbn&q=${encodeURIComponent(q)}`).then((r) =>
      r.ok ? r.json() : null,
    ),
  ]);
  if (cr.status === 'fulfilled' && cr.value) {
    for (const w of (cr.value as any).message?.items ?? []) {
      const who = w.author?.[0]?.family ?? w.author?.[0]?.name;
      const year = w.issued?.['date-parts']?.[0]?.[0];
      const label = [
        w.title?.[0],
        who && `${who}${w.author.length > 1 ? ' et al.' : ''}`,
        year,
        w['container-title']?.[0],
      ]
        .filter(Boolean)
        .join(' — ');
      if (w.DOI && w.title?.[0]) choices.push({ key: `doi:${w.DOI}`, label });
    }
  }
  if (ol.status === 'fulfilled' && ol.value) {
    for (const b of (ol.value as any).docs ?? []) {
      const isbn = (b.isbn ?? []).find((i: string) => i.length === 13) ?? b.isbn?.[0];
      if (!isbn) continue;
      const label = [b.title, b.author_name?.[0], b.first_publish_year, 'book'].filter(Boolean).join(' — ');
      choices.push({ key: `isbn:${isbn}`, label });
    }
  }
  if (!choices.length) return null;
  return offer(
    choices,
    async (key) => (key.startsWith('doi:') ? byDoi(key.slice(4)) : byIsbn(key.slice(5))),
    'Crossref / Open Library search',
  );
}

// ---------- web page metadata ----------

async function byUrl(url: string): Promise<CslItem[]> {
  let r = await fetchT(url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, redirect: 'follow' });
  // Some sites (e.g. Wikipedia) refuse disguised clients but accept an honest one.
  if (r.status === 403 || r.status === 429) r = await fetchT(url, { headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`The page returned HTTP ${r.status}`);
  const finalUrl = r.url || url;
  const ctype = r.headers.get('content-type') ?? '';
  if (!/html|xml/i.test(ctype)) {
    const name = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || finalUrl);
    return [cleanItem({ type: /pdf/i.test(ctype) ? 'document' : 'webpage', title: name, URL: finalUrl, accessed: today() })];
  }
  const html = (await r.text()).slice(0, 2_000_000);
  return [await fromHtml(html, finalUrl)];
}

async function fromHtml(html: string, url: string): Promise<CslItem> {
  const meta = readMeta(html);
  const get = (...names: string[]) => {
    for (const n of names) {
      const v = meta.get(n.toLowerCase());
      if (v?.length) return v[0];
    }
    return undefined;
  };
  const getAll = (...names: string[]) => {
    for (const n of names) {
      const v = meta.get(n.toLowerCase());
      if (v?.length) return v;
    }
    return [];
  };

  // A DOI in the page's citation metadata gives the best data.
  const doi = get('citation_doi', 'dc.identifier.doi', 'prism.doi', 'bepress_citation_doi');
  const doiMatch = doi?.match(/10\.\d{4,9}\/\S+/) ?? get('dc.identifier')?.match(/^(?:doi:)?(10\.\d{4,9}\/\S+)$/i);
  if (doiMatch) {
    try {
      const [item] = await byDoi(doiMatch[doiMatch.length > 1 ? 1 : 0] ?? doiMatch[0]);
      item.URL = url;
      item.accessed = today();
      return item;
    } catch {
      /* fall through to page metadata */
    }
  }

  const ld = readJsonLd(html);
  const hostLabel = new URL(url).hostname.replace(/^www\./, '').split('.').slice(-2, -1)[0] ?? '';
  const hostSite = /wikipedia\.org$/.test(new URL(url).hostname) ? 'Wikipedia' : undefined;
  const siteName = get('og:site_name', 'application-name') ?? hostSite ?? ld?.publisher;
  const title =
    get('citation_title', 'dc.title', 'eprints.title', 'prism.title') ??
    stripSiteSuffix(stripSiteSuffix(get('og:title', 'twitter:title') ?? ld?.headline ?? ld?.name ?? htmlTitle(html), siteName), hostLabel);
  let authors = getAll('citation_author', 'dc.creator', 'eprints.creators_name', 'bepress_citation_author').map(parseName);
  if (!authors.length && ld?.authors.length) authors = ld.authors.map((a) => (a.org ? { literal: a.name } : parseName(a.name)));
  if (!authors.length) {
    const a = get('author', 'article:author', 'parsely-author', 'sailthru.author');
    if (a && !/^https?:/i.test(a)) authors = a.split(/\s*(?:,|;| and )\s*(?=[A-Z])/).map(parseName);
  }
  const date =
    get('citation_publication_date', 'citation_date', 'citation_online_date', 'dc.date', 'dc.date.issued', 'prism.publicationdate', 'eprints.date') ??
    ld?.datePublished ??
    get('article:published_time', 'og:published_time', 'date', 'pubdate', 'publish-date');
  const journal = get('citation_journal_title', 'prism.publicationname', 'dc.source', 'bepress_citation_journal_title');
  const conference = get('citation_conference_title', 'citation_conference');
  const bookTitle = get('citation_inbook_title', 'citation_book_title');
  const isbn = get('citation_isbn');
  const site = siteName;
  const host = new URL(url).hostname;
  const thesis = get('citation_dissertation_institution');
  const report = get('citation_technical_report_institution');

  let type = 'webpage';
  if (journal) type = 'article-journal';
  else if (conference) type = 'paper-conference';
  else if (bookTitle) type = 'chapter';
  else if (thesis) type = 'thesis';
  else if (report) type = 'report';
  else if (isbn) type = 'book';
  else if (ld?.type && /NewsArticle|ReportageNewsArticle/i.test(ld.type)) type = 'article-newspaper';
  else if (ld?.type && /BlogPosting/i.test(ld.type)) type = 'post-weblog';
  else if (/(^|\.)wikipedia\.org$/.test(host)) type = 'entry-encyclopedia';

  const first = get('citation_firstpage');
  const last = get('citation_lastpage');
  return cleanItem({
    type,
    title,
    author: authors,
    issued: date ? dateFrom(date) : undefined,
    'container-title': journal ?? conference ?? bookTitle ?? (type !== 'webpage' || site ? site : undefined),
    volume: get('citation_volume', 'prism.volume'),
    issue: get('citation_issue', 'prism.number'),
    page: first ? (last ? `${first}-${last}` : first) : undefined,
    publisher: get('citation_publisher', 'dc.publisher') ?? thesis ?? report,
    ISSN: get('citation_issn', 'prism.issn'),
    ISBN: isbn,
    language: get('citation_language', 'dc.language', 'og:locale'),
    abstract: get('citation_abstract', 'dc.description', 'description', 'og:description'),
    URL: url,
    accessed: today(),
  });
}

function readMeta(html: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = readAttrs(tag);
    const name = (attrs.name ?? attrs.property ?? attrs.itemprop)?.toLowerCase();
    const content = attrs.content;
    if (!name || content === undefined) continue;
    const v = decodeEntities(content).trim();
    if (!v) continue;
    map.set(name, [...(map.get(name) ?? []), v]);
  }
  return map;
}

function readAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag))) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}

function htmlTitle(html: string): string | undefined {
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return t ? decodeEntities(t).replace(/\s+/g, ' ').trim() : undefined;
}

interface LdInfo {
  type?: string;
  headline?: string;
  name?: string;
  authors: { name: string; org: boolean }[];
  datePublished?: string;
  publisher?: string;
}

function readJsonLd(html: string): LdInfo | null {
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) ?? [];
  const nodes: any[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    nodes.push(n);
    if (n['@graph']) walk(n['@graph']);
  };
  for (const b of blocks) {
    try {
      walk(JSON.parse(b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '')));
    } catch {
      /* ignore broken JSON-LD */
    }
  }
  const art = nodes.find((n) => /Article|BlogPosting|Report|ScholarlyArticle|WebPage/i.test(String(n['@type'] ?? '')) && (n.headline || n.name));
  if (!art) return null;
  const authorsRaw = Array.isArray(art.author) ? art.author : art.author ? [art.author] : [];
  return {
    type: String(art['@type']),
    headline: art.headline,
    name: art.name,
    authors: authorsRaw
      .map((a: any) => (typeof a === 'string' ? { name: a, org: false } : { name: a?.name, org: /Organization/i.test(String(a?.['@type'] ?? '')) }))
      .filter((a: { name: unknown }) => typeof a.name === 'string' && a.name.trim()),
    datePublished: art.datePublished,
    publisher: typeof art.publisher === 'string' ? art.publisher : art.publisher?.name,
  };
}

function stripSiteSuffix(title: string | undefined, site: string | undefined): string | undefined {
  if (!title) return title;
  let t = title.trim();
  if (site) {
    const esc = site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`\\s*[-–—|:·]\\s*${esc}\\s*$`, 'i'), '').replace(new RegExp(`^${esc}\\s*[-–—|:·]\\s*`, 'i'), '');
  }
  return t || title;
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return named[e.toLowerCase()] ?? m;
  });
}

// ---------- helpers ----------

export function parseName(raw: string): CslName {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.includes(',')) {
    const [family, given] = s.split(/,\s*/, 2);
    return given ? { family, given } : { literal: family };
  }
  const parts = s.split(' ');
  if (parts.length === 1 || /\b(inc|ltd|llc|university|institute|association|society|organization|press|team|staff|news|agency)\b/i.test(s)) {
    return { literal: s };
  }
  // Keep particles such as "van der" with the family name.
  let i = parts.length - 1;
  while (i > 1 && /^(van|von|der|den|de|da|del|di|la|le|du|ten|ter)$/i.test(parts[i - 1])) i--;
  return { given: parts.slice(0, i).join(' '), family: parts.slice(i).join(' ') };
}

export function dateFrom(s: unknown): { 'date-parts': number[][] } | { raw: string } | undefined {
  if (typeof s === 'number') return { 'date-parts': [[s]] };
  if (typeof s !== 'string' || !s.trim()) return undefined;
  const t = s.trim();
  const iso = t.match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?/);
  if (iso) return { 'date-parts': [[+iso[1], ...(iso[2] ? [+iso[2]] : []), ...(iso[3] ? [+iso[3]] : [])]] };
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const year = t.match(/\b(1[5-9]\d\d|20\d\d)\b/)?.[1];
  if (!year) return { raw: t };
  const mi = months.findIndex((m) => new RegExp(`\\b${m}`, 'i').test(t));
  const day = mi >= 0 ? t.match(/\b(\d{1,2})\b/)?.[1] : undefined;
  return { 'date-parts': [[+year, ...(mi >= 0 ? [mi + 1] : []), ...(mi >= 0 && day ? [+day] : [])]] };
}

function today() {
  const d = new Date();
  return { 'date-parts': [[d.getFullYear(), d.getMonth() + 1, d.getDate()]] };
}

function withAccessed(items: CslItem[], url: string): CslItem[] {
  return items.map((i) => ({ ...i, URL: i.URL ?? url, accessed: i.accessed ?? today() }));
}

/** Checks that a translation-server answers at the given base URL. */
export async function testServer(base: string, name?: string): Promise<{ ok: boolean; message: string }> {
  const url = base.trim().replace(/\/+$/, '');
  const label = name ?? url;
  if (!url) return { ok: false, message: 'No server URL set; built-in lookups will be used.' };
  try {
    const r = await fetchT(`${url}/search`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '10.1038/nature12373' }, 15000);
    if (r.ok) return { ok: true, message: `Connected: ${label} answered a test lookup.` };
    return { ok: false, message: `${label} answered with HTTP ${r.status}.` };
  } catch (e) {
    return { ok: false, message: `Could not reach ${label}: ${msg(e)}` };
  }
}

/** Crossref bibliographic search, used to check citations. */
export async function crossrefSearch(query: string, rows = 5): Promise<any[]> {
  const url = `https://api.crossref.org/works?rows=${rows}&query.bibliographic=${encodeURIComponent(query.slice(0, 600))}&select=DOI,title,author,issued,container-title,type,score`;
  let r = await fetchT(url);
  // Crossref rate-limits bursts: wait and retry a few times.
  for (let attempt = 0; r.status === 429 && attempt < 4; attempt++) {
    const wait = Number(r.headers.get('retry-after')) * 1000 || 1000 * 2 ** attempt;
    await new Promise((res) => setTimeout(res, Math.min(wait, 10000)));
    r = await fetchT(url);
  }
  if (!r.ok) throw new Error(`Crossref returned HTTP ${r.status}`);
  return ((await r.json()) as any).message?.items ?? [];
}
