// Renderer: the bibliography view, citation search, item editor and dialogs.
import type { Api, VerifyInfo, CslDate, CslItem, CslName, DocState, LookupResult, SaveStatus, Settings, StyleInfo } from '../shared/types';

declare global {
  interface Window {
    api: Api & { locales(): Promise<string[]> };
  }
}
const api = window.api;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let items: CslItem[] = [];
let settings: Settings;
let styleList: StyleInfo[] = [];
let renderSeq = 0;
let highlightId: string | null = null;

// ---------------- item types and fields ----------------

const TYPES: [string, string][] = [
  ['article-journal', 'Journal Article'],
  ['book', 'Book'],
  ['chapter', 'Book Section'],
  ['paper-conference', 'Conference Paper'],
  ['article-magazine', 'Magazine Article'],
  ['article-newspaper', 'Newspaper Article'],
  ['webpage', 'Web Page'],
  ['post-weblog', 'Blog Post'],
  ['report', 'Report'],
  ['thesis', 'Thesis'],
  ['article', 'Preprint'],
  ['dataset', 'Dataset'],
  ['software', 'Software'],
  ['manuscript', 'Manuscript'],
  ['entry-encyclopedia', 'Encyclopedia Article'],
  ['entry-dictionary', 'Dictionary Entry'],
  ['patent', 'Patent'],
  ['legal_case', 'Case'],
  ['legislation', 'Statute'],
  ['motion_picture', 'Film'],
  ['broadcast', 'Broadcast'],
  ['song', 'Audio Recording'],
  ['interview', 'Interview'],
  ['speech', 'Presentation'],
  ['map', 'Map'],
  ['graphic', 'Artwork'],
  ['personal_communication', 'Letter / Email'],
  ['document', 'Document'],
];

type Kind = 'text' | 'long' | 'date';
const FIELDS: Record<string, { label: string; kind?: Kind; wide?: boolean }> = {
  title: { label: 'Title', wide: true },
  'container-title': { label: 'Publication', wide: true },
  'collection-title': { label: 'Series' },
  'collection-number': { label: 'Series number' },
  issued: { label: 'Date', kind: 'date' },
  volume: { label: 'Volume' },
  issue: { label: 'Issue' },
  page: { label: 'Pages' },
  edition: { label: 'Edition' },
  'number-of-pages': { label: '# of pages' },
  'number-of-volumes': { label: '# of volumes' },
  publisher: { label: 'Publisher' },
  'publisher-place': { label: 'Place' },
  genre: { label: 'Genre / type' },
  number: { label: 'Number' },
  event: { label: 'Conference / event' },
  'event-place': { label: 'Event place' },
  medium: { label: 'Medium / format' },
  version: { label: 'Version' },
  DOI: { label: 'DOI' },
  ISBN: { label: 'ISBN' },
  ISSN: { label: 'ISSN' },
  PMID: { label: 'PMID' },
  URL: { label: 'URL', wide: true },
  accessed: { label: 'Accessed', kind: 'date' },
  archive: { label: 'Archive' },
  archive_location: { label: 'Archive location' },
  'call-number': { label: 'Call number' },
  language: { label: 'Language' },
  'title-short': { label: 'Short title' },
  'container-title-short': { label: 'Journal abbreviation' },
  source: { label: 'Library catalog / source' },
  abstract: { label: 'Abstract', kind: 'long', wide: true },
  note: { label: 'Extra / note', kind: 'long', wide: true },
};

const CONTAINER_LABEL: Record<string, string> = {
  'article-journal': 'Journal',
  'article-magazine': 'Magazine',
  'article-newspaper': 'Newspaper',
  chapter: 'Book title',
  'paper-conference': 'Proceedings title',
  webpage: 'Website',
  'post-weblog': 'Blog',
  'entry-encyclopedia': 'Encyclopedia',
  'entry-dictionary': 'Dictionary',
  broadcast: 'Program',
  article: 'Repository',
};

