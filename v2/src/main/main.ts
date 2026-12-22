// Electron main process: window, menus, the open bibliography file and its live auto-save.
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, shell, type MenuItemConstructorOptions } from 'electron';
import { existsSync, promises as fs, unwatchFile, watchFile, type Stats } from 'node:fs';
import path from 'node:path';
import type { CslItem, DocState, FileFormat, MenuCommand, RenderResult, SaveStatus, Settings } from '../shared/types';
import { cleanItem, FORMAT_LABELS, formatForPath, makeCitationKey, newId, parseFile, renderBibliography, renderCitation, serialize } from './citation';
import { execFile } from 'node:child_process';
import { choose, DOCKER_URL, lookup, testServer, ZOTERO_ONLINE_URL } from './lookup';
import { verifyAll } from './verify';
import { LOCALES, StyleStore } from './styles';

const APP_NAME = 'Bibliographer';
app.setName(APP_NAME);

// BIBLIOGRAPHER_USERDATA lets tests run against a throwaway profile.
if (process.env.BIBLIOGRAPHER_USERDATA) app.setPath('userData', process.env.BIBLIOGRAPHER_USERDATA);
if (process.env.BIBLIOGRAPHER_SMOKE) app.disableHardwareAcceleration();
const userData = app.getPath('userData');
const settingsFile = path.join(userData, 'settings.json');
const untitledFile = path.join(userData, 'untitled.json');
const styles = new StyleStore(userData);

const DEFAULT_SETTINGS: Settings = {
  zoteroOnline: true,
  translationServer: '',
  customServerOn: false,
  dockerOn: false,
  verifyOnOpen: true,
  style: 'apa',
  locale: 'en-US',
  autoSave: true,
  reopenLastFile: true,
  bibFlavor: 'bibtex',
  theme: 'irix',
};

let settings: Settings = { ...DEFAULT_SETTINGS };
let lastFile: string | null = null;
let win: BrowserWindow | null = null;

const doc: DocState = { items: [], filePath: null, format: null, dirty: false };
let lastWrittenText: string | null = null;
let saveTimer: NodeJS.Timeout | null = null;
let untitledTimer: NodeJS.Timeout | null = null;
let writing = false;
let autoSavePaused = false;
let status: SaveStatus = { state: 'untitled', filePath: null, format: null };

// ---------------- settings ----------------

async function loadSettings() {
  try {
    const raw = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    settings = { ...DEFAULT_SETTINGS, ...raw.settings };
    // Before 0.2 the local Docker address lived in translationServer.
    if (settings.translationServer === DOCKER_URL) settings.translationServer = '';
    lastFile = raw.lastFile ?? null;
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings() {
  await fs.mkdir(userData, { recursive: true });
  await fs.writeFile(settingsFile, JSON.stringify({ settings, lastFile }, null, 2));
}

// ---------------- document state ----------------

function send(channel: string, payload: unknown) {
  win?.webContents.send(channel, payload);
}

function setStatus(s: Partial<SaveStatus>) {
  status = { ...status, filePath: doc.filePath, format: doc.format, ...s };
  send('status', status);
  updateTitle();
}

function updateTitle() {
  if (!win) return;
  const name = doc.filePath ? path.basename(doc.filePath) : 'Untitled bibliography';
  const mark = doc.dirty ? ' •' : '';
  win.setTitle(`${name}${mark} — ${APP_NAME}`);
  win.setRepresentedFilename?.(doc.filePath ?? '');
  win.setDocumentEdited?.(doc.dirty);
}

function loadDocument(next: { items: CslItem[]; filePath: string | null; format: FileFormat | null }, message?: string) {
  stopWatching();
  doc.items = next.items;
  doc.filePath = next.filePath;
  doc.format = next.format;
  doc.dirty = false;
  autoSavePaused = false;
  if (doc.filePath) {
    startWatching(doc.filePath);
    setStatus({ state: 'saved', error: undefined, at: Date.now() });
  } else {
    lastWrittenText = null;
    setStatus({ state: 'untitled', error: undefined });
  }
  send('document', { ...doc, message });
  buildMenu();
}

/** Called after every edit coming from the window. */
function itemsChanged(items: CslItem[]) {
  doc.items = items;
  if (!doc.filePath) {
    if (untitledTimer) clearTimeout(untitledTimer);
    untitledTimer = setTimeout(() => void persistUntitled(), 300);
    setStatus({ state: 'untitled' });
    return;
  }
  doc.dirty = true;
  if (settings.autoSave && !autoSavePaused) {
    setStatus({ state: 'saving' });
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void writeDocument(), 250);
  } else {
    setStatus({ state: 'dirty' });
  }
}

async function persistUntitled() {
  untitledTimer = null;
  try {
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(untitledFile, JSON.stringify(doc.items, null, 2));
  } catch (e) {
    console.error('Could not keep the untitled bibliography', e);
  }
}

/** Writes the open file now. Writes to a temp file then renames, so a crash never leaves half a file. */
async function writeDocument(): Promise<boolean> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!doc.filePath || !doc.format) return false;
  const target = doc.filePath;
  let text: string;
  try {
    text = serialize(doc.items, doc.format);
  } catch (e) {
    setStatus({ state: 'error', error: `Could not write ${FORMAT_LABELS[doc.format]}: ${(e as Error).message}` });
    return false;
  }
  writing = true;
  try {
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, text, 'utf8');
    try {
      await fs.rename(tmp, target);
    } catch {
      // e.g. another program holds the file open: write in place instead.
      await fs.writeFile(target, text, 'utf8');
      await fs.rm(tmp, { force: true });
    }
    lastWrittenText = text;
    if (doc.filePath === target) {
      doc.dirty = false;
      setStatus({ state: 'saved', error: undefined, at: Date.now() });
    }
    return true;
  } catch (e) {
    setStatus({ state: 'error', error: `Could not save ${path.basename(target)}: ${(e as Error).message}` });
    return false;
  } finally {
    setTimeout(() => (writing = false), 100);
  }
}

