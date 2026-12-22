// Types shared between the main process, preload script and renderer.

export interface CslName {
  family?: string;
  given?: string;
  literal?: string;
  [k: string]: unknown;
}

export interface CslDate {
  'date-parts'?: (number | string)[][];
  raw?: string;
  literal?: string;
  [k: string]: unknown;
}

/** A CSL-JSON item. This is the in-memory format of every bibliography entry. */
export interface CslItem {
  id: string;
  type: string;
  'citation-key'?: string;
  title?: string;
  author?: CslName[];
  editor?: CslName[];
  translator?: CslName[];
  issued?: CslDate;
  accessed?: CslDate;
  [k: string]: unknown;
}

export interface VerifyInfo {
  status: 'verified' | 'corrected' | 'unverified' | 'checking';
  note: string;
  checkedAt?: number;
}

export type FileFormat = 'bibtex' | 'biblatex' | 'ris' | 'csljson';

export interface Settings {
  /** Use Zotero's online translation-server (the one zbib.org uses). */
  zoteroOnline: boolean;
  /** Another translation-server, e.g. https://translate.manubot.org. */
  translationServer: string;
  customServerOn: boolean;
  /** A translation-server running in Docker on this computer (http://localhost:1969). */
  dockerOn: boolean;
  /** Check and correct every citation when a file is opened. */
  verifyOnOpen: boolean;
  style: string;
  locale: string;
  autoSave: boolean;
  reopenLastFile: boolean;
  /** Format used for .bib files: plain BibTeX or BibLaTeX. */
  bibFlavor: 'bibtex' | 'biblatex';
  /** Look of the window: irix (default), github, onedark, dracula, catppuccin. */
  theme: string;
}

export interface DocState {
  items: CslItem[];
  filePath: string | null;
  format: FileFormat | null;
  dirty: boolean;
  message?: string;
}

export interface Choice {
  key: string;
  label: string;
}

export type LookupResult =
  | { kind: 'items'; items: CslItem[]; source: string }
  | { kind: 'choices'; token: string; choices: Choice[]; source: string }
  | { kind: 'error'; error: string };

export interface StyleInfo {
  id: string;
  title: string;
}

export interface RenderResult {
  html: string;
  /** The style actually used (falls back to APA if the chosen style cannot be loaded). */
  style: string;
  error?: string;
}

export interface SaveStatus {
  state: 'saved' | 'saving' | 'error' | 'dirty' | 'untitled';
  filePath: string | null;
  format: FileFormat | null;
  error?: string;
  at?: number;
}

export type MenuCommand = 'add-manual' | 'focus-search' | 'settings' | 'copy-bibliography' | 'help';

export interface Api {
  getState(): Promise<{ doc: DocState; settings: Settings }>;
  setItems(items: CslItem[]): Promise<void>;
  lookup(query: string): Promise<LookupResult>;
  lookupChoose(token: string, key: string): Promise<LookupResult>;
  render(items: CslItem[]): Promise<RenderResult>;
  copyBibliography(): Promise<void>;
  copyCitation(ids: string[]): Promise<string>;
  listStyles(): Promise<StyleInfo[]>;
  setStyle(id: string): Promise<{ ok: boolean; error?: string }>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  testTranslationServer(which: 'online' | 'custom' | 'docker', url?: string): Promise<{ ok: boolean; message: string }>;
  startDocker(): Promise<{ ok: boolean; message: string }>;
  verifyAll(): Promise<void>;
  openExternal(url: string): Promise<void>;
  newCitationKey(item: CslItem, existing: string[]): Promise<string>;
  onDocument(cb: (doc: DocState) => void): void;
  onStatus(cb: (s: SaveStatus) => void): void;
  onMenu(cb: (cmd: MenuCommand) => void): void;
  onSettings(cb: (s: Settings) => void): void;
  onVerifyProgress(cb: (p: { done: number; total: number; running: boolean }) => void): void;
}
