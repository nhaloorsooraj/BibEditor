// Wraps Citation.js: parsing and writing bibliography files, and rendering
// formatted bibliographies/citations with citeproc and CSL styles.
import * as core from '@citation-js/core';
// @ts-ignore
import '@citation-js/plugin-bibtex';
// @ts-ignore
import '@citation-js/plugin-ris';
// @ts-ignore
import '@citation-js/plugin-csl';
import type { CslItem, FileFormat } from '../shared/types';
import { CSL_VARIABLES } from './csl-vars';

// Citation.js's bundled typings are narrower than its runtime API, so use it untyped.
const Cite: any = (core as any).Cite;
const plugins: any = (core as any).plugins;
const cslConfig: any = plugins.config.get('@csl');

const DATE_VARS = new Set(['accessed', 'available-date', 'event-date', 'issued', 'original-date', 'submitted']);
const NAME_OR_DATE = new Set([
  'author', 'chair', 'collection-editor', 'compiler', 'composer', 'container-author', 'contributor', 'curator',
  'director', 'editor', 'editorial-director', 'executive-producer', 'guest', 'host', 'illustrator', 'interviewer',
  'narrator', 'organizer', 'original-author', 'performer', 'producer', 'recipient', 'reviewed-author',
  'script-writer', 'series-creator', 'translator',
  'accessed', 'available-date', 'event-date', 'issued', 'original-date', 'submitted',
]);

export function formatForPath(filePath: string, bibFlavor: 'bibtex' | 'biblatex'): FileFormat {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ris')) return 'ris';
  if (lower.endsWith('.json')) return 'csljson';
  return bibFlavor;
}

export const FORMAT_LABELS: Record<FileFormat, string> = {
  bibtex: 'BibTeX',
  biblatex: 'BibLaTeX',
  ris: 'RIS',
  csljson: 'CSL-JSON',
};