// ----- watching the open file for changes made by other programs (editors, git, sync tools) -----

let watched: string | null = null;

function startWatching(file: string) {
  watched = file;
  watchFile(file, { interval: 1500 }, onWatched);
}

function stopWatching() {
  if (watched) unwatchFile(watched, onWatched);
  watched = null;
}

async function onWatched(cur: Stats, prev: Stats) {
  if (!watched || writing || cur.mtimeMs === prev.mtimeMs) return;
  if (cur.mtimeMs === 0) {
    setStatus({ state: 'error', error: 'The file was moved or deleted. Use File › Save to write it again.' });
    doc.dirty = true;
    return;
  }
  let text: string;
  try {
    text = await fs.readFile(watched, 'utf8');
  } catch {
    return;
  }
  if (text === lastWrittenText) return;
  try {
    const items = parseFile(text, doc.format!);
    lastWrittenText = text;
    doc.items = items;
    doc.dirty = false;
    autoSavePaused = false;
    send('document', { ...doc, message: `${path.basename(watched)} was changed by another program and has been reloaded.` });
    setStatus({ state: 'saved', error: undefined, at: Date.now() });
  } catch (e) {
    autoSavePaused = true;
    setStatus({
      state: 'error',
      error: `${path.basename(watched)} was changed by another program and can no longer be read (${(e as Error).message}). Auto-save is paused so it isn't overwritten; use File › Save to overwrite it or File › Open to reload.`,
    });
  }
}

// ---------------- file commands ----------------

const OPEN_FILTERS = [
  { name: 'Bibliography files', extensions: ['bib', 'ris', 'json'] },
  { name: 'BibTeX / BibLaTeX', extensions: ['bib'] },
  { name: 'RIS', extensions: ['ris'] },
  { name: 'CSL-JSON', extensions: ['json'] },
  { name: 'All files', extensions: ['*'] },
];

async function confirmLeave(action: string): Promise<boolean> {
  if (!win) return true;
  if (doc.filePath) {
    if (saveTimer) await writeDocument();
    if (!doc.dirty) return true;
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Save', "Don't save", 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: `Save changes to ${path.basename(doc.filePath)} before you ${action}?`,
    });
    if (r.response === 2) return false;
    if (r.response === 0) return writeDocument();
    return true;
  }
  if (doc.items.length === 0) return true;
  const r = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Save As…', 'Discard', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: `The untitled bibliography has ${doc.items.length} item${doc.items.length === 1 ? '' : 's'}.`,
    detail: `Save it to a file before you ${action}? If you discard it, its items are removed.`,
  });
  if (r.response === 2) return false;
  if (r.response === 0) return saveAs();
  return true;
}

