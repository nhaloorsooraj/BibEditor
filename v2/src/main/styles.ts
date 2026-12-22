// Fetches CSL styles from the Zotero Style Repository (the same source ZoteroBib uses)
// and CSL locales from GitHub, caching both on disk so they work offline afterwards.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { StyleInfo } from '../shared/types';
import { addLocale, addStyle, hasLocale, hasStyle } from './citation';

/** Styles offered at the top of the picker (ZoteroBib's core list plus a few common ones). */
export const CORE_STYLES: StyleInfo[] = [
  { id: 'apa', title: 'American Psychological Association 7th edition' },
  { id: 'modern-language-association', title: 'Modern Language Association 9th edition' },
  { id: 'chicago-author-date', title: 'Chicago Manual of Style 18th edition (author-date)' },
  { id: 'chicago-notes-bibliography', title: 'Chicago Manual of Style 18th edition (notes and bibliography)' },
  { id: 'harvard-cite-them-right', title: 'Cite Them Right 12th edition - Harvard' },
  { id: 'ieee', title: 'IEEE' },
  { id: 'american-medical-association', title: 'American Medical Association 11th edition' },
  { id: 'nature', title: 'Nature' },
  { id: 'vancouver', title: 'Vancouver' },
  { id: 'american-chemical-society', title: 'American Chemical Society' },
  { id: 'american-sociological-association', title: 'American Sociological Association 6th/7th edition' },
  { id: 'american-political-science-association', title: 'American Political Science Association' },
  { id: 'elsevier-harvard', title: 'Elsevier - Harvard (with titles)' },
  { id: 'springer-basic-author-date', title: 'Springer - Basic (author-date)' },
  { id: 'turabian-author-date', title: 'Turabian 9th edition (author-date)' },
];

export const LOCALES = ['en-US', 'en-GB', 'de-DE', 'fr-FR', 'es-ES', 'it-IT', 'pt-BR', 'pt-PT', 'nl-NL', 'sv-SE', 'da-DK', 'nb-NO', 'fi-FI', 'pl-PL', 'cs-CZ', 'ru-RU', 'uk-UA', 'tr-TR', 'ja-JP', 'zh-CN', 'zh-TW', 'ko-KR', 'ar', 'he-IL', 'el-GR', 'hu-HU', 'ro-RO'];

export class StyleStore {
  private dir: string;
  private allStyles: StyleInfo[] | null = null;

  constructor(userData: string) {
    this.dir = path.join(userData, 'csl');
  }

  async list(): Promise<StyleInfo[]> {
    if (!this.allStyles) {
      const cacheFile = path.join(this.dir, 'styles.json');
      let raw: unknown = null;
      try {
        const stat = await fs.stat(cacheFile);
        if (Date.now() - stat.mtimeMs < 14 * 86400_000) raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
      } catch {
        /* not cached yet */
      }
      if (!raw) {
        try {
          const r = await fetch('https://www.zotero.org/styles-files/styles.json');
          if (r.ok) {
            raw = await r.json();
            await fs.mkdir(this.dir, { recursive: true });
            await fs.writeFile(cacheFile, JSON.stringify(raw));
          }
        } catch {
          try {
            raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
          } catch {
            /* offline and no cache */
          }
        }
      }
      const repo: StyleInfo[] = Array.isArray(raw)
        ? (raw as { name?: string; id?: string; title?: string }[])
            .map((s) => ({ id: s.name ?? (s.id ?? '').replace(/^https?:\/\/www\.zotero\.org\/styles\//, ''), title: s.title ?? s.name ?? '' }))
            .filter((s) => s.id && s.title)
        : [];
      const core = new Set(CORE_STYLES.map((s) => s.id));
      const titles = new Map(repo.map((s) => [s.id, s.title]));
      // Use the repository's current titles for the core styles (editions change over time).
      this.allStyles = [...CORE_STYLES.map((s) => ({ ...s, title: titles.get(s.id) ?? s.title })), ...repo.filter((s) => !core.has(s.id)).sort((a, b) => a.title.localeCompare(b.title))];
      if (!repo.length) this.allStyles = null; // retry next time
      return this.allStyles ?? CORE_STYLES;
    }
    return this.allStyles;
  }

  /** Makes sure a style is registered with Citation.js, downloading it if needed. */
  async ensureStyle(id: string): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(id)) throw new Error(`“${id}” is not a valid style ID`);
    if (hasStyle(id)) return;
    const file = path.join(this.dir, 'styles', `${id}.csl`);
    let xml: string | null = null;
    try {
      xml = await fs.readFile(file, 'utf8');
    } catch {
      xml = await this.download(id);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, xml);
    }
    addStyle(id, xml);
  }

  private async download(id: string, depth = 0): Promise<string> {
    const r = await fetch(`https://www.zotero.org/styles/${id}`);
    if (r.status === 404) throw new Error(`Style “${id}” was not found in the Zotero Style Repository`);
    if (!r.ok) throw new Error(`Could not download style “${id}” (HTTP ${r.status})`);
    const xml = await r.text();
    if (!xml.includes('<style')) throw new Error(`The download for “${id}” is not a CSL style`);
    // Dependent styles only point at a parent; use the parent's formatting rules.
    const parent = xml.match(/<link[^>]+href="https?:\/\/www\.zotero\.org\/styles\/([^"]+)"[^>]+rel="independent-parent"/)?.[1]
      ?? xml.match(/<link[^>]+rel="independent-parent"[^>]+href="https?:\/\/www\.zotero\.org\/styles\/([^"]+)"/)?.[1];
    if (parent && depth < 2) return this.download(parent, depth + 1);
    return xml;
  }

  async ensureLocale(lang: string): Promise<void> {
    if (hasLocale(lang)) return;
    if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(lang)) throw new Error(`“${lang}” is not a valid locale`);
    const file = path.join(this.dir, 'locales', `${lang}.xml`);
    let xml: string;
    try {
      xml = await fs.readFile(file, 'utf8');
    } catch {
      const r = await fetch(`https://raw.githubusercontent.com/citation-style-language/locales/master/locales-${lang}.xml`);
      if (!r.ok) throw new Error(`Could not download locale ${lang} (HTTP ${r.status})`);
      xml = await r.text();
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, xml);
    }
    addLocale(lang, xml);
  }
}