const COMMON_TAIL = ['URL', 'accessed', 'language', 'note'];
const TYPE_FIELDS: Record<string, string[]> = {
  'article-journal': ['title', 'container-title', 'issued', 'volume', 'issue', 'page', 'DOI', 'ISSN', 'container-title-short', ...COMMON_TAIL],
  book: ['title', 'issued', 'edition', 'publisher', 'publisher-place', 'collection-title', 'number-of-pages', 'ISBN', 'DOI', ...COMMON_TAIL],
  chapter: ['title', 'container-title', 'issued', 'edition', 'page', 'publisher', 'publisher-place', 'collection-title', 'ISBN', 'DOI', ...COMMON_TAIL],
  'paper-conference': ['title', 'container-title', 'event', 'event-place', 'issued', 'page', 'publisher', 'publisher-place', 'DOI', 'ISBN', ...COMMON_TAIL],
  'article-magazine': ['title', 'container-title', 'issued', 'volume', 'issue', 'page', 'ISSN', ...COMMON_TAIL],
  'article-newspaper': ['title', 'container-title', 'issued', 'section', 'page', 'publisher-place', ...COMMON_TAIL],
  webpage: ['title', 'container-title', 'issued', 'genre', ...COMMON_TAIL],
  'post-weblog': ['title', 'container-title', 'issued', ...COMMON_TAIL],
  report: ['title', 'number', 'genre', 'collection-title', 'publisher', 'publisher-place', 'issued', 'page', 'DOI', ...COMMON_TAIL],
  thesis: ['title', 'genre', 'publisher', 'publisher-place', 'issued', 'number-of-pages', 'DOI', ...COMMON_TAIL],
  article: ['title', 'container-title', 'number', 'issued', 'DOI', ...COMMON_TAIL],
  dataset: ['title', 'container-title', 'version', 'publisher', 'issued', 'DOI', ...COMMON_TAIL],
  software: ['title', 'version', 'publisher', 'publisher-place', 'issued', 'DOI', ...COMMON_TAIL],
};
const DEFAULT_FIELDS = ['title', 'container-title', 'issued', 'publisher', 'publisher-place', 'volume', 'issue', 'page', 'number', 'genre', 'DOI', 'ISBN', ...COMMON_TAIL];

const ROLES: [string, string][] = [
  ['author', 'Author'],
  ['editor', 'Editor'],
  ['translator', 'Translator'],
  ['container-author', 'Book author'],
  ['collection-editor', 'Series editor'],
  ['director', 'Director'],
  ['interviewer', 'Interviewer'],
  ['recipient', 'Recipient'],
  ['contributor', 'Contributor'],
];

// ---------------- helpers ----------------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function dateToText(d: CslDate | undefined): string {
  if (!d) return '';
  const p = d['date-parts']?.[0];
  if (p && p.length) return p.map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, '0'))).join('-');
  return String(d.raw ?? d.literal ?? '');
}

function textToDate(s: string): CslDate | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const m = t.match(/^(-?\d{1,4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?$/);
  if (m) return { 'date-parts': [[+m[1], ...(m[2] ? [+m[2]] : []), ...(m[3] ? [+m[3]] : [])]] };
  const parsed = Date.parse(t);
  if (!isNaN(parsed) && /\d{4}/.test(t)) {
    const d = new Date(parsed);
    const hasDay = /\b\d{1,2}\b/.test(t.replace(/\d{4}/, ''));
    return { 'date-parts': [[d.getFullYear(), d.getMonth() + 1, ...(hasDay ? [d.getDate()] : [])]] };
  }
  return { raw: t };
}

function toast(html: string, actions: { label: string; run: () => void }[] = [], ms = 6000) {
  const el = $('toast');
  el.innerHTML = `<span>${html}</span>`;
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = 'link';
    b.textContent = a.label;
    b.onclick = () => {
      el.hidden = true;
      a.run();
    };
    el.appendChild(b);
  }
  el.hidden = false;
  clearTimeout((toast as any).t);
  (toast as any).t = setTimeout(() => (el.hidden = true), ms);
}

function existingKeys(except?: string): string[] {
  return items.filter((i) => i.id !== except).map((i) => i['citation-key']).filter((k): k is string => !!k);
}

// ---------------- state changes ----------------

async function commit(next: CslItem[]) {
  items = next;
  await api.setItems(items);
  await renderBibliography();
}