async function newDocument() {
  if (!(await confirmLeave('start a new bibliography'))) return;
  loadDocument({ items: [], filePath: null, format: null });
  await persistUntitled();
}

async function openDialog() {
  if (!win) return;
  const r = await dialog.showOpenDialog(win, { title: 'Open bibliography', properties: ['openFile'], filters: OPEN_FILTERS });
  if (r.canceled || !r.filePaths[0]) return;
  if (!(await confirmLeave('open another file'))) return;
  await openPath(r.filePaths[0]);
}

async function openPath(file: string, quiet = false): Promise<boolean> {
  const format = formatForPath(file, settings.bibFlavor);
  try {
    const text = await fs.readFile(file, 'utf8');
    const items = parseFile(text, format);
    lastWrittenText = text;
    loadDocument(
      { items, filePath: file, format },
      `Opened ${path.basename(file)} (${items.length} item${items.length === 1 ? '' : 's'}, ${FORMAT_LABELS[format]}). Changes are ${settings.autoSave ? 'saved to it automatically' : 'saved when you use File › Save'}.`,
    );
    lastFile = file;
    app.addRecentDocument(file);
    await saveSettings();
    if (!quiet && settings.verifyOnOpen && items.length) void runVerify();
    return true;
  } catch (e) {
    if (!quiet && win) dialog.showErrorBox('Could not open file', `${file}\n\n${(e as Error).message}`);
    return false;
  }
}

async function saveCommand() {
  if (doc.filePath) {
    autoSavePaused = false;
    await writeDocument();
  } else {
    await saveAs();
  }
}

async function saveAs(): Promise<boolean> {
  if (!win) return false;
  const base = doc.filePath ? path.basename(doc.filePath, path.extname(doc.filePath)) : 'bibliography';
  const dir = doc.filePath ? path.dirname(doc.filePath) : app.getPath('documents');
  const r = await dialog.showSaveDialog(win, {
    title: 'Save bibliography as',
    defaultPath: path.join(dir, `${base}${doc.format === 'ris' ? '.ris' : doc.format === 'csljson' ? '.json' : '.bib'}`),
    filters: [
      { name: settings.bibFlavor === 'biblatex' ? 'BibLaTeX (.bib)' : 'BibTeX (.bib)', extensions: ['bib'] },
      { name: 'RIS (.ris)', extensions: ['ris'] },
      { name: 'CSL-JSON (.json)', extensions: ['json'] },
    ],
  });
  if (r.canceled || !r.filePath) return false;
  let file = r.filePath;
  if (!path.extname(file)) file += '.bib';
  const format = formatForPath(file, settings.bibFlavor);
  const wasUntitled = !doc.filePath;
  stopWatching();
  doc.filePath = file;
  doc.format = format;
  const ok = await writeDocument();
  if (!ok) return false;
  startWatching(file);
  lastFile = file;
  app.addRecentDocument(file);
  await saveSettings();
  if (wasUntitled) await fs.writeFile(untitledFile, '[]').catch(() => undefined);
  send('document', {
    ...doc,
    message: `Saved as ${path.basename(file)} (${FORMAT_LABELS[format]}).${settings.autoSave ? ' From now on every change is written to this file automatically.' : ''}`,
  });
  buildMenu();
  return true;
}

async function importDialog() {
  if (!win) return;
  const r = await dialog.showOpenDialog(win, { title: 'Import items from a file', properties: ['openFile', 'multiSelections'], filters: OPEN_FILTERS });
  if (r.canceled) return;
  let added = 0;
  const keys = new Set(doc.items.map((i) => i['citation-key']).filter((k): k is string => !!k));
  const next = [...doc.items];
  for (const f of r.filePaths) {
    try {
      const items = parseFile(await fs.readFile(f, 'utf8'), formatForPath(f, settings.bibFlavor));
      for (const it of items) {
        it.id = newId();
        if (!it['citation-key'] || keys.has(it['citation-key'])) it['citation-key'] = makeCitationKey(it, keys);
        keys.add(it['citation-key']);
        next.push(it);
        added++;
      }
    } catch (e) {
      dialog.showErrorBox('Could not import file', `${f}\n\n${(e as Error).message}`);
    }
  }
  if (!added) return;
  itemsChanged(next);
  send('document', { ...doc, message: `Imported ${added} item${added === 1 ? '' : 's'}.` });
}

