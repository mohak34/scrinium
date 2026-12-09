# Scrinium

Scrinium is a self-hosted, Obsidian-style notes app. SvelteKit 5 + CodeMirror 6
live-preview editor, notes stored as plain markdown files on disk, a sqlite
metadata cache, and a Google-OAuth-gated login. It is a lightweight, single-user
(allowlist multi-user) app that you deploy on your own box.

You can think of Scrinium as "notes that stay plain files." No lock-in, no
database as the source of truth, no service you can't reach into with a text
editor.

## What makes Scrinium special?

It is a small app on purpose. The entire live-preview engine lives in one file.
We guard the things that make it pleasant.

**1. Plain files are the source of truth.** Every note is a `.md` file in
`VAULT_DIR`. If you can read the filesystem you can read the notes. Backups,
search, and migration are all just file operations. Never build a feature on
the sqlite metadata cache as if it were authoritative.

**2. Live preview without the lock-in.** The editor is always plain markdown
under the hood. We render decorations on top of it — bigger headings, hidden
`**` marks, clickable checkboxes — and hide/reveal marks based on where the
cursor is. Move onto a line and the raw markdown reappears so you can edit it;
move away and it hides again. That is the whole trick, and it is the single
most important rule in this codebase (see "Ways to hurt yourself").

**3. Thin by default, expandable by design.** No graph view, no backlinks, no
plugin marketplace, no real-time collaboration. The architecture (plain files,
thin REST API, session auth) is set up to support future clients — desktop,
mobile, integrations — without a rewrite. It just does not ship them yet.

## A note from the maintainer

Build the smallest thing that makes the behavior unsurprising. Do not add
machinery because it looks architecturally impressive. `yagni` is a feature.
If a rule in this file fights the change you are making, say so loudly and get
a human sign-off before breaking it.

The rest of this file is meant to help you navigate the code and make changes
effectively. Treat it as good defaults, not hard laws — a human's explicit
instruction overrides anything here.

## A small glossary

- **you** means the agent reading this file.
- **we / the maintainer** means the person who runs Scrinium.
- **note** means one markdown document in the vault.
- **vault** means the root directory that holds all notes and attachments
  (`VAULT_DIR`; every server read/write resolves inside it).
- **live preview** means the editor showing decorations that style or hide raw
  markdown instead of a separate rendered pane.
- **mark** means a piece of markdown that renders to something prettier
  (a `#`, `**`, `[x]`, a bullet) and can be hidden.
- **decoration** means a CodeMirror `Decoration` (mark, replace, or widget)
  produced by `livePreview.ts`.
- **preview mode** means the full-preview state where every line renders with
  its marks hidden regardless of the cursor. Entered with Escape, exited by
  clicking in the editor.
- **the VPS** means the production box running the app (see Deployment).

## Ways to hurt yourself

Scrinium is small, but there are a few footguns specific to it.

1. **Dropping the `!active` guard.** Hideable marks (and the task checkbox
   widget) are gated with `!active` — only hidden when the cursor is off the
   line. Remove that guard and the caret can no longer travel across the raw
   mark (seen once, the task-checkbox bug, commit `dd206ec`). Every new
   hideable element keeps the guard, or it is a regression. Tables are
   the one exception: they never show raw on cursor lines, the cell
   editor gives each cell its raw source instead (tableBlock.ts).
2. **Treating the note cache as authoritative.** `note_meta`, `note_fts`
   and `note_docs` cache the vault (recent notes, search). Everything else
   in `data/scrinium.db` (note history, tasks, projects, shares, tokens,
   auth) is the only copy: never delete the file. If the cache drifts, stop the app, run
   `node -e "const d=require('better-sqlite3')(process.argv[1]);d.exec('DELETE FROM note_meta; DROP TABLE note_docs')" data/scrinium.db`
   from the app directory and start it; boot clears the search index and
   the first search rebuilds it from the vault. Never let a feature depend
   on the cache being present or correct.
3. **Committing secrets.** `.env` is gitignored for a reason. `ALLOWED_EMAILS`
   plus `BETTER_AUTH_SECRET` gate the whole deployment. Never log or commit
   them.
4. **Breaking the title ↔ filename sync loop.** For `.md` notes the first `# `
   heading and the filename are kept identical. Heading to filename is
   `scheduleTitleSync` in `src/lib/stores/vault.ts`; filename to heading is
   `retitle` in frontmatter.ts, applied by the server on every move and by
   `renameNote` to the editor's live text. Both directions guard against
   loops by comparing sanitized values before acting (`retitle` only
   touches a title that was the old filename); a rename also flushes
   pending saves first. Every move, from the UI or MCP, is the notes PATCH
   route: `renamePath` moves the file and its database rows in one vault
   lock. Don't add a second path that renames notes without going through
   `renameNote` on the client (moves included), or tabs/pins/activePath and
   queued saves drift. A rename of the open note moves
   `shownNote()` with it, so the page keeps the editor instead of reloading.
5. **Bypassing the bin indexes.** Deletes move files into `VAULT_DIR/.trash/`,
   archiving into `VAULT_DIR/.archive/`, flat as `<stamp>-<name>`, with the
   original path in that bin's `.index.json`. Both bins go through
   `moveIn` / `restore` / `archiveToTrash` in `src/lib/server/bins.ts`,
   which also move task links to the bin path and back, drop share links
   and metadata, and keep archived notes in the search index under their
   `.archive/` path (search leaves them out unless `scope` asks). If you
   touch bin internals, keep the index in sync or restore falls back to
   guessing from the name. Emptying the trash never touches the archive.
   The notes API reads dot paths (so archived notes open read-only) but
   refuses to write to them.