async function renderBibliography() {
  const seq = ++renderSeq;
  const bib = $('bibliography');
  $('empty').hidden = items.length > 0;
  if (!items.length) {
    bib.innerHTML = '';
    $('style-error').hidden = true;
    return;
  }
  const r = await api.render(items);
  if (seq !== renderSeq) return; // a newer render started
  const err = $('style-error');
  err.hidden = !r.error;
  err.textContent = r.error ? `${r.error}${r.style !== settings.style ? ' Showing APA instead.' : ''}` : '';

  const parsed = new DOMParser().parseFromString(r.html, 'text/html');
  const entries = Array.from(parsed.querySelectorAll<HTMLElement>('.csl-entry'));
  bib.innerHTML = '';
  const shown = new Set<string>();
  for (const entry of entries) {
    const id = entry.getAttribute('data-csl-entry-id');
    const item = items.find((i) => i.id === id);
    if (!item) continue;
    shown.add(item.id);
    bib.appendChild(entryRow(item, entry.innerHTML));
  }
  // Styles without a bibliography section (rare) still list every item.
  for (const item of items) {
    if (!shown.has(item.id)) bib.appendChild(entryRow(item, esc(String(item.title ?? '(untitled)'))));
  }
  if (highlightId) {
    const row = bib.querySelector<HTMLElement>(`[data-id="${CSS.escape(highlightId)}"]`);
    if (row) {
      row.classList.add('flash');
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    highlightId = null;
  }
}

function entryRow(item: CslItem, html: string): HTMLElement {
  const row = document.createElement('div');
  const v = item._verify as VerifyInfo | undefined;
  row.className = 'entry' + (v ? ` v-${v.status}` : '');
  row.dataset.id = item.id;
  const link = paperLink(item);
  const badge = !v
    ? ''
    : v.status === 'unverified'
      ? `<span class="vbadge bad" title="${esc(v.note)}">✕ Not verified</span>`
      : v.status === 'corrected'
        ? `<span class="vbadge good" title="${esc(v.note)}">✓ Corrected</span>`
        : `<span class="vbadge good" title="${esc(v.note)}">✓ Verified</span>`;
  row.innerHTML = `
    <div class="entry-text csl-entry">${html}${v?.status === 'unverified' ? `<div class="vnote">${esc(v.note)} Edit it to fix it by hand.</div>` : ''}</div>
    <div class="entry-side">
      ${item['citation-key'] ? `<span class="key mono" title="Citation key">${esc(item['citation-key'])}</span>` : ''}
      ${badge}
      <div class="entry-actions">
        ${link ? `<button class="icon" data-act="open" title="Open the paper in your browser: ${esc(link)}">↗</button>` : ''}
        <button class="icon" data-act="cite" title="Copy in-text citation">❝</button>
        <button class="icon" data-act="edit" title="Edit">✎</button>
        <button class="icon" data-act="delete" title="Delete">✕</button>
      </div>
    </div>`;
  row.querySelector('.entry-text')!.addEventListener('dblclick', () => openEditor(item.id));
  row.querySelectorAll<HTMLButtonElement>('button[data-act]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (b.dataset.act === 'edit') openEditor(item.id);
      else if (b.dataset.act === 'delete') deleteItem(item.id);
      else if (b.dataset.act === 'open' && link) void api.openExternal(link);
      else if (b.dataset.act === 'cite') {
        const text = await api.copyCitation([item.id]);
        toast(`Copied citation <b>${esc(text)}</b>`);
      }
    }),
  );
  return row;
}