async function exportBibliography() {
  if (!win || !doc.items.length) return;
  const base = doc.filePath ? path.basename(doc.filePath, path.extname(doc.filePath)) : 'bibliography';
  const r = await dialog.showSaveDialog(win, {
    title: 'Export formatted bibliography',
    defaultPath: path.join(doc.filePath ? path.dirname(doc.filePath) : app.getPath('documents'), `${base}-formatted.html`),
    filters: [
      { name: 'HTML', extensions: ['html'] },
      { name: 'Plain text', extensions: ['txt'] },
    ],
  });
  if (r.canceled || !r.filePath) return;
  const style = await usableStyle();
  const isText = r.filePath.toLowerCase().endsWith('.txt');
  const body = renderBibliography(doc.items, style, settings.locale, isText ? 'text' : 'html');
  const out = isText
    ? body
    : `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>Bibliography</title>\n<style>body{font-family:Georgia,serif;max-width:46em;margin:3em auto;line-height:1.5}.csl-entry{margin-bottom:.8em;padding-left:2em;text-indent:-2em}.csl-left-margin{float:left;padding-right:.5em}.csl-right-inline{margin-left:2.5em}</style></head>\n<body>\n${body}\n</body></html>\n`;
  await fs.writeFile(r.filePath, out, 'utf8');
}

async function setBibFlavor(flavor: 'bibtex' | 'biblatex') {
  settings.bibFlavor = flavor;
  await saveSettings();
  if (doc.filePath && (doc.format === 'bibtex' || doc.format === 'biblatex') && doc.format !== flavor) {
    doc.format = flavor;
    await writeDocument();
    send('document', { ...doc, message: `Now writing ${path.basename(doc.filePath)} as ${FORMAT_LABELS[flavor]}.` });
  }
  buildMenu();
  send('settings', settings);
}

async function setAutoSave(on: boolean) {
  settings.autoSave = on;
  await saveSettings();
  if (on && doc.filePath && doc.dirty) await writeDocument();
  else if (doc.filePath) setStatus({ state: doc.dirty ? 'dirty' : 'saved' });
  buildMenu();
  send('settings', settings);
}

// ---------------- citation checking ----------------

let verifying = false;

/** Checks every item against Crossref/DOI/ISBN records, corrects what it can and marks the rest. */
async function runVerify() {
  if (verifying || !doc.items.length) return;
  verifying = true;
  const startPath = doc.filePath;
  const before = doc.items;
  send('verify-progress', { done: 0, total: before.length, running: true });
  try {
    const checked = await verifyAll(before, (done, total) => send('verify-progress', { done, total, running: true }));
    if (doc.filePath !== startPath) return; // another file was opened meanwhile
    // Keep edits the user made while the check was running.
    const byId = new Map(checked.map((i) => [i.id, i]));
    const next = doc.items.map((i) => (before.includes(i) ? byId.get(i.id) ?? i : i));
    const count = (s: string) => next.filter((i) => (i._verify as { status?: string } | undefined)?.status === s).length;
    const corrected = count('corrected');
    if (corrected && doc.filePath) {
      // Keep the file as it was before the first correction.
      const backup = `${doc.filePath}.before-check.bak`;
      if (!existsSync(backup) && lastWrittenText !== null) await fs.writeFile(backup, lastWrittenText, 'utf8').catch(() => undefined);
    }
    if (corrected) itemsChanged(next);
    else doc.items = next;
    const parts = [`${count('verified')} confirmed`, `${corrected} corrected`, `${count('unverified')} couldn't be verified${count('unverified') ? ' (shown in red)' : ''}`];
    send('document', {
      ...doc,
      message: `Checked ${next.length} citation${next.length === 1 ? '' : 's'}: ${parts.join(', ')}.${corrected && doc.filePath ? ` The original file was kept as ${path.basename(doc.filePath)}.before-check.bak.` : ''}`,
    });
  } finally {
    verifying = false;
    send('verify-progress', { done: 0, total: 0, running: false });
  }
}

// ---------------- local translation-server in Docker ----------------

