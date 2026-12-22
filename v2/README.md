# Bibliographer

A Windows desktop bibliography maker that works like [ZoteroBib](https://zbib.org), with one addition:
it can keep a bibliography **file** (BibTeX by default, or BibLaTeX, RIS or CSL-JSON) open and write every change to it
straight away, so a LaTeX project, Pandoc or another reference tool always sees the current list.

## What it does

- **Add a source** by pasting a URL, DOI, ISBN, PMID, arXiv ID or a title and pressing **Cite**
  (or just paste anywhere in the window). Title searches show a list to pick from.
- **Edit items** (double-click an entry or use ✎): item type, creators (author, editor, translator…), all common fields,
  and the citation key used in the `.bib` file.
- **Pick a citation style**: the 15 most common are in the menu, and **Other styles…** searches all 10,000+ styles in the
  [Zotero Style Repository](https://www.zotero.org/styles). Styles are downloaded once and cached for offline use.
  The bibliography language can be changed too.
- **Copy to Clipboard** copies the formatted bibliography as rich text and plain text; ❝ copies one in-text citation.
- **Undo** a delete or an addition from the notice at the bottom.

### Files and live auto-save

| Command | What happens |
| --- | --- |
| **File › Open…** (Ctrl+O) | Opens a `.bib`, `.ris` or `.json` (CSL-JSON) file. From then on it is the live file. |
| **File › Save As…** (Ctrl+Shift+S) | Writes the bibliography to a new file and makes that the live file. The format comes from the extension. |
| **File › Save** (Ctrl+S) | Writes now (only needed when auto-save is off, or to overwrite after a conflict). |
| **File › Auto-save to Open File** | On by default: every addition, edit or deletion is written to the file within a quarter of a second. |
| **File › Write .bib Files As** | BibTeX (default) or BibLaTeX field names for `.bib` files. |
| **File › Import Items from File…** | Adds the items of other files to the current bibliography. |
| **File › Export Formatted Bibliography…** | Saves the formatted list as HTML or plain text. |

The pill at the top right shows the live file, its format and whether it is saved. Writes go to a temporary file that
then replaces the original, so a crash never leaves a half-written file.
If another program changes the open file (an editor, `git pull`, a sync tool), Bibliographer reloads it. If the
changed file can't be read, auto-save pauses so your edit isn't overwritten.
With no file open, the "untitled" bibliography is still kept between sessions, as on zbib.org.

Converting between formats goes through CSL-JSON (via [Citation.js](https://citation.js.org)), so fields
that have no equivalent in the other format can be lost. Existing citation keys are kept.

### Checking and correcting citations

When you open a file (or choose **Edit › Check and Correct All Citations**, or press **Check Citations**), every entry is
compared with published records: its DOI or ISBN if it has one, otherwise a Crossref search on its title, authors and
year. Entries that clearly match are corrected (the citation key is kept); entries that can't be matched are shown in
red with the reason. Before the first correction the original file is saved as `<name>.before-check.bak`.
After that, the style menu formats every entry the same way. The ↗ button on an entry opens the paper (its DOI or URL)
in your browser.

### Lookup sources (File › Settings)

- **Zotero online**: the translation-server zbib.org uses (on by default). Lookups are sent to Zotero.
- **Other server**: any translation-server address, e.g. `https://translate.manubot.org`.
- **Local Docker**: `zotero/translation-server` on `localhost:1969`. **Start** runs it in Docker Desktop for you.

Each has a **Test** button; the **?** button explains them.

## Where citation data comes from

ZoteroBib sends lookups to Zotero's [translation-server](https://github.com/zotero/translation-server), which runs
Zotero's site translators. Bibliographer does the same when a server is configured (**File › Settings…**), and otherwise,
or when the server has no answer, uses built-in lookups:

| Input | Built-in source |
| --- | --- |
| DOI | doi.org content negotiation (Crossref, DataCite, mEDRA…) |
| arXiv ID or URL | DataCite (`10.48550/arXiv.<id>`) |
| ISBN | Open Library, then Google Books |
| PMID | PubMed E-utilities (and the article's DOI when there is one) |
| Other URL | the page's own metadata: `citation_*` tags, Dublin Core, Open Graph, JSON-LD (and its DOI if it has one) |
| Title | Crossref and Open Library search |

The built-in lookups are good for scholarly sources. For news sites, library catalogues and other web pages,
a translation-server gives much better results. Two ways to get one:

- **Run it locally** (needs [Docker Desktop](https://www.docker.com/products/docker-desktop/)):
  ```powershell
  docker run -d -p 1969:1969 --restart unless-stopped --name translation-server zotero/translation-server
  ```
  The default setting, `http://localhost:1969`, then works with no changes. If nothing is running there, Bibliographer
  falls back to the built-in lookups.
- **Use a public instance**: `https://translate.manubot.org` (run by the Manubot project) answered in testing in
  December 2026. Zotero doesn't provide a public endpoint for other apps.
  Your lookups are sent to whichever server you choose.

## Building

You need **Node.js 20 or newer** (with npm). Everything else is installed by npm.

```powershell
cd D:\ZoteroBibApp
npm install
```

Run it in development:

```powershell
npm start
```

Build the Windows installer and a portable exe:

```powershell
npm run dist
```

This type-checks, bundles the code with esbuild, and runs electron-builder. It writes to `release\`:

- `Bibliographer-Setup-0.1.0.exe`: an installer (per-user, no admin needed; you can choose the folder)
- `Bibliographer-Portable-0.1.0.exe`: a single exe that runs without installing
- `win-unpacked\Bibliographer.exe`: the unpacked app

The exes aren't code-signed, so Windows SmartScreen will warn the first time ("More info › Run anyway").
To sign them, set `CSC_LINK` / `CSC_KEY_PASSWORD` for electron-builder.

`npm run dist:dir` builds only `release\win-unpacked` (quicker for testing).

### Project layout

```
src/main/main.ts       window, menus, open file, live auto-save, file watching, IPC
src/main/citation.ts   Citation.js wrapper: parse/write BibTeX, BibLaTeX, RIS, CSL-JSON; CSL rendering; citation keys
src/main/lookup.ts     identifier detection, translation-server client, built-in metadata lookups
src/main/styles.ts     CSL style and locale download and caching
src/preload/preload.ts the API the window can use (context-isolated, sandboxed)
src/renderer/          the UI (plain TypeScript, no framework)
build.mjs              esbuild bundling
build/icon.*           app icon
```

Settings, cached styles and the untitled bibliography are kept in `%APPDATA%\Bibliographer`.

### End-to-end check

`BIBLIOGRAPHER_SMOKE=<folder>` makes the app run a scripted session and quit: it saves to a live `.bib`, looks up a DOI and
an ISBN, edits an item, simulates another program editing the file, switches to IEEE, then writes RIS. Screenshots and
the file contents go to `<folder>`. Set `BIBLIOGRAPHER_USERDATA` to a temporary folder so your own settings aren't touched.

```powershell
$env:BIBLIOGRAPHER_USERDATA="$env:TEMP\bibliographer-test"; $env:BIBLIOGRAPHER_SMOKE="$env:TEMP\bibliographer-smoke"; npx electron .
```

## Credits

Modelled on [ZoteroBib](https://github.com/zotero/bib) by the Corporation for Digital Scholarship. Citation formatting by
[Citation.js](https://citation.js.org) and [citeproc-js](https://github.com/Juris-M/citeproc-js), styles from the
[Zotero Style Repository](https://www.zotero.org/styles) (CC BY-SA 3.0), locales from the
[CSL project](https://github.com/citation-style-language/locales).