/** The paper's web address: its DOI link if it has one, otherwise its URL. */
function paperLink(item: CslItem): string | null {
  const doi = typeof item.DOI === 'string' ? item.DOI.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim() : '';
  if (doi) return `https://doi.org/${doi}`;
  if (typeof item.URL === 'string' && /^https?:\/\//i.test(item.URL)) return item.URL;
  return null;
}

async function deleteItem(id: string) {
  const idx = items.findIndex((i) => i.id === id);
  if (idx < 0) return;
  const removed = items[idx];
  await commit(items.filter((i) => i.id !== id));
  toast(`Deleted “${esc(String(removed.title ?? 'item'))}”.`, [
    {
      label: 'Undo',
      run: () => {
        const next = [...items];
        next.splice(Math.min(idx, next.length), 0, removed);
        void commit(next);
      },
    },
  ]);
}

async function addItems(newItems: CslItem[], source: string) {
  const next = [...items];
  const keys = existingKeys();
  let lastId: string | null = null;
  for (const it of newItems) {
    const dup = !it.DOI ? undefined : items.find((i) => typeof i.DOI === 'string' && i.DOI.toLowerCase() === String(it.DOI).toLowerCase());
    if (dup) {
      highlightId = dup.id;
      toast(`“${esc(String(dup.title ?? 'This item'))}” is already in the bibliography.`, [{ label: 'Edit', run: () => openEditor(dup.id) }]);
      await renderBibliography();
      return;
    }
    if (!it['citation-key']) it['citation-key'] = await api.newCitationKey(it, keys);
    keys.push(it['citation-key']!);
    next.push(it);
    lastId = it.id;
  }
  highlightId = lastId;
  await commit(next);
  const first = newItems[0];
  toast(`Added “${esc(String(first.title ?? 'item'))}” <span class="muted">via ${esc(source)}</span>`, [
    { label: 'Edit', run: () => lastId && openEditor(lastId) },
    { label: 'Undo', run: () => void commit(items.filter((i) => !newItems.includes(i))) },
  ]);
}

// ---------------- search ----------------

async function runSearch(e?: Event) {
  e?.preventDefault();
  const input = $<HTMLInputElement>('search');
  const q = input.value.trim();
  if (!q) return;
  setBusy(true);
  hideChoices();
  try {
    const r = await api.lookup(q);
    await handleLookup(r, () => (input.value = ''));
  } finally {
    setBusy(false);
  }
}

async function handleLookup(r: LookupResult, onAdded: () => void) {
  if (r.kind === 'error') {
    toast(`${esc(r.error)}`, [{ label: 'Enter manually', run: () => openEditor(null) }], 9000);
  } else if (r.kind === 'items') {
    onAdded();
    await addItems(r.items, r.source);
  } else {
    showChoices(r.token, r.choices, r.source, onAdded);
  }
}

function showChoices(token: string, choices: { key: string; label: string }[], source: string, onAdded: () => void) {
  const box = $('choices');
  box.innerHTML = `<div class="choices-head"><span>Choose a result <span class="muted">(${esc(source)})</span></span><button class="link" id="choices-close">Cancel</button></div>`;
  const list = document.createElement('ul');
  for (const c of choices) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.textContent = c.label;
    b.onclick = async () => {
      setBusy(true);
      try {
        const r = await api.lookupChoose(token, c.key);
        hideChoices();
        await handleLookup(r, onAdded);
      } finally {
        setBusy(false);
      }
    };
    li.appendChild(b);
    list.appendChild(li);
  }
  box.appendChild(list);
  box.hidden = false;
  $('choices-close').onclick = hideChoices;
}

function hideChoices() {
  $('choices').hidden = true;
  $('choices').innerHTML = '';
}

function setBusy(busy: boolean) {
  const btn = $<HTMLButtonElement>('search-btn');
  btn.disabled = busy;
  btn.textContent = busy ? 'Searching…' : 'Cite';
  $<HTMLInputElement>('search').disabled = busy;
  document.body.classList.toggle('busy', busy);
  if (!busy) $<HTMLInputElement>('search').focus();
}

// ---------------- item editor ----------------

let editingId: string | null = null;
let showAllFields = false;

function openEditor(id: string | null) {
  editingId = id;
  showAllFields = false;
  const item: CslItem = id ? structuredClone(items.find((i) => i.id === id)!) : { id: '', type: 'article-journal' };
  $('editor-title').textContent = id ? 'Edit item' : 'New item';
  $('ed-delete').hidden = !id;
  const typeSel = $<HTMLSelectElement>('ed-type');
  typeSel.innerHTML = TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  if (!TYPES.some(([v]) => v === item.type)) typeSel.insertAdjacentHTML('beforeend', `<option value="${esc(item.type)}">${esc(item.type)}</option>`);
  typeSel.value = item.type;
  $<HTMLInputElement>('ed-key').value = item['citation-key'] ?? '';

  const creators = $('creators');
  creators.innerHTML = '';
  for (const [role] of ROLES) for (const n of (item[role] as CslName[] | undefined) ?? []) creators.appendChild(creatorRow(role, n));
  if (!creators.children.length) creators.appendChild(creatorRow('author', {}));

  (openEditor as any).item = item;
  drawFields(item);
  typeSel.onchange = () => drawFields(collectFields((openEditor as any).item));
  ($('editor') as HTMLDialogElement).showModal();
  ($('ed-fields').querySelector('input') as HTMLInputElement | null)?.focus();
}