6. **Vertical margins on block widgets.** CodeMirror measures block widgets
   without their margins, so `margin: X 0` on `.cm-math-block` / `.cm-image`
   desyncs the height map — gutter numbers, cursor coords and arrow targets
   all shift below the widget, compounding per block. Put spacing in padding.
7. **Autosave is a per-path queue.** `scheduleSave` keys unsaved text by
   note path; saves run one at a time, each sends the note's text as of
   that moment, and failed ones retry. Renames, deletes and content
   rewrites run inside that same queue via `afterSaved`, which writes
   pending text first and skips the change when a save failed; saves typed
   meanwhile wait, so they never hit a path that is mid-rename or
   mid-delete. Content rewrites (properties, link conversion, title sync)
   go through `rewriteNote`: the note in the editor is rewritten in the
   editor's live text and autosaved like typing, never by pushing a
   server-derived copy over it. `flushSave()` resolves false on a failed
   write - anything else that reads the server copy must check it. The editor is
   one view for every note: a note switch goes through `showNote`, which
   paints pending or in-flight text immediately, otherwise one of the last
   20 server snapshots (text and version), then revalidates outside the save
   queue. Pending text wins even when a save fails. Renames, deletes and
   rewrites clear the snapshots and block reads until their queued change
   finishes; a read invalidated by a write or mutation (`writtenAt`,
   `changedAt`, `changing`) retries in the queue. Late or aborted reads
   never replace text or advance its version. Each switch uses
   `setDoc(text, true)`, which also drops undo history; background updates
   use the editor host's `replace` without resetting the cursor. Keystrokes
   save to `shownNote()`, which lags `activePath` until the load lands. A
   load the user already left is skipped; a failed load of the selected
   note sets `activePath` back to `shownNote()` (or none), so the chrome
   never names a note other than the one being typed into.
   Saves are version-checked: every note read or write answers with
   `X-Note-Version` (a hash of the text), the browser keeps it per path
   (`versions` in stores/vault.ts) and sends it back as `If-Match`.
   `saveNote` in server/vault.ts compares inside the vault lock: a note
   changed elsewhere (an agent, the phone, another tab) is kept as
   `<name> (conflict).md` and the tab's text still saves; a note moved or
   trashed elsewhere gets the text as that copy and the editor follows it,
   so a stale tab never recreates it. The rename response carries the new
   versions of the notes it relinked, so this tab's own moves never
   conflict. Every 3 s while the tab is visible, and on window focus,
   `refreshShown` loads the open note's newer server copy (an agent's
   edit) outside the save queue, so a slow poll never holds up autosave.
   It applies only if the shown note, its version and its write/mutation
   stamps still match and nothing is pending or being written. It updates
   the snapshot too, and the editor flashes the
   changed lines (`setDoc(..., flash)`, the yank flash's field). Writes without `If-Match` (the
   phone) overwrite; MCP rewrites send a strict `If-Match` and retry. A client path that PUTs a note goes through
   `putNote` and `saved`, or it loses track of the version.
8. **Path prefixes in SQL use `under()` from db.ts**, not `LIKE 'x/%'`
   (case-insensitive, `_` and `%` are wildcards).
9. **Note writes are booked in history.** `writeNote`, `saveNote` and
   `createNoteFile` take a `book` callback run inside the vault lock; the
   notes PUT route passes `history.record` (`src/lib/server/history.ts`,
   table `note_versions`) with the author: the session's email, the agent
   token's label (`Phone` without one) or the OAuth app's name. A write
   over text the history never saw keeps that text first as an
   unattributed version. Same-author writes within 5 minutes of the
   version's start fold into it; `X-Note-Restore: 1` (`restoreVersion` in
   stores/vault.ts) always starts a new one. 50 versions per note. History
   rows follow renames and bins like task links (`history.rename`) and are
   dropped on purge. A new server path that writes a note's text goes
   through these functions, or its change shows up as unattributed.
10. **Vault mutations go through `withVaultLock`** in `src/lib/server/vault.ts`.
   Writes, mkdirs, renames, trash, restore and purge run one at a time, so a
   "target is free" check and the move onto it can't be split by another
   request (`fs.rename` silently replaces files). A new function that
   changes the vault takes the lock; locked functions never call each other,
   or the queue deadlocks. The lock is per process: one app process per
   vault.

## Commands

Use `bun` (never npm/yarn) for dev tooling. The lockfile is `bun.lock`.

- `bun run dev` — dev server on `http://localhost:5173`. Bounces to `/login`.
  With `DEV_LOGIN_EMAIL` set (plus `VAULT_DIR`/`DATABASE_PATH` pointing at
  a throwaway vault) it signs every request in as that email, for previews
  Google sign-in can't reach. Dev only: builds ignore it.
- `bun run check` — the gate: `svelte-kit sync && svelte-check`. Must be
  0 errors / 0 warnings before committing.
- `bun run test` — `node --test` over `src/**/*.test.ts` (Node's own
  runner). Pure modules import with `.ts` extensions. The vault-store tests
  load through Vite without listening on a port, with controlled requests
  to check note-switch and autosave races.
- `bun run build` — production build via `@sveltejs/adapter-node` → `build/`,
  run with `node build/index.js`.
- `bun run preview` — preview the production build locally.
- `bun install` — install / sync dependencies.

## The live-preview editor — how it works

`src/lib/editor/livePreview.ts` is the heart of the project. The document is
always plain markdown. On every edit or cursor move it re-walks the Lezer
syntax tree and, node by node, decides whether to:

- **style in place** (`Decoration.mark`) — e.g. bigger heading text,
- **hide it** (`Decoration.replace`) — e.g. the `**` around bold,
- **swap for a widget** (`Decoration.widget`) — e.g. a clickable checkbox.