let idCounter = 0;
export function newId(): string {
  idCounter++;
  return `item-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Keeps only CSL variables, so service-specific metadata (reference lists, licences...) is dropped. */
export function cleanItem(raw: Record<string, unknown>): CslItem {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null || v === '') continue;
    if (!(k === 'id' || k === 'type' || k === 'citation-key' || CSL_VARIABLES.has(k))) continue;
    if (typeof v === 'object' && !NAME_OR_DATE.has(k)) {
      // e.g. Crossref's ISSN/ISBN arrays: keep the first plain value, drop structured junk.
      const first = Array.isArray(v) ? v.find((x) => typeof x === 'string' || typeof x === 'number') : undefined;
      if (first !== undefined) out[k] = first;
      continue;
    }
    out[k] = v;
  }
  out.type = normalizeType(String(out.type ?? 'document'));
  for (const k of Object.keys(out)) {
    if (NAME_VARS.has(k)) {
      const names = Array.isArray(out[k]) ? (out[k] as Record<string, unknown>[]).map(cleanName).filter((n) => n) : [];
      if (names.length) out[k] = names;
      else delete out[k];
    }
  }
  // Crossref sometimes gives titles as arrays.
  for (const k of ['title', 'container-title', 'container-title-short', 'publisher', 'subtitle']) {
    if (Array.isArray(out[k])) out[k] = (out[k] as unknown[])[0];
  }
  // Publishers put MathML/HTML/JATS markup in titles; keep only the text, e.g. "(In,Ga)N".
  for (const k of ['title', 'container-title', 'container-title-short', 'title-short', 'subtitle', 'collection-title', 'event-title', 'publisher']) {
    if (typeof out[k] === 'string') out[k] = stripTags(out[k] as string);
  }
  if (typeof out.abstract === 'string') out.abstract = stripTags(out.abstract, true);
  out.id = typeof out.id === 'string' && out.id ? out.id : newId();
  return out as CslItem;
}

const NAME_VARS = new Set([...NAME_OR_DATE].filter((k) => !DATE_VARS.has(k)));

const NAME_PARTS = ['family', 'given', 'literal', 'suffix', 'dropping-particle', 'non-dropping-particle'];
function cleanName(n: Record<string, unknown>): Record<string, string> | null {
  if (!n || typeof n !== 'object') return null;
  const out: Record<string, string> = {};
  for (const p of NAME_PARTS) if (typeof n[p] === 'string' && (n[p] as string).trim()) out[p] = (n[p] as string).trim();
  if (!out.family && !out.literal && typeof n.name === 'string') out.literal = n.name;
  return out.family || out.literal || out.given ? out : null;
}

/** Maps Crossref/DataCite work types and old CSL names onto CSL 1.0.2 item types. */
const TYPE_MAP: Record<string, string> = {
  'journal-article': 'article-journal',
  'book-chapter': 'chapter',
  'book-section': 'chapter',
  'book-part': 'chapter',
  'proceedings-article': 'paper-conference',
  'posted-content': 'article',
  dissertation: 'thesis',
  monograph: 'book',
  'edited-book': 'book',
  'reference-book': 'book',
  'book-set': 'book',
  'book-series': 'book',
  'reference-entry': 'entry',
  'journal-issue': 'periodical',
  journal: 'periodical',
  component: 'document',
  other: 'document',
  'peer-review': 'review',
  'report-component': 'report',
  'report-series': 'report',
  'database': 'dataset',
  'proceedings': 'book',
  'grant': 'document',
};
const CSL_TYPES = new Set(['article', 'article-journal', 'article-magazine', 'article-newspaper', 'bill', 'book', 'broadcast', 'chapter', 'classic', 'collection', 'dataset', 'document', 'entry', 'entry-dictionary', 'entry-encyclopedia', 'event', 'figure', 'graphic', 'hearing', 'interview', 'legal_case', 'legislation', 'manuscript', 'map', 'motion_picture', 'musical_score', 'pamphlet', 'paper-conference', 'patent', 'performance', 'periodical', 'personal_communication', 'post', 'post-weblog', 'regulation', 'report', 'review', 'review-book', 'software', 'song', 'speech', 'standard', 'thesis', 'treaty', 'webpage']);
export function normalizeType(t: string): string {
  const v = TYPE_MAP[t] ?? t;
  return CSL_TYPES.has(v) ? v : 'document';
}

export function stripTags(s: string, blockSpaces = false): string {
  let t = s;
  // Markup may arrive escaped ("&lt;mml:math ...&gt;") or as real tags; unescape tags first.
  if (/&lt;\/?[a-z][\w:.-]*/i.test(t)) t = t.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"');
  // MathML <annotation> holds TeX/source duplicates of the formula: drop it entirely.
  t = t.replace(/<(?:mml:)?annotation(?:-xml)?\b[\s\S]*?<\/(?:mml:)?annotation(?:-xml)?>/gi, '');
  // Paragraph-like tags become spaces; inline tags (math, italics, sub/sup) vanish so "(In,Ga)N" stays joined.
  if (blockSpaces) t = t.replace(/<\/?(?:jats:)?(?:p|sec|title|br|div|li)\b[^<>]*>/gi, ' ');
  t = t.replace(/<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*)?\/?>/g, '');
  t = t.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return named[e.toLowerCase()] ?? m;
  });
  return t.replace(/\s+/g, ' ').replace(/\s+([,.;:)])/g, '$1').replace(/\(\s+/g, '(').trim();
}

/** Parses a bibliography file's text into CSL items. */
export function parseFile(text: string, format: FileFormat): CslItem[] {
  const trimmed = text.replace(/^﻿/, '').trim();
  if (!trimmed) return [];
  let data: unknown;
  if (format === 'csljson') {
    data = JSON.parse(trimmed);
    if (!Array.isArray(data)) data = (data as { items?: unknown[] }).items ?? [data];
  } else {
    data = plugins.input.chain(trimmed, { generateGraph: false });
  }
  const items = (data as Record<string, unknown>[]).map((d) => {
    const item = cleanItem(d);
    // Keep the original key as the stable citation key.
    if (!item['citation-key'] && typeof d.id === 'string' && format !== 'csljson') item['citation-key'] = d.id;
    return item;
  });
  ensureUniqueIds(items);
  return items;
}

/** Writes CSL items in the given file format. */
export function serialize(items: CslItem[], format: FileFormat): string {
  if (format === 'csljson') {
    return JSON.stringify(items.map(forExport), null, 2) + '\n';
  }
  if (items.length === 0) return '';
  const exported = items.map((it) => {
    const e = forExport(it);
    // Citation.js uses the id as the BibTeX key / RIS ID when no citation-key is set.
    if (it['citation-key']) e.id = it['citation-key'];
    // BibTeX has no day field; Citation.js would write "month = {jul 31}".
    const parts = (e.issued as { 'date-parts'?: unknown[][] } | undefined)?.['date-parts'];
    if (format === 'bibtex' && parts?.[0] && parts[0].length > 2) e.issued = { 'date-parts': [parts[0].slice(0, 2)] };
    return e;
  });
  const out: string = new Cite(exported).format(format === 'ris' ? 'ris' : format, { format: 'text' });
  return out.replace(/\r?\n/g, '\n').trim() + '\n';
}

function forExport(item: CslItem): Record<string, unknown> {
  const e: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) if (!k.startsWith('_')) e[k] = v;
  return e;
}

function ensureUniqueIds(items: CslItem[]) {
  const seen = new Set<string>();
  for (const it of items) {
    if (!it.id || seen.has(it.id)) it.id = newId();
    seen.add(it.id);
  }
}

/** Builds a key such as "smith2020study" and makes it unique among existing keys. */
export function makeCitationKey(item: CslItem, existing: Iterable<string>): string {
  const taken = new Set(existing);
  const first = item.author?.[0] ?? item.editor?.[0];
  const namePart = (first?.family || first?.literal || 'anon').toString();
  const year = item.issued?.['date-parts']?.[0]?.[0] ?? (item.issued?.raw ? String(item.issued.raw).match(/\d{4}/)?.[0] : '') ?? '';
  const stop = new Set(['a', 'an', 'the', 'on', 'of', 'in', 'and', 'for', 'to', 'with', 'at', 'from', 'by', 'der', 'die', 'das', 'le', 'la', 'les']);
  const word = (item.title ?? '').toString().split(/\s+/).map(clean).find((w) => w && !stop.has(w)) ?? '';
  const base = (clean(namePart) + (year ?? '') + word) || 'ref';
  let key = base;
  let n = 0;
  while (taken.has(key)) key = base + String.fromCharCode(97 + (n++ % 26)) + (n > 26 ? Math.floor(n / 26) : '');
  return key;
}

function clean(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// ---------- Styles and locales ----------

export function hasStyle(id: string): boolean {
  return (cslConfig.styles ?? cslConfig.templates).has(id);
}
export function addStyle(id: string, xml: string) {
  (cslConfig.styles ?? cslConfig.templates).add(id, xml);
}
export function hasLocale(lang: string): boolean {
  return cslConfig.locales.has(lang);
}
export function addLocale(lang: string, xml: string) {
  cslConfig.locales.add(lang, xml);
}

export function renderBibliography(items: CslItem[], style: string, locale: string, format: 'html' | 'text' = 'html'): string {
  if (items.length === 0) return '';
  return new Cite(items.map(forExport)).format('bibliography', { format, template: style, lang: locale });
}

export function renderCitation(items: CslItem[], style: string, locale: string, format: 'html' | 'text' = 'text'): string {
  if (items.length === 0) return '';
  return new Cite(items.map(forExport)).format('citation', { format, template: style, lang: locale });
}