function drawFields(item: CslItem) {
  const type = $<HTMLSelectElement>('ed-type').value;
  const box = $('ed-fields');
  let keys = TYPE_FIELDS[type] ?? DEFAULT_FIELDS;
  // Always show fields that already have a value.
  const withValues = Object.keys(FIELDS).filter((k) => item[k] !== undefined && item[k] !== '' && !keys.includes(k));
  keys = showAllFields ? Object.keys(FIELDS) : [...keys, ...withValues];
  box.innerHTML = '';
  for (const k of keys) {
    const f = FIELDS[k];
    const label = k === 'container-title' ? CONTAINER_LABEL[type] ?? f.label : f.label;
    const value = f.kind === 'date' ? dateToText(item[k] as CslDate) : item[k] === undefined ? '' : String(item[k]);
    const wrap = document.createElement('label');
    if (f.wide || f.kind === 'long') wrap.className = 'wide';
    wrap.innerHTML = `${esc(label)}${f.kind === 'date' ? ' <span class="muted small">(YYYY-MM-DD, or any date)</span>' : ''}`;
    const input = f.kind === 'long' ? document.createElement('textarea') : document.createElement('input');
    input.dataset.field = k;
    input.value = value;
    if (k === 'title' || k === 'container-title') input.setAttribute('spellcheck', 'true');
    else input.setAttribute('spellcheck', 'false');
    if (k === 'accessed' && !value && (type === 'webpage' || type === 'post-weblog')) input.placeholder = dateToText(today());
    wrap.appendChild(input);
    box.appendChild(wrap);
  }
  $('toggle-all-fields').textContent = showAllFields ? 'Show fewer fields' : 'Show all fields';
}

function today(): CslDate {
  const d = new Date();
  return { 'date-parts': [[d.getFullYear(), d.getMonth() + 1, d.getDate()]] };
}

/** Reads the visible fields back into a copy of the item. */
function collectFields(base: CslItem): CslItem {
  const item: CslItem = { ...base, type: $<HTMLSelectElement>('ed-type').value };
  $('ed-fields').querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-field]').forEach((el) => {
    const k = el.dataset.field!;
    const v = el.value.trim();
    if (!v) delete item[k];
    else if (FIELDS[k].kind === 'date') item[k] = textToDate(v);
    else item[k] = v;
  });
  for (const [role] of ROLES) delete item[role];
  $('creators').querySelectorAll<HTMLElement>('.creator').forEach((row) => {
    const role = row.querySelector<HTMLSelectElement>('select')!.value;
    const single = row.classList.contains('single');
    const family = row.querySelector<HTMLInputElement>('[data-n="family"]')!.value.trim();
    const given = row.querySelector<HTMLInputElement>('[data-n="given"]')!.value.trim();
    if (!family && !given) return;
    const name: CslName = single ? { literal: [family, given].filter(Boolean).join(' ') } : { family, ...(given ? { given } : {}) };
    item[role] = [...((item[role] as CslName[] | undefined) ?? []), name];
  });
  const key = $<HTMLInputElement>('ed-key').value.trim();
  if (key) item['citation-key'] = key.replace(/\s+/g, '');
  else delete item['citation-key'];
  return item;
}