Core rule (Obsidian's): a mark is only hidden "unless the cursor is on that
line". Marks use an `active` / `isLineActive` check; hidden elements are gated
with `!active`. Preview mode (`previewOn`, entered with Escape) renders all
lines with marks hidden regardless of the cursor.

Task checkboxes: `TaskMarker` → `CheckboxWidget`. The checkbox replacement
must be `!active`-gated too — when the cursor is on a task line the raw
`[ ]` / `[x]` stays editable so the caret can cross the bracket (commit
`dd206ec`). Extend `HIDEABLE_MARKS` / add Lezer node-name cases to cover more
markdown.

State channels you will touch:
- `previewModeEffect` / `previewOn` (Enter preview = Escape; click to exit)
- `noteDirEffect` / `noteDirField` — the note's folder for resolving relative
  image URLs so the decoration set rebuilds when the note changes.

## Where code lives

- `src/lib/editor/` — live preview (`livePreview.ts`, read this first),
  markdownSetup.ts (CM6 language + theme + code/math highlight themes),
  callouts.ts (shared Obsidian `> [!note]` parser: kinds, aliases, icons,
  `findCallouts`; editor boxes via line decos + `!active` hides, print
  rewrites blockquotes post-restore so math/code inside keep rendering),
  wikilinks.ts (shared `[[link]]` parse/resolve, `[[#heading]]` for the
  note itself, `wikiTargetFor` (shortest unambiguous way to write a link),
  `wikilinkNewPath` (where an unresolved link creates its note, folders
  included); the editor pill `WikilinkWidget` and its click-to-open/create
  live in livePreview.ts - a heading link opens through `openNoteAt`, which
  jumps once `showNote` lands,
  fed the note list by `wikiCtxField` there; `[[` completion in
  wikiComplete.ts),
  frontmatter.ts (shared YAML `---` props: parse, `effectiveTitle`
  fm-title > body-heading > filename, `setEffectiveTitle` same-source
  rewrite, `frontmatterTags`, `updateFrontmatterBlock`; imported by the
  server title indexing too - title sync/indexer must never read line 1
  raw or a propertied note titles itself `---`),
  tags.ts (shared `#tag` parse skipping fm/fences/`[[...]]`; `#`
  completion in tagComplete.ts, census in `/api/tags`),
  CodeEditor.svelte (editor view; editor settings are reconfigurable via
  CodeMirror `Compartment`s; Tab indents via `indentWithTab`; math blocks
  reveal source when the cursor is on an adjacent line so arrows never
  have to cross hidden lines; vim motions via `@replit/codemirror-vim` in
  a `Compartment` gated by `settings.editor.vimMotions`, its code
  imported the first time the toggle is on (`cmOf` is null until then) - insert-mode
  helpers bail out in normal mode via `inVimNormal`, editor Esc drops to
  normal mode, normal-mode Esc enters preview, and app-level Esc exits
  preview via `exitPreview` so keyboard flow never strands on the mouse;
  no CodeMirror status panel - the mode lives at the right end of the app
  StatusBar next to the save state (shared `stores/vim.ts`; caret position
  comes from `stores/editor.ts`), notice toasts and a `/`+`:` command line
  are editor chrome driven by vim's dialog/mode-change signals),
  mathBlock.ts (display math as a StateField: ```math fences + own-line
  `$$`, block replaces; ranges shared via mathRanges.ts so inline `$`
  in `livePreview.ts` never overlaps a block replace),
  frontmatterBlock.ts (the `---` properties as a key/value block widget
  while the cursor is outside them, raw dim YAML inside; a note switch
  parks the cursor past the block so it opens rendered),
  mathRender.ts (KaTeX for the math widgets, imported with its CSS on
  the first widget drawn; a widget shows its source until then),
  mathComplete.ts (`\command` completion source, math regions only),
  mathSnippets.ts (Tab word/subscript and Space fraction triggers),
  tableBlock.ts (top-level GFM tables as a StateField like mathBlock:
  the table is always one block widget rendered by the lazy-loaded
  renderNote.ts and drawn as a grid (theme in markdownSetup.ts), and
  editing is per cell. Columns are measured once and laid out fixed
  (`layoutColumns`; columns keep their own width and an empty filler
  column takes the spare room and holds the `+` new-column button, a
  table wider than the note scrolls), so opening a cell never resizes anything.
  Dragging a header's right edge sets that column's width and
  double-click fits it to its content (`resizeColumn`); the width is
  saved as `cols[i].width` in the settings line. When
  the main selection sits in a cell, `syncCell` mounts a small nested
  EditorView over that td (the rendered content keeps the cell's size)
  for the cell's raw source; its edits are written back to the main doc as
  one transaction each (same userEvent, so undo groups like typing and
  runs through the main history), and the widget skips rendering and repainting for
  its own echo. Closing an edited cell redraws only that cell (`patchCell`);
  the header, a changed row order and a status value not in the column's
  `options` (it can recolor the others) repaint the table. A cell view is reused through transactions, detached while
  closed and destroyed with the main editor; constructing a view or calling
  `setState` remounts the shared stylesheet and restyles the whole note.
  The date picker uses a compartment, and completion contexts update through
  their effects. Closing an unchanged cell keeps the rendered DOM; a filtered
  table repaints on selection only when its displayed row order changes.
  A column that repeats a value offers the column's
  values as completions in that cell editor (`columnChoices`, read once per open cell), so a
  status column edits like a select with nothing declared; status
  choices carry their color dot and a new value offers `Add "x"`. Date
  and deadline cells open a month picker (`datePicker`, a CM tooltip on
  the cell editor) instead of completions. The cell editor also
  completes `[[` and `#` (the note's sources, fed copies of its
  `wikiCtxField`/`tagCtxField`); the note's own completions skip tables
  (`outsideTables` in markdownSetup.ts), or they open at the widget's edge. Ctrl+click
  opens links and wikilinks from the rendered cell or the cell editor
  (`followWikilink`/`openUrl` in livePreview.ts). Tab/Enter/arrows step cells via the main selection;
  typed `|` is escaped. In vim normal mode the cell is only outlined
  and j/k move by row (vim's own j/k jump over the widget); `i`/`a`
  open it through `tableVim`, a facet CodeEditor provides. Row/column/
  align palette commands rewrite the whole table through
  `readTable`/`writeTable` in tableRanges.ts; "Table: edit as markdown"
  shows the raw lines, settings line included, until the cursor leaves.
  Column types (text, date, deadline, status, number), sort and filters
  live in one `<!-- scrinium-table: {json} -->` line right above the
  table (tableMeta.ts), keyed by column index; the widget hides it,
  renderNote.ts drops it, column commands shift its keys. They are set
  from the header menu (a click on the header; Shift+click edits it,
  Rename does too), the toolbar's Sort and Filter menus (`tableMenu`, a
  facet CodeEditor provides to open a ContextMenu) and the palette sort
  commands. Sort and
  filter are a view: `tableView` orders the rendered rows, the markdown
  never moves, and `orders` maps rendered rows back to source rows for
  clicks and row stepping. A filter never hides the row the cursor is
  in, and a row an edit took out of the filter stays too, dimmed, until
  the cursor leaves the table (`keptRows`), so clicking on through a
  table never shifts the rows under the pointer. Text and number columns filter by
  `contains` (`filter[i].text`, typed into `askText`, a small input
  inside the editor DOM so the editor theme reaches it). A column holds
  several contains texts or date ranges, and a row stays when it matches
  any; the filter menu stays open while picking (`keepOpen` on
  its ContextMenu items). The toolbar above the table also counts rows, shows the markdown
  and, below the table, adds a row. Ranges from
  tableRanges.ts so `livePreview.ts` never decorates inside a table),
  docRanges.ts (`perDoc`: a whole-doc scan cached per document and
  syntax tree, so math, table, callout and frontmatter ranges are found
  once per edit however many plugins ask; plus binary-search lookups
  over sorted, non-overlapping ranges - never `.some()` over a range list
  inside a per-match loop),
  yankFlash.ts (mini.nvim-style yank flash: line deco from the vim
  "<N> lines yanked" status notice via the facade dialog signal, read off
  live selection state so a stale range can never paint; also the longer
  `cm-remote-flash` over lines a change from elsewhere replaced),
  formatting.ts.
- `src/lib/server/` — vault.ts (filesystem, path-traversal-safe with
  symlinks followed - `safeResolve` refuses a link out of the vault and
  the walkers skip links - plus the trash and archive bins:
  move/list/restore/purge backed by each bin's `.index.json`, booked
  before the move so a failed index write moves nothing), bins.ts (the bookkeeping around a bin move that routes
  call), db.ts (sqlite cache
  + api_tokens table), shares.ts (public share links: random id → live vault
  path, optional scrypt password hash, 10 wrong guesses per share lock it
  for 10 minutes, optional `expires_at` after which the link and its
  images answer like a revoked one; rename/delete follow the file),
  auth.ts (better-auth, Google, allowlist), indexer.ts (the search
  index scan: the first search waits for it, later ones rescan in the
  background at most every 30 s and drop rows for files gone outside
  the app),
  google.ts (read-only Calendar overlay: refreshes the stored Google token,
  reads every calendar ticked in Google's sidebar with pagination; only a
  revoked grant or missing scope means "reconnect", outages are a 502).
  `src/lib/calendar.ts` keeps all-day events as date-only strings so the
  browser picks the local day - never `Date.parse` a Google `date` on the
  server, it lands a day early west of UTC.
  assets.ts (`assetResponse`: streams a vault file out; only images, PDF,
  audio, video and plain text are served inline, everything else as an
  `octet-stream` download, all under `nosniff` + CSP `sandbox` - a vault
  HTML/SVG served inline would run with the session). Uploads are raw
  bodies (`POST`/`PUT /api/attachments?name=&folder=`, any type, 100 MB;
  no `folder` means `attachments`, `folder=` the vault root)
  streamed to disk by `writeAssetStream` in vault.ts; never buffer one in
  memory, the VPS has 1 GB. SvelteKit drops bodies without a
  `Content-Type`, so uploaders always send one. The 100 MB cap must stay
  under `BODY_SIZE_LIMIT` in `deploy/scrinium.service` (`MAX_UPLOAD_BYTES`
  in assets.ts). `PUT /api/assets/<path>` overwrites an existing non-note
  file the same streamed way (`replaceAssetStream`, atomic rename under
  the vault lock); the PDF pane saves annotations through it. Asset reads
  answer with `X-Asset-Version` (size and mtime); a PUT with it as
  `If-Match` over a file changed since saves as `<name> (conflict).<ext>`
  instead, and the pane keeps saving to that copy.
  `src/lib/attachments.ts` (`isImagePath`, `attachmentMarkdown`,
  `resolveAssetUrl`) is shared by the editor, MCP and share pages.
  mobileAuth.ts (Google ID-token verification + API-token issue/verify),
  mcp.ts (MCP tools for agents; each tool calls the REST routes through
  SvelteKit's in-process `fetch`, so validation and index/link bookkeeping
  live only in the routes - add a tool by wrapping a route, never by
  touching the vault or db directly; write tools call `onWrite` after
  success, which the route records in `agent_actions` for bearer callers -
  a new write tool must call it too).
- `src/lib/stores/` — client state: vault.ts (notes + debounced autosave +
  tabs + title↔filename sync + trash and archive actions), bins.ts (the
  open Archive/Trash/Review view), filetree.ts, actions.ts,
  settings.ts (editor prefs persisted to localStorage), tasks.ts (tasks
  and projects: lists, open drawer, API calls), editor.ts / vim.ts (caret
  and vim mode for the StatusBar), settingsDialog.ts.
- PDFs: `components/PdfPane.svelte` shows a vault PDF beside the editor
  (`stores/pdf.ts` holds its path; the file tree and Ctrl+click on a PDF
  link set it). The root page loads it, and `src/lib/pdf/pdfjs.ts` loads
  pdf.js, only when a PDF opens. pdf.js's fonts, CMaps and wasm decoders
  are bundled through `import.meta.glob` and handed over by file name.
  Highlights, ink and text notes are written into the PDF as standard
  annotations (`saveDocument`) and PUT back over the file after a 10 s
  pause, when the tab hides and on close; there is no sidecar store.
  A failed save on close retries for about a minute, then downloads the
  annotated PDF so nothing is lost. The pane reads the version
  with a HEAD and hands pdf.js the URL with `?v=<version>`: the asset route
  serves byte ranges (the first pages show before the file is down) and
  answers 412 once the file changed, so a pane never mixes two versions.
  Asset reads carry an ETag and `no-cache`, so browsers revalidate (304)
  instead of showing an overwritten file.
  Ctrl+F inside the pane opens pdf.js's own find (`PDFFindController`)
  ahead of the page's Mod+F, which opens the note editor's search. The
  page counter is a page jump; page and zoom per PDF path and the dark
  pages switch (a CSS filter on the page canvas) live in localStorage.
- Note history: `components/HistoryView.svelte` is the full-page view of
  the open note's versions (NoteBar's `...` menu, palette "Note history"),
  mounted by the root page only while open. `GET /api/history?note=`
  lists versions and `&id=` returns one's text; it diffs the version
  against the editor's live text with `src/lib/lineDiff.ts`. Restore is
  `restoreVersion`, a content rewrite like any other.
- `src/lib/print/renderNote.ts` — `renderNoteToHtml`, the one note→HTML
  renderer (markdown-it plus the editor's math, code, callout, wikilink
  and tag parsing). Used by `/print` (NoteBar's Print / PDF) and, on the
  server, the `/s/[id]` share viewer (`openShare` in shares.ts, which
  turns `[[links]]` to notes with their own live link into links); a
  markdown feature that should show up in PDFs and shares goes here as
  well as in the editor. It builds its own GFM parser from
  `@lezer/markdown` and must never import `livePreview.ts`,
  `markdownSetup.ts` or `@codemirror/lang-markdown`: any of them ships the
  whole editor to the print page and the server.
- `src/lib/components/` — CommandPalette, ContextMenu, FileTree, SearchBox,
  Sidebar, TabBar, ShortcutHelp (the `?` overlay), Select and DatePicker
  (the app's own select and date/time field; no native `<select>` or date
  input, they ignore the theme. Select opens ContextMenu under its button.
  Both popups claim their keys in the window capture phase, and the
  settings dialog and bins view leave Esc to an open `.ctx-menu` or
  `.date-pop`), ReminderToasts (the top-right
  reminder panel, mounted in the root layout except on login and share
  pages; every 30 s while the tab is visible it fires what came due with
  `POST /api/tasks/due`, which opens the panel, and reloads every fired
  reminder still open with `GET`. A reminder stays until done, snoozed (a
  new `remind_at` re-arms it) or cleared (`remind_at` null); closing the
  panel leaves them on ReminderBell in the bottom bars, `stores/reminders.ts`).
  CommandPalette is mounted in the root layout too, so Ctrl+K works on
  every app page (`stores/palette.ts`). It searches notes and tasks, adds
  an Inbox task from the query, and holds the global commands; a page adds
  its own (editor formatting on Notes, views on Board) with
  `usePageCommands` from its `onMount`. A new feature that can run from
  the keyboard gets a palette command in one of the two places. The root
  layout also owns the Space leader and the `?` overlay on every page;
  `leader: 'x'` on a page command makes it Space x. `src/lib/keyNav.ts`
  moves focus between task cards and rows (`data-nav` items) on Tasks and
  Board.
  The notes sidebar is split by project (`src/lib/projects.ts`): a
  switcher shows All projects or one, each project is a collapsible
  section (Quotidian, everything outside a project folder, first) holding
  its own pins and its file tree, and global pins sit above them
  under a Pinned band drawn like a project header in plain text color
  (its rows show file and folder icons; project pins keep the pin icon). A
  section folds under its folder path in `collapsedDirs` ("" for
  Quotidian), so its pins fold with it. Each project section is a card
  tinted in its color, and its header is a sticky band in that color
  (the whole card when folded) with its icon inside a ring that fills as the
  project's board tasks get done (done/total beside it) (`projectStyle` in projects.ts; icon and color set
  from the header's right-click menu, stored on the `projects` row, an
  unpicked color comes from the path) so it never reads as a folder. Pins live in `pinnedPaths`; the
  global ones are also in `globalPins`, the rest show in their project's
  section. In one project, search passes `?folder=` to `/api/search`.
  `sidebarDrag.ts` is the sidebar's drag: pointer events, not HTML5
  drag-and-drop. Tree rows move into folders (a section header or its empty
  space means the section's folder). A file dropped on the top or bottom
  half of another file lands right before or after it, moving folders if
  needed; that hand-placed order lives in `fileOrder` (localStorage, like
  pins, in stores/vault.ts) and `inFileOrder` applies it: folders, then
  placed files, then notes, then attachments, so a PDF never sorts in
  between notes. A click on an attachment opens a PDF in the pane, an
  image in the preview and anything else in a new tab (`openAsset` on
  the root page).
  Files and folders dragged in from the computer (native drag events, not
  `sidebarDrag`'s pointer drag) upload into the folder under the pointer
  (`fileDropDir`, highlighted through the `fileDrop` store), keeping the
  dropped folders' structure; "Upload files..." in a folder, section or
  blank-space menu picks files instead. `src/lib/upload.ts` sends notes
  through the notes API and everything else through `/api/attachments`,
  numbering a taken name instead of replacing it. Files upload before
  notes, and each note's markdown links to a file the server renamed
  (sanitized or numbered) are fixed with `relinkNote` first.
  Notes dropped on the Pinned list pin everywhere and on their own
  project's pins pin there. Nothing is inserted mid-drag, so the tree never
  shifts: an empty list is reached through rows already on screen, the
  switcher bar (reads "Pin everywhere") and the note's project header
  (a Pin target in place of its task count). Pins reorder, move into a folder they are dropped on, a pinned
  folder's row and open tree included (all of the row but a thin strip at
  its edges, which reorders when that changes the order), unpinning so they
  show in that folder's tree, and unpin when dropped anywhere else or on the
  folder they already live in; a folder dropped
  on itself does nothing. Targets are found by
  `data-*` attributes under the pointer; the lifted row and its "Move to
  X" label live in Sidebar.svelte. Folders pin like notes and list
  before the pinned notes, opening in place with their own tree. A pinned
  note or folder shows only in its pin list, not in the tree; its pin row
  carries its menu and renames in place. Note rows, pinned or not, show an
  Archive button on hover (`.row-act`, styled in Sidebar.svelte). A pin on a folder that became a project
  is not shown; the project's section stands for it.
  `bins/BinsView.svelte` is the full-page Archive / Trash / Review view,
  mounted (and its code loaded) by the root layout only while open,
  through `openBins(tab, focus?)` (`stores/bins.ts`) from the sidebar footer, the palette, task links and
  wikilinks to archived notes. Each tab is a list plus a read-only
  `NotePreview` (renderNoteToHtml). Review lists stale notes (old, nothing
  links to them, no task, share or pin) from `/api/archive/review` for
  bulk archive or trash. Unused files lists vault files whose name no live
  or archived note contains (a plain text match, so it errs toward keeping)
  from `/api/archive/unused`, to trash in bulk; it flushes saves before
  scanning and scans again before trashing. It swallows keydown like the
  settings dialog.
  `src/lib/archive.ts` holds the archive types and path mapping shared by
  the routes, MCP and the view.
  `src/lib/relink.ts` is the one link scanner: relative markdown link
  destinations (`[t](url)`, `![a](url)`, `[ref]: url`) and wikilinks, found
  with the editor's Lezer parser so code is never touched. `noteLinks`
  lists where a note's links go (backlinks, archive review) and keeps
  each note's last parse by path, so whole-vault scans only reparse
  notes whose text changed. `relinkNote`
  fixes links after a move; wikilinks need resolvers for the vault before
  and after it, since a move can also hand a bare name to another note
  (old links then get pinned by path). `renamePath` in vault.ts runs it
  inside the vault lock over the moved notes, every note linking into the
  move and archived and trashed notes (from their original path); the
  PATCH route reindexes and returns those paths. A restore that lands
  under a new name fixes its own relative links. `renameNote` applies the
  same `relinkNote` to the open note's live text and to queued unsaved
  text, so autosave never writes the old links back. Moves that skip
  `renamePath` leave broken links.
  `settings/SettingsDialog.svelte` is the one settings surface:
  a modal the root layout mounts (and loads) only while open, through
  `openSettings(page)` (`stores/settingsDialog.ts`) from the sidebar footer
  and the palette. Pages: Editor, Keyboard (vim toggle + the shortcut list
  from `src/lib/shortcuts.ts`, shared with the `?` overlay), Attachments,
  Account (Google Calendar status), Devices (phone tokens, the unlabeled
  ones), Agents (MCP URL, labeled agent tokens and their activity),
  Shared links (every share from `GET /api/shares` without `?path`:
  copy, revoke, set or remove the password), About. While open
  it swallows keydown in the capture phase so app shortcuts never fire
  underneath; Esc closes it.
- `src/routes/` — `/` (+page.svelte shell; its server load sends the tree
  and projects with the page, set into the stores after hydration, and
  CodeEditor is a dynamic import so CodeMirror never holds up the
  sidebar), `/login`, `/print`, `/tasks/*`,
  api/{auth,notes,tree,search,assets,attachments,tokens,trash,archive,backlinks,
  tags,tagged,tasks,projects,calendar}.
  `/api/mcp` is the stateless MCP endpoint (streamable HTTP, JSON
  responses) behind the normal /api gate, which takes an agent token or an
  OAuth token from better-auth's `mcp` plugin (auth.ts). OAuth clients find
  it through `/.well-known/oauth-*` (public) and every authorization stops
  at `/oauth/consent`; the hooks in auth.ts force that, since the plugin
  alone skips consent, and delete a token row once it is refreshed, since
  the plugin keeps old refresh tokens working. Mobile-only
  endpoints: `POST /api/auth/mobile` (Google ID token → long-lived API token)
  and `GET /api/notes/manifest` (metadata-only delta sync listing). Sharing:
  authed `GET/POST /api/shares` + `PATCH/DELETE /api/shares/[id]` (PATCH
  sets or, with `null`, removes the password and drops that link's image
  proofs), public
  `GET/POST /api/share/[id]` (+ `/assets/<n>`: the n-th image the note
  references, from `shareImages` in shares.ts - never a vault path) and the `/s/[id]`
  viewer (ShareModal.svelte manages links from the note bar). Open links
  render on the server with the note's title and first line as link
  preview tags; a password link sends nothing about the note until the
  unlock POST returns it rendered. `withHeadingIds` in shares.ts gives the
  rendered headings ids and returns the contents list; a note with 3+
  headings shows it as a side column on wide screens and behind a
  Contents button elsewhere.
- `src/lib/design/theme.css` — the only design tokens: surfaces (`--panel`
  chrome #0b0b0b behind everything, `--bg` #151515 for the inset pane each
  page sits in, `--raise` and `--inset` for cards and wells, `--menu` for
  popups), type roles (`--t-title` .. `--t-micro`), text steps, the Palo Alto
  accent split into `--accent-fill` (solid #175e54 under white text) and
  `--accent` (lifted ink #5db8aa for text, icons, thin lines; the fill is
  unreadable as text on near-black), fonts (`--font-read` and `--font-ui` Geist,
  `--font-mono` JetBrains Mono; the Editor settings' Classic font sets
  `data-font="classic"` on `<html>`, which swaps them to Atkinson
  Hyperlegible Next and Space Grotesk).
  Never fill with `--accent` under text; a selected row or item is
  `--press`. Popups, menus and small dialogs sit on `--menu` with
  `--menu-shadow`, `--r-xl` and no border; inputs are inset (`--inset`
  plus a `--rim` ring).
  Shared classes: `.pane` (the rounded inset page; on Notes the active
  tab is a notch of it, TabBar.svelte), `.well` + `.well-body` (side-column
  cards, PanelSection), `.field` (inset input), `.btn` (ghost) with
  `.outline`, the white `.primary` and red `.danger`, and `.seg`
  (segmented control, `.on` on the current segment). Checkboxes are
  styled globally.
  It also holds the table look of the share/print sheet (`.paper`); the
  editor's table grid is styled in markdownSetup.ts.
- App chrome: `AppSwitcher.svelte` (top-left title on every page; app list in
  `src/lib/apps.ts`, `Ctrl+Shift+1..4` handled in the root layout - plain
  `Ctrl+digit` belongs to editor headings and browser tabs), `NoteBar.svelte`
  (crumbs + preview/download/print/more/Share/right-panel toggle), `StatusBar.svelte`,
  `AppActions.svelte` (the Account chip whose menu holds Settings, Archive, Trash and
  Sign out: notes sidebar, Tasks sidebar, Board footer via `PageFooter actions`; not
  on Calendar),
  `PanelSection.svelte` (right-panel section frame: Outline, Backlinks,
  NoteTasks, NoteFiles (the files the note links or embeds), Tags, FileInfo in that order), `PageFooter.svelte`.
- Tasks: `src/lib/taskModel.ts` is the single list of statuses (`inbox`,
  `todo` = "This week", `doing`, `waiting`, `done`) and priorities,
  shared by the API validation and the UI. Tasks group only by project
  (the old fixed areas became projects at boot via `migrateAreasToProjects`
  in db.ts; the routes ignore an `area` older phone builds still send). Rows live in sqlite (`tasks`,
  `task_links`), not the vault. `waiting_since` is stamped when a task
  enters Waiting and cleared when it leaves; the task routes (and the MCP
  task tools) accept an earlier start, never a future one. `GET /api/tasks?note=` lists tasks linked to a
  note; note renames move `task_links` with the file like shares. A link must name
  a live note and is stored as a clean vault path (`vaultRel`). The client
  queues each task's writes (`queued` in `stores/tasks.ts`) so PATCHes land
  in the order they were made; only the newest edit paints the server row.
  Projects: a `projects` row registers a folder at the vault root, never
  a nested one (`POST /api/projects` creates it; `NewProjectDialog.svelte`
  from the sidebar, the palette or the board's tabs); tasks with no
  project are Quotidian. `tasks.project` holds that folder path, and a note/folder
  rename moves both via `renameProjects`; the PATCH route refuses to move
  a project folder below the root. Rows outlive a trashed folder;
  a restore under a new name moves the ones whose folders came back.
  Subtasks always carry their parent's project: the task routes enforce
  it and `setSubtreeProject` cascades a change on the parent.
  `selectTasks(tasks, view)` in taskModel.ts is the one rule for what a
  view shows (board, list, calendar, `get_agenda`): a project's undated
  Inbox is its backlog and stays off All, a dated task always shows, and
  subtasks follow the same rule. The board's tabs set
  `?project=<folder>` for one project and an empty `?project=` for
  Quotidian (`boardHref`). The calendar shows dated subtasks with their
  parent's title.
  `/tasks` (list + filters), `/tasks/kanban` (project chips, a summary
  line for the selected board - open, done, in progress, overdue, next
  due - then columns or, on All, one lane per project, both drag and
  drop), `/tasks/calendar` (month grid + day agenda, drop to
  schedule) share `TaskDrawer.svelte` docked by `tasks/+layout.svelte`.

## Auth & access

- `ALLOWED_EMAILS` in `.env` is the actual allowlist. Google's consent screen
  only proves who is who; `isAllowedEmail` in `src/lib/server/auth.ts`
  (used by `databaseHooks.user.create`, `/api/auth/mobile`, and
  `hooks.server.ts` on every request for sessions and bearer tokens)
  rejects everyone not listed. Removing an email and restarting the app
  locks out its live sessions and tokens too. Do not remove it.
- **Mobile API tokens**: `POST /api/auth/mobile` verifies a Google ID token
  (audience = `GOOGLE_CLIENT_ID`; the Android app requests its token with
  that ID as `serverClientId`, so no separate Android credential exists) and
  issues a random 256-bit token. Only its SHA-256 hash is stored in the
  `api_tokens` table. API requests send `Authorization: Bearer <token>`;
  `hooks.server.ts` falls back to the token lookup when no cookie session
  exists. Tokens never expire server-side — list and revoke them in
  Settings > Devices (phones) or Agents via `GET/DELETE /api/tokens`.
- **Agent tokens**: the same table. `POST /api/tokens { label }` (browser
  session only) mints a labeled token for an MCP client; the raw value is
  shown once. Phone tokens have no label. `GET /api/tokens/activity`
  lists what an agent token changed (30 days, dropped on revoke).
- **OAuth apps**: MCP clients that signed in (ChatGPT, Claude, OpenCode)
  are listed under Settings > Agents > Connected apps from better-auth's
  `oauthAccessToken` rows (`src/lib/server/oauthApps.ts`, `GET/DELETE
  /api/apps`, browser session only). Their writes log under
  `oauth:<clientId>` (`locals.agent`, set in hooks.server.ts), so the
  activity survives token refreshes; `oauth_app_use` keeps the last use.
  Disconnect deletes the user's tokens and consent for that app.
- Auth gates a shared vault: today all allowlisted users see the same files.
  Per-user vaults are a feature to build, not a config switch.
- Public routes (`/s`, `/api/share`) are allowlisted in `hooks.server.ts`
  with segment-boundary matching — a naive `startsWith` would let
  `/api/share` publicize `/api/shares` and `/s` open `/settings`.

## Verification

- The gate is `bun run check` — keep it at 0 errors / 0 warnings before and
  after a change.
- Live-preview behavior can be exercised headless via CDP against a running
  dev server (port 9222): drive the editor, then assert the mark flips back to
  raw text on the active line.

## Deployment / production facts

- Live at `https://scrinium.mohak.dev` on the VPS (SSH target is the
  `VPS_USER@VPS_HOST` pair stored in the Actions secrets).
- Deploys run through GitHub Actions (`.github/workflows/deploy.yml`): every
  push to `main` typechecks, builds, rsyncs to `/opt/scrinium/app`, runs
  `npm install --omit=dev --legacy-peer-deps` (recompiles native
  `better-sqlite3`), restarts `scrinium.service`, and smoke-tests the site. Secrets used:
  `DEPLOY_KEY`, `VPS_HOST`, `VPS_USER`, `SITE_URL`.
- The rsync excludes `node_modules .git .svelte-kit data vault .opencode
  .env*` — notes and secrets are never shipped.
- systemd unit `scrinium.service` runs `node build/index.js` on
  `localhost:3000` (MemoryMax=500M); Caddy reverse-proxies + Let's Encrypt TLS.
- Fonts ship as packages (`@fontsource-variable/geist`, `atkinson-hyperlegible-next`,
  `space-grotesk`, `jetbrains-mono`). Icons are Material Symbols Outlined
  subset to the names the code uses (`src/lib/design/material-symbols.woff2`,
  loaded by `icons.css`, FILL axis kept for the `.fill` class). After using
  a new icon name, run `uv run scripts/subset-icons.py` (it reads the full
  font from `@material-symbols/font-400`) or the icon shows as its name.
- The vault and `data/` live OUTSIDE `app/` on the box and are never touched
  by deploys.

## Shipping a change

1. **Make and verify the change locally.** Edit and run `bun run check`
   (0 errors / 0 warnings); for editor work confirm the behavior in the dev
   server.
2. **Keep the docs honest.** If the change touches the editor, auth, or
   deployment, update this file (`Where code lives`, gotchas) and the README
   if it is user-facing. Docs ship in the same commit as the code — commit
   messages are short `fix:` / `feat:`.
3. **Commit on a branch, ship through a PR.** One branch per fix or feature
   (`fix/...`, `feat/...`, `docs/...`), never commits on `main`. The PR runs
   no CI (the workflow only triggers on `main`), so step 1's check is the
   gate.
4. **Merging the PR is the deploy.** The maintainer merges; that push to
   `main` runs the deploy workflow. Watch the Actions run, hard-refresh
   `https://scrinium.mohak.dev` so the browser drops the old cached build,
   then delete the merged branch.

**Manual fallback** (only if Actions is broken). From the repo root:

```bash
bun run build
tar -czf /tmp/scrinium-src.tgz \
  --exclude node_modules --exclude .git --exclude .svelte-kit \
  --exclude data --exclude vault --exclude .env --exclude .opencode .
scp /tmp/scrinium-src.tgz $VPS_USER@$VPS_HOST:/tmp/
ssh $VPS_USER@$VPS_HOST \
  'sudo bash -c "cd /opt/scrinium/app && tar -xzf /tmp/scrinium-src.tgz && \
   npm install --omit=dev --legacy-peer-deps && \
   chown -R scrinium:scrinium /opt/scrinium && systemctl restart scrinium"'
```

**Schema (auth/DB) changes:** nothing to run. On startup the `init` hook in
`src/hooks.server.ts` runs better-auth's `getMigrations` (creates missing
auth tables/columns) and `db.ts` adds missing task tables/columns. The VPS
has 1 GB of RAM, so keep heavy installs off it; a deploy only runs the
production `npm install` and a restart.

**Never** `rm -rf`, `chown`, or otherwise touch `vault/` and `data/` on the
VPS during a deploy — those hold the notes. Only `/opt/scrinium/app` is
overwritten.
