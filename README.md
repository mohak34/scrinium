# Scrinium

Self-hosted notes app. Notes are markdown files in a folder on the server, edited in the browser with an Obsidian-style live preview. Sign-in is Google OAuth, limited to the emails in `ALLOWED_EMAILS`.

## What it is

Every note is a `.md` file under `VAULT_DIR`. You can edit, back up, or move notes without the app. SQLite holds everything else: the search index, note history, tasks, share links, sign-ins, and API tokens.

The editor is CodeMirror 6. It hides markdown syntax and shows it again on the line the cursor is on. Recently opened notes appear immediately and check for server changes in the background; unsaved text takes priority. Pasted or dropped files go to an `attachments` folder inside the note's project, or at the vault root for notes outside a project; Settings > Attachments changes that. To add files or whole folders from your computer without a note, drag them onto a folder in the sidebar, or right-click a folder and pick Upload files.

Tables stay rendered while you edit them. Click a cell to edit its markdown in place. Tab and Shift+Tab move between cells, Enter moves down a row (adding one at the bottom), and arrow keys cross cell edges. In a column that repeats a value, like a status column, opening a cell lists the column's values to pick from, and typing filters them. With vim motions on, j and k move between rows and `i` or `a` edits the cell. The palette adds and deletes rows and columns, aligns and sorts columns, and has "Table: edit as markdown" for the raw lines.

PDFs in the vault open beside the editor: click one in the file tree, or Ctrl+click a link to it in a note. Highlights, drawings and text notes are saved into the PDF file itself as standard annotations, so any other PDF reader shows them.

Notes you are done with can be archived from the note menu, the file tree (right-click, or the box icon on a hovered note), or the palette. Archived notes leave the tree and normal search but stay on disk under `.archive/` and are searchable from the Archive view (the box icon beside the trash). Emptying the trash never touches the archive. The Review tab lists stale notes (untouched for a while, nothing links to them, no task, share link or pin) to archive or trash in bulk. The Unused files tab lists attachments whose name no note mentions, to trash in bulk. Moving or renaming a note, folder or file rewrites the relative links that pointed through it, so images keep loading. Archiving a note removes its share links.

**Settings > Shared links** lists every public share link, grouped by note. From there you can copy a link, add, change or remove its password, revoke it, or open the note. New links are still made from a note's Share button.

A project is a folder at the vault root with its own notes, pins and board. Everything outside a project is Quotidian. The notes sidebar shows all projects as sections, or one project at a time from the switcher at its top, where search then stays inside that project. Pin a note in its project or everywhere. Make a project from the switcher, a right-click in the sidebar, the palette, or the + on the Board's tabs; any top-level folder can become one. The Board has a tab per project plus All and Quotidian. A project's Inbox is its backlog and stays on its own tab. Its tasks show on All, the task list and the calendar once they move to This week or later, or get a date. On All, the Board can split its columns into one lane per project.

## Getting started (local)

Copy `.env.example` to `.env` and fill it in:

```dotenv
VAULT_DIR=./vault
DATABASE_PATH=./data/scrinium.db
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=<openssl rand -base64 32>
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
ALLOWED_EMAILS=you@gmail.com
```

Add `http://localhost:5173/api/auth/callback/google` to the redirect URIs of the Google OAuth client. Then start the app:

```bash
bun install
bun run dev
```

The app runs at `http://localhost:5173`. It creates the auth tables on first start.

## Connecting an agent

The MCP server is at `https://<your-host>/api/mcp`. Agents that take a header (Codex, opencode, Claude Code) use a token: create one in **Settings > Agents** and give the agent the URL and the header `Authorization: Bearer <token>`. Apps that only offer OAuth (ChatGPT, claude.ai connectors) take just the URL: they send you to Google sign-in, then to a consent page in Scrinium where you allow or deny the connection. Each token's **Activity** button lists the last 50 changes the agent made through MCP tools in the last 30 days. Direct API calls, like a `curl` upload, are not listed.

Every save to a note, yours or an agent's, is kept in the note's **History** (the note's `...` menu, or "Note history" in the palette): who wrote each version, a diff against the current text, and Restore. Saves by the same author within 5 minutes fold into one version, and each note keeps its last 50. An open note picks up an agent's change within a few seconds and briefly highlights the changed lines. If you have unsaved typing when the change lands, your text saves to the note and the agent's version is kept as `<name> (conflict).md` and in History.

The server has these tools:

- Notes: `list_notes`, `search_notes`, `read_note`, `create_note`, `update_note`, `edit_note`, `append_to_note`, `move_note`, `create_folder`, `delete_note`, `list_trash`, `restore_from_trash`, `archive_note`, `list_archive`, `unarchive_note` (`search_notes` takes `include_archived` and `folder`)
- Shares: `share_note`, `list_shares`, `revoke_share`, `set_share_password`
- Files: `list_files`, `upload_attachment`, `read_attachment`
- Tags and links: `list_tags`, `find_notes_by_tag`, `get_backlinks`
- Tasks: `list_tasks`, `get_task`, `create_task`, `update_task`, `delete_task`, `link_task_to_note`, `unlink_task_from_note`, `get_agenda`
- Projects: `list_projects`, `create_project`, `remove_project` (`list_tasks` takes `project`, `""` for Quotidian)

`list_notes` returns 50 notes per page by default. Use `folder` to include only that folder and its subfolders. `list_tasks` returns 30 summaries per page by default. `query` still searches task details. Set `include_detail: true` for full tasks, including creation and update times and null fields.

Both tools apply filters before paging. Set `limit` to 1–100 and start at `offset: 0`. When a page contains `limit` items, add `limit` to `offset` and request the next page with the same filters.

## Deployment

Scrinium runs as one Node process behind Caddy. Build it with `bun run build`. The output goes to `build/`, and `node build/index.js` starts it.

`deploy/` has the systemd unit (`scrinium.service`), the Caddy config (`Caddyfile`), and a backup script (`backup.sh`). A push to `main` deploys through `.github/workflows/deploy.yml`.