function creatorRow(role: string, n: CslName): HTMLElement {
  const row = document.createElement('div');
  const single = !!n.literal && !n.family;
  row.className = 'creator' + (single ? ' single' : '');
  row.innerHTML = `
    <select>${ROLES.map(([v, l]) => `<option value="${v}" ${v === role ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <input data-n="family" placeholder="${single ? 'Name' : 'Last name'}" value="${esc(String(single ? n.literal : n.family ?? ''))}" />
    <input data-n="given" placeholder="First name" value="${esc(String(single ? '' : n.given ?? ''))}" />
    <button type="button" class="icon" data-a="mode" title="Switch between one field and two fields">${single ? '⇆ 2' : '⇆ 1'}</button>
    <button type="button" class="icon" data-a="up" title="Move up">↑</button>
    <button type="button" class="icon" data-a="del" title="Remove">✕</button>`;
  row.querySelector<HTMLButtonElement>('[data-a="mode"]')!.onclick = () => {
    const fam = row.querySelector<HTMLInputElement>('[data-n="family"]')!;
    const giv = row.querySelector<HTMLInputElement>('[data-n="given"]')!;
    const btn = row.querySelector<HTMLButtonElement>('[data-a="mode"]')!;
    if (row.classList.toggle('single')) {
      fam.value = [giv.value, fam.value].filter(Boolean).join(' ');
      giv.value = '';
      fam.placeholder = 'Name';
      btn.textContent = '⇆ 2';
    } else {
      const parts = fam.value.trim().split(/\s+/);
      fam.value = parts.pop() ?? '';
      giv.value = parts.join(' ');
      fam.placeholder = 'Last name';
      btn.textContent = '⇆ 1';
    }
  };
  row.querySelector<HTMLButtonElement>('[data-a="up"]')!.onclick = () => {
    const prev = row.previousElementSibling;
    if (prev) row.parentElement!.insertBefore(row, prev);
  };
  row.querySelector<HTMLButtonElement>('[data-a="del"]')!.onclick = () => row.remove();
  return row;
}

async function saveEditor() {
  const base: CslItem = (openEditor as any).item;
  const item = collectFields(base);
  // Edited by hand: drop the old check result (and its red mark).
  delete item._verify;
  if (!item.title && !item.author) {
    toast('Add at least a title or an author.');
    return false;
  }
  if (!item.accessed && item.URL && (item.type === 'webpage' || item.type === 'post-weblog')) item.accessed = today();
  const keys = existingKeys(editingId ?? undefined);
  if (item['citation-key'] && keys.includes(item['citation-key'])) {
    toast(`The citation key “${esc(item['citation-key'])}” is already used; a unique one was generated.`);
    delete item['citation-key'];
  }
  if (!item['citation-key']) item['citation-key'] = await api.newCitationKey(item, keys);
  if (editingId) {
    highlightId = editingId;
    await commit(items.map((i) => (i.id === editingId ? item : i)));
  } else {
    item.id = `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    highlightId = item.id;
    await commit([...items, item]);
  }
  return true;
}

// ---------------- styles ----------------

async function setupStyles() {
  const sel = $<HTMLSelectElement>('style-select');
  const fill = () => {
    const core = styleList.slice(0, 15);
    const current = styleList.find((s) => s.id === settings.style) ?? { id: settings.style, title: settings.style };
    const opts = core.some((s) => s.id === current.id) ? core : [...core, current];
    sel.innerHTML =
      opts.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('') + `<option value="__other">Other styles…</option>`;
    sel.value = settings.style;
  };
  styleList = [{ id: settings.style, title: settings.style }];
  fill();
  styleList = await api.listStyles();
  fill();
  sel.onchange = async () => {
    if (sel.value === '__other') {
      sel.value = settings.style;
      openStylePicker();
      return;
    }
    await chooseStyle(sel.value);
  };
  (setupStyles as any).fill = fill;

  const loc = $<HTMLSelectElement>('locale-select');
  const locales = await api.locales();
  loc.innerHTML = locales.map((l) => `<option>${l}</option>`).join('');
  loc.value = settings.locale;
  loc.onchange = async () => {
    settings = await api.setSettings({ locale: loc.value });
    await renderBibliography();
  };
}

async function chooseStyle(id: string) {
  document.body.classList.add('busy');
  const r = await api.setStyle(id);
  document.body.classList.remove('busy');
  if (!r.ok) {
    toast(esc(r.error ?? 'Could not load that style.'));
    $<HTMLSelectElement>('style-select').value = settings.style;
    return false;
  }
  settings.style = id;
  (setupStyles as any).fill();
  await renderBibliography();
  return true;
}