function run(cmd: string, args: string[], timeout = 600_000): Promise<{ code: number | string; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? ((err as NodeJS.ErrnoException).code ?? 1) : 0;
      resolve({ code: code as number | string, out: `${stdout}${stderr}`.trim() });
    });
  });
}

async function startDocker(): Promise<{ ok: boolean; message: string }> {
  const v = await run('docker', ['version', '--format', '{{.Server.Version}}'], 20_000);
  if (v.code === 'ENOENT') return { ok: false, message: 'Docker is not installed. Install Docker Desktop (docker.com), start it, then press Start again.' };
  if (v.code !== 0) return { ok: false, message: 'Docker is installed but not running. Open Docker Desktop, wait until it says it is running, then press Start again.' };
  const started = await run('docker', ['start', 'translation-server'], 60_000);
  if (started.code !== 0) {
    const created = await run('docker', ['run', '-d', '-p', '1969:1969', '--restart', 'unless-stopped', '--name', 'translation-server', 'zotero/translation-server']);
    if (created.code !== 0) return { ok: false, message: `Docker could not start the translation-server: ${created.out.split('\n').pop()}` };
  }
  // Give the server a moment to come up, then check it answers.
  for (let i = 0; i < 20; i++) {
    const t = await testServer(DOCKER_URL, 'the local Docker server');
    if (t.ok) return { ok: true, message: 'The local translation-server is running in Docker and answering.' };
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { ok: false, message: 'The Docker container started but is not answering yet. Wait a few seconds and press Test.' };
}

function servers(): { url: string; name: string }[] {
  const list: { url: string; name: string }[] = [];
  if (settings.dockerOn) list.push({ url: DOCKER_URL, name: 'local Docker translation-server' });
  if (settings.customServerOn && settings.translationServer.trim()) list.push({ url: settings.translationServer, name: 'translation-server' });
  if (settings.zoteroOnline) list.push({ url: ZOTERO_ONLINE_URL, name: 'Zotero online' });
  return list;
}

// ---------------- rendering ----------------

async function usableStyle(): Promise<string> {
  try {
    await styles.ensureStyle(settings.style);
    try {
      await styles.ensureLocale(settings.locale);
    } catch {
      settings.locale = 'en-US';
    }
    return settings.style;
  } catch {
    return 'apa';
  }
}

async function render(items: CslItem[]): Promise<RenderResult> {
  let style = settings.style;
  let error: string | undefined;
  try {
    await styles.ensureStyle(style);
  } catch (e) {
    error = (e as Error).message;
    style = 'apa';
  }
  try {
    await styles.ensureLocale(settings.locale);
  } catch (e) {
    error = (e as Error).message;
  }
  try {
    return { html: renderBibliography(items, style, settings.locale), style, error };
  } catch (e) {
    return { html: '', style, error: `Could not format the bibliography: ${(e as Error).message}` };
  }
}

// ---------------- menu ----------------

function cmd(c: MenuCommand) {
  send('menu', c);
}

function buildMenu() {
  const isBib = settings.bibFlavor;
  const template: MenuItemConstructorOptions[] = [
    {
      label: '&File',
      submenu: [
        { label: 'New Bibliography', accelerator: 'CmdOrCtrl+N', click: () => void newDocument() },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => void openDialog() },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => void saveCommand() },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => void saveAs() },
        { label: 'Auto-save to Open File', type: 'checkbox', checked: settings.autoSave, click: (mi) => void setAutoSave(mi.checked) },
        { type: 'separator' },
        { label: 'Import Items from File…', accelerator: 'CmdOrCtrl+I', click: () => void importDialog() },
        { label: 'Export Formatted Bibliography…', accelerator: 'CmdOrCtrl+E', click: () => void exportBibliography() },
        {
          label: 'Write .bib Files As',
          submenu: [
            { label: 'BibTeX', type: 'radio', checked: isBib === 'bibtex', click: () => void setBibFlavor('bibtex') },
            { label: 'BibLaTeX', type: 'radio', checked: isBib === 'biblatex', click: () => void setBibFlavor('biblatex') },
          ],
        },
        { type: 'separator' },
        {
          label: 'Show File in Explorer',
          enabled: !!doc.filePath,
          click: () => doc.filePath && shell.showItemInFolder(doc.filePath),
        },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => cmd('settings') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Add Citation…', accelerator: 'CmdOrCtrl+L', click: () => cmd('focus-search') },
        { label: 'Add Item Manually…', accelerator: 'CmdOrCtrl+Shift+N', click: () => cmd('add-manual') },
        { label: 'Copy Bibliography', accelerator: 'CmdOrCtrl+Shift+C', click: () => cmd('copy-bibliography') },
        { type: 'separator' },
        { label: 'Check and Correct All Citations', accelerator: 'CmdOrCtrl+Shift+V', click: () => void runVerify() },
      ],
    },
    {
      label: '&View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    {
      label: '&Help',
      submenu: [
        { label: 'Zotero translation-server (for best URL results)', click: () => void shell.openExternal('https://github.com/zotero/translation-server') },
        { label: 'How Lookups Work…', accelerator: 'F1', click: () => cmd('help') },
        { label: 'Zotero Style Repository', click: () => void shell.openExternal('https://www.zotero.org/styles') },
        {
          label: `About ${APP_NAME}`,
          click: () =>
            win &&
            void dialog.showMessageBox(win, {
              message: `${APP_NAME} ${app.getVersion()}`,
              detail:
                'A desktop bibliography maker in the style of ZoteroBib. Citation formatting by Citation.js and citeproc-js with CSL styles from the Zotero Style Repository. Metadata from a Zotero translation-server when available, otherwise doi.org, Crossref, DataCite, Open Library, Google Books and PubMed.',
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------- IPC ----------------

function registerIpc() {
  ipcMain.handle('get-state', () => ({ doc: { ...doc }, settings }));
  ipcMain.handle('set-items', (_e, items: CslItem[]) => itemsChanged(items));
  ipcMain.handle('lookup', (_e, q: string) => lookup(q, servers()));
  ipcMain.handle('lookup-choose', (_e, token: string, key: string) => choose(token, key));
  ipcMain.handle('render', (_e, items: CslItem[]) => render(items));
  ipcMain.handle('copy-bibliography', async () => {
    const style = await usableStyle();
    const html = renderBibliography(doc.items, style, settings.locale, 'html');
    const text = renderBibliography(doc.items, style, settings.locale, 'text');
    await clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': text })]);
  });
  ipcMain.handle('copy-citation', async (_e, ids: string[]) => {
    const style = await usableStyle();
    const items = doc.items.filter((i) => ids.includes(i.id));
    const text = renderCitation(items, style, settings.locale, 'text');
    const html = renderCitation(items, style, settings.locale, 'html');
    await clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': text })]);
    return text;
  });
  ipcMain.handle('list-styles', () => styles.list());
  ipcMain.handle('set-style', async (_e, id: string) => {
    try {
      await styles.ensureStyle(id);
      settings.style = id;
      await saveSettings();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });
  ipcMain.handle('set-settings', async (_e, patch: Partial<Settings>) => {
    const autoSaveChanged = patch.autoSave !== undefined && patch.autoSave !== settings.autoSave;
    const flavorChanged = patch.bibFlavor !== undefined && patch.bibFlavor !== settings.bibFlavor;
    settings = { ...settings, ...patch };
    if (patch.locale && !LOCALES.includes(patch.locale) && !/^[a-z]{2}(-[A-Z]{2})?$/.test(patch.locale)) settings.locale = 'en-US';
    await saveSettings();
    if (autoSaveChanged) await setAutoSave(settings.autoSave);
    if (flavorChanged) await setBibFlavor(settings.bibFlavor);
    buildMenu();
    return settings;
  });
  ipcMain.handle('test-server', (_e, which: 'online' | 'custom' | 'docker', url?: string) =>
    which === 'online'
      ? testServer(ZOTERO_ONLINE_URL, 'Zotero online')
      : which === 'docker'
        ? testServer(DOCKER_URL, 'the local Docker server (localhost:1969)')
        : testServer(url ?? settings.translationServer),
  );
  ipcMain.handle('start-docker', () => startDocker());
  ipcMain.handle('verify-all', () => runVerify());
  ipcMain.handle('open-external', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url);
  });
  ipcMain.handle('new-citation-key', (_e, item: CslItem, existing: string[]) => makeCitationKey(cleanItem(item), existing));
  ipcMain.handle('locales', () => LOCALES);
}

// ---------------- app lifecycle ----------------

function fileFromArgv(argv: string[]): string | null {
  for (const a of argv.slice(app.isPackaged ? 1 : 2)) {
    if (!a.startsWith('-') && /\.(bib|ris|json)$/i.test(a) && existsSync(a)) return path.resolve(a);
  }
  return null;
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    title: APP_NAME,
    backgroundColor: '#f7f7f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Open links from the bibliography in the user's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) {
      e.preventDefault();
      if (/^https?:/i.test(url)) void shell.openExternal(url);
    }
  });

  let closing = false;
  win.on('close', async (e) => {
    if (closing) return;
    e.preventDefault();
    if (untitledTimer) {
      clearTimeout(untitledTimer);
      await persistUntitled();
    }
    if (doc.filePath && (saveTimer || (doc.dirty && settings.autoSave && !autoSavePaused))) await writeDocument();
    if (doc.filePath && doc.dirty) {
      if (!(await confirmLeave('quit'))) return;
    }
    closing = true;
    win?.close();
  });
  win.on('closed', () => (win = null));

  buildMenu();
  await win.loadFile(path.join(__dirname, 'index.html'));
  updateTitle();
}

async function initialDocument() {
  const fromArgs = fileFromArgv(process.argv);
  if (fromArgs && (await openPath(fromArgs, true))) return;
  if (settings.reopenLastFile && lastFile && existsSync(lastFile) && (await openPath(lastFile, true))) return;
  let items: CslItem[] = [];
  try {
    items = parseFile(await fs.readFile(untitledFile, 'utf8'), 'csljson');
  } catch {
    /* first run */
  }
  loadDocument({ items, filePath: null, format: null });
}

/** End-to-end check used during development: BIBLIOGRAPHER_SMOKE=<output dir>. */
async function runSmoke(outDir: string) {
  const w = win!;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name: string) => fs.writeFile(path.join(outDir, name), (await w.webContents.capturePage()).toPNG());
  const js = (code: string) => w.webContents.executeJavaScript(code);
  const log: string[] = [];
  try {
    await fs.mkdir(outDir, { recursive: true });
    const file = path.join(outDir, 'live.bib');
    await fs.rm(file, { force: true });
    // Equivalent of File > Save As live.bib
    doc.filePath = file;
    doc.format = 'bibtex';
    await writeDocument();
    startWatching(file);
    send('document', { ...doc });
    await wait(800);
    for (const q of ['10.1038/nature12373', '9780262033848']) {
      await js(`document.getElementById('search').value=${JSON.stringify(q)};document.getElementById('search-form').requestSubmit();`);
      for (let i = 0; i < 60 && (await js(`document.getElementById('search-btn').disabled`)); i++) await wait(500);
      await wait(1200);
    }
    await shot('1-two-items.png');
    log.push('--- live.bib after two lookups ---', await fs.readFile(file, 'utf8'));
    // Edit the first item's title through the editor
    await js(`document.querySelector('.entry [data-act=edit]').click()`);
    await wait(500);
    await shot('2-editor.png');
    await js(`(()=>{const t=document.querySelector('#ed-fields [data-field=title]');t.value=t.value+' (edited)';document.getElementById('ed-save').click();})()`);
    await wait(1500);
    log.push('--- live.bib after edit ---', await fs.readFile(file, 'utf8'));
    // An external program changes the file
    const extra = ['', '@misc{external2024, title = {Added by another program}, author = {Other, Ann}, year = {2024}}', ''].join(String.fromCharCode(10));
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')) + extra);
    await wait(4000);
    log.push('--- items in app after external edit ---', String(doc.items.length));
    await shot('3-after-external-edit.png');
    // Switch style
    await js(`(()=>{const s=document.getElementById('style-select');s.value='ieee';s.dispatchEvent(new Event('change'));})()`);
    await wait(4000);
    await shot('4-ieee.png');
    const toastText = () => js(`document.getElementById('toast').hidden ? '' : document.getElementById('toast').innerText`);
    const idle = async () => {
      for (let i = 0; i < 60 && (await js(`document.getElementById('search-btn').disabled`)); i++) await wait(500);
    };
    // Title search -> pick from the result list
    await js(`document.getElementById('search').value='attention is all you need';document.getElementById('search-form').requestSubmit();`);
    await idle();
    await wait(500);
    log.push('--- choices shown ---', String(await js(`document.querySelectorAll('#choices li button').length`)));
    await shot('5-choices.png');
    await js(`document.querySelector('#choices li button').click()`);
    await idle();
    await wait(1500);
    log.push('--- after choosing: items / toast ---', String(doc.items.length), String(await toastText()));
    // "Other styles..." picker: search and click a result (a dependent style)
    await js(`(()=>{const s=document.getElementById('style-select');s.value='__other';s.dispatchEvent(new Event('change'));})()`);
    await wait(800);
    await js(`(()=>{const f=document.getElementById('style-filter');f.value='2D Materials';f.dispatchEvent(new Event('input'));})()`);
    await wait(300);
    log.push('--- picker results ---', String(await js(`document.querySelectorAll('#style-results li button').length`)));
    await shot('6-picker.png');
    await js(`document.querySelector('#style-results li button').click()`);
    await wait(5000);
    log.push('--- after picking style: setting / toast / banner ---', settings.style, String(await toastText()), String(await js(`document.getElementById('style-error').innerText`)));
    await shot('7-picked-style.png');
    for (const id of ['chicago-notes-bibliography', 'modern-language-association', 'nature']) {
      await js(`(()=>{const s=document.getElementById('style-select');s.value=${JSON.stringify(id)};s.dispatchEvent(new Event('change'));})()`);
      await wait(4000);
      log.push(`--- core style ${id} -> ${settings.style} | ${await toastText()}`);
    }
    // A scrambled .bib: opening it checks and corrects every entry
    const scrambled = path.join(outDir, 'scrambled.bib');
    const nl = String.fromCharCode(10);
    await fs.rm(`${scrambled}.before-check.bak`, { force: true });
    await fs.writeFile(
      scrambled,
      [
        '@article{kucsko, title = {Nanometer thermometry in living cel}, author = {Kusko, G.}, year = {2012}, doi = {10.1038/nature12373}}',
        '@book{cormen, title = {Introduction to algorithm}, isbn = {9780262033848}, year = {2001}}',
        '@article{lecun, title = {Deep learning}, author = {LeCun, Yann and Bengio, Y. and Hinton, Geoffrey}, journal = {Natur}, year = {2015}}',
        '@misc{junk, title = {Qwzx plorf trembling marmalade}, author = {Nobody, X.}}',
      ].join(nl + nl) + nl,
    );
    await openPath(scrambled);
    await wait(500);
    for (let i = 0; i < 180 && verifying; i++) await wait(500);
    await wait(2500);
    log.push('--- scrambled.bib check ---', ...doc.items.map((i) => `${i['citation-key']}: ${JSON.stringify(i._verify)}`));
    log.push('--- scrambled.bib after correction ---', await fs.readFile(scrambled, 'utf8'));
    log.push('--- backup exists ---', String(existsSync(`${scrambled}.before-check.bak`)));
    await shot('8-checked.png');
    // Themes
    for (const t of ['irix', 'github', 'onedark', 'dracula', 'catppuccin']) {
      await js(`document.documentElement.dataset.theme=${JSON.stringify(t)}`);
      await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      await wait(1500);
      await shot(`theme-${t}.png`);
    }
    await js(`document.getElementById('file-status').click()`);
    await js(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await wait(1500);
    await shot('theme-settings-dialog.png');
    await js(`document.getElementById('set-cancel').click()`);
    // RIS and CSL-JSON
    doc.format = 'ris';
    doc.filePath = path.join(outDir, 'live.ris');
    await writeDocument();
    log.push('--- live.ris ---', await fs.readFile(doc.filePath, 'utf8'));
  } catch (e) {
    log.push('SMOKE ERROR ' + (e as Error).stack);
  }
  await fs.writeFile(path.join(outDir, 'smoke.log'), log.join(String.fromCharCode(10)));
  app.exit(0);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', async (_e, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    const f = fileFromArgv(argv);
    if (f && (await confirmLeave('open another file'))) await openPath(f);
  });

  app.whenReady().then(async () => {
    await loadSettings();
    registerIpc();
    await createWindow();
    await initialDocument();
    if (process.env.BIBLIOGRAPHER_SMOKE) void runSmoke(process.env.BIBLIOGRAPHER_SMOKE);
  });

  app.on('window-all-closed', () => {
    stopWatching();
    app.quit();
  });
}