function openStylePicker() {
  const dlg = $('style-picker') as HTMLDialogElement;
  const filter = $<HTMLInputElement>('style-filter');
  const results = $('style-results');
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const matches = styleList.filter((s) => words.every((w) => s.title.toLowerCase().includes(w) || s.id.includes(w))).slice(0, 150);
    results.innerHTML = '';
    for (const s of matches) {
      const li = document.createElement('li');
      li.innerHTML = `<button type="button"><span>${esc(s.title)}</span><span class="mono muted small">${esc(s.id)}</span></button>`;
      li.querySelector('button')!.onclick = async () => {
        if (await chooseStyle(s.id)) dlg.close();
      };
      results.appendChild(li);
    }
    if (!matches.length) results.innerHTML = `<li class="muted small">No styles match. ${styleList.length < 50 ? 'The full style list could not be downloaded; you can still enter a style ID below.' : ''}</li>`;
  };
  filter.value = '';
  filter.oninput = draw;
  draw();
  $('style-id-use').onclick = async () => {
    const id = $<HTMLInputElement>('style-id').value.trim().replace(/^https?:\/\/www\.zotero\.org\/styles\//, '');
    if (id && (await chooseStyle(id))) dlg.close();
  };
  dlg.showModal();
  filter.focus();
}

// ---------------- settings dialog ----------------

function openSettings() {
  const dlg = $('settings') as HTMLDialogElement;
  $<HTMLInputElement>('set-server').value = settings.translationServer;
  $<HTMLInputElement>('set-online').checked = settings.zoteroOnline;
  $<HTMLInputElement>('set-custom').checked = settings.customServerOn;
  $<HTMLInputElement>('set-docker').checked = settings.dockerOn;
  $<HTMLInputElement>('set-verify').checked = settings.verifyOnOpen;
  $<HTMLInputElement>('set-autosave').checked = settings.autoSave;
  $<HTMLInputElement>('set-reopen').checked = settings.reopenLastFile;
  $<HTMLSelectElement>('set-flavor').value = settings.bibFlavor;
  const themeSel = $<HTMLSelectElement>('set-theme');
  themeSel.value = settings.theme || 'irix';
  themeSel.onchange = () => applyTheme(themeSel.value); // live preview
  const show = (which: string, text: string, ok?: boolean) => {
    const el = $(`res-${which}`);
    el.textContent = text;
    el.className = `small test-result ${ok === undefined ? 'muted' : ok ? 'ok' : 'warn-text'}`;
  };
  for (const w of ['online', 'custom', 'docker']) show(w, '');
  dlg.querySelectorAll<HTMLButtonElement>('button[data-test]').forEach((b) => {
    b.onclick = async () => {
      const which = b.dataset.test as 'online' | 'custom' | 'docker';
      show(which, 'Testing…');
      b.disabled = true;
      const r = await api.testTranslationServer(which, $<HTMLInputElement>('set-server').value);
      b.disabled = false;
      show(which, r.message, r.ok);
    };
  });
  $('docker-start').onclick = async () => {
    const b = $<HTMLButtonElement>('docker-start');
    b.disabled = true;
    show('docker', 'Starting the translation-server in Docker… (the first start downloads it, which can take a few minutes)');
    const r = await api.startDocker();
    b.disabled = false;
    show('docker', r.message, r.ok);
    if (r.ok) $<HTMLInputElement>('set-docker').checked = true;
  };
  $('help-btn').onclick = () => openHelp();
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'save') {
      applyTheme(settings.theme);
      return;
    }
    settings = await api.setSettings({
      translationServer: $<HTMLInputElement>('set-server').value.trim(),
      zoteroOnline: $<HTMLInputElement>('set-online').checked,
      customServerOn: $<HTMLInputElement>('set-custom').checked && !!$<HTMLInputElement>('set-server').value.trim(),
      dockerOn: $<HTMLInputElement>('set-docker').checked,
      verifyOnOpen: $<HTMLInputElement>('set-verify').checked,
      autoSave: $<HTMLInputElement>('set-autosave').checked,
      reopenLastFile: $<HTMLInputElement>('set-reopen').checked,
      bibFlavor: $<HTMLSelectElement>('set-flavor').value as Settings['bibFlavor'],
      theme: themeSel.value,
    });
    applyTheme(settings.theme);
  };
  dlg.returnValue = '';
  dlg.showModal();
}

function openHelp() {
  ($('help') as HTMLDialogElement).showModal();
}

// ---------------- theme ----------------

const THEMES = ['irix', 'github', 'onedark', 'dracula', 'catppuccin'];
function applyTheme(theme: string | undefined) {
  const t = theme && THEMES.includes(theme) ? theme : 'irix';
  document.documentElement.dataset.theme = t;
}

// ---------------- file status ----------------

const FORMAT_NAMES: Record<string, string> = { bibtex: 'BibTeX', biblatex: 'BibLaTeX', ris: 'RIS', csljson: 'CSL-JSON' };

function showStatus(s: SaveStatus) {
  const el = $('file-status');
  const label = el.querySelector('.label')!;
  el.className = `file-status ${s.state}`;
  if (!s.filePath) {
    label.textContent = 'Untitled — File › Save As to keep a live file';
    el.title = 'Items are kept between sessions, but no file is being updated yet.\nClick for settings.';
    return;
  }
  const name = s.filePath.split(/[\\/]/).pop();
  const fmt = s.format ? FORMAT_NAMES[s.format] : '';
  const state =
    s.state === 'saved' ? 'saved' : s.state === 'saving' ? 'saving…' : s.state === 'dirty' ? 'unsaved changes (Ctrl+S)' : 'error';
  label.textContent = `${name} · ${fmt} · ${state}`;
  el.title = (s.error ? s.error : `${s.filePath}${s.at ? `\nLast saved ${new Date(s.at).toLocaleTimeString()}` : ''}`) + '\nClick for settings.';
  if (s.state === 'error' && s.error) toast(esc(s.error), [], 12000);
}

// ---------------- wiring ----------------

async function init() {
  const state = await api.getState();
  settings = state.settings;
  items = state.doc.items;
  applyTheme(settings.theme);

  api.onDocument((d: DocState) => {
    items = d.items;
    void renderBibliography();
    if (d.message) toast(esc(d.message));
  });
  api.onStatus(showStatus);
  api.onSettings((s) => {
    settings = s;
    applyTheme(s.theme);
  });
  api.onMenu((c) => {
    if (c === 'focus-search') $<HTMLInputElement>('search').focus();
    else if (c === 'add-manual') openEditor(null);
    else if (c === 'settings') openSettings();
    else if (c === 'help') openHelp();
    else if (c === 'copy-bibliography') void copyBib();
  });

  $('search-form').addEventListener('submit', runSearch);
  $('manual-btn').onclick = () => openEditor(null);
  $('copy-bib').onclick = () => void copyBib();
  $('verify-btn').onclick = () => {
    if (!items.length) return toast('Add or open some citations first.');
    void api.verifyAll();
  };
  api.onVerifyProgress((p) => {
    const banner = $('verify-banner');
    banner.hidden = !p.running;
    $<HTMLButtonElement>('verify-btn').disabled = p.running;
    if (p.running) banner.textContent = `Checking citations against published records… ${p.done} of ${p.total}`;
  });
  $('file-status').onclick = () => openSettings();

  const editor = $('editor') as HTMLDialogElement;
  $('editor-form').addEventListener('submit', async (e) => {
    const submitter = (e as SubmitEvent).submitter as HTMLButtonElement | null;
    if (submitter?.value === 'save') {
      e.preventDefault();
      if (await saveEditor()) editor.close();
    }
  });
  $('ed-cancel').onclick = () => editor.close();
  $('set-cancel').onclick = () => ($('settings') as HTMLDialogElement).close();
  $('ed-delete').onclick = () => {
    const id = editingId;
    editor.close();
    if (id) void deleteItem(id);
  };
  $('add-creator').onclick = () => {
    const row = creatorRow('author', {});
    $('creators').appendChild(row);
    row.querySelector('input')!.focus();
  };
  $('toggle-all-fields').onclick = () => {
    const current = collectFields((openEditor as any).item);
    (openEditor as any).item = current;
    showAllFields = !showAllFields;
    drawFields(current);
  };

  // Paste a URL/DOI anywhere to search for it, like ZoteroBib.
  document.addEventListener('paste', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, dialog')) return;
    const text = e.clipboardData?.getData('text')?.trim();
    if (text && text.length < 2000) {
      $<HTMLInputElement>('search').value = text;
      void runSearch();
    }
  });

  await setupStyles();
  await renderBibliography();
  $<HTMLInputElement>('search').focus();
}

async function copyBib() {
  if (!items.length) return toast('Nothing to copy yet.');
  await api.copyBibliography();
  toast(`Copied ${items.length} entr${items.length === 1 ? 'y' : 'ies'} to the clipboard (formatted and plain text).`);
}

void init();
