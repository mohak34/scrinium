import { posix } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DOING_LIMIT, PRIORITIES, STATUSES, selectTasks } from '$lib/taskModel';
import { attachmentMarkdown, isImagePath } from '$lib/attachments';
import type { ProjectRow, TaskRow } from './db';
import { fromArchivedPath, type ArchiveEntry } from '$lib/archive';
import { projectOf } from '$lib/projects';
import { MAX_SHARE_DAYS } from '$lib/shareExpiry';
import type { PublicShare } from './shares';
import type { VaultEntry } from './vault';

type TrashRow = { trashName: string; originalPath: string; deletedAt: number };

// MCP tools for agents (Muse, Claude, ...). Every tool calls the app's own
// REST routes through SvelteKit's in-process fetch, so validation, search
// indexing, share/task-link rename tracking and the trash index stay in one
// place. The caller's Authorization header rides along on each call.
// onWrite fires after each successful change so the route can keep the
// agent activity log; read-only tools never call it.
type Fetch = typeof fetch;
export type OnWrite = (tool: string, target: string) => void;

const keys = <T extends readonly { key: string }[]>(list: T) =>
	list.map((x) => x.key) as [T[number]['key'], ...T[number]['key'][]];

const Status = z.enum(keys(STATUSES));
const Priority = z.enum(keys(PRIORITIES));
// Offsets are required: the server's clock zone is not the user's.
const When = z
	.string()
	.regex(/(Z|[+-]\d\d:?\d\d)$/, 'Needs a UTC offset, e.g. 2026-10-07T09:00-04:00')
	.refine((v) => !Number.isNaN(Date.parse(v)), 'Not a date')
	.describe('ISO 8601 with offset, e.g. 2026-10-07T09:00-04:00');
const NotePath = z
	.string()
	.min(1)
	.refine((p) => !p.split('/').includes('..'), 'Paths stay inside the vault')
	.describe('Vault-relative path, e.g. "Uni/DSA/Lecture 3.md"');
const pagination = (size: number) => ({
	limit: z.number().int().min(1).max(100).default(size),
	offset: z.number().int().min(0).default(0)
});
const nextPage = 'If the result count equals limit, add limit to offset and request the next page.';

function folderPrefix(folder = '') {
	let start = 0, end = folder.length;
	while (folder[start] === '/') start++;
	while (end > start && folder[end - 1] === '/') end--;
	return start < end ? `${folder.slice(start, end)}/` : '';
}

const INSTRUCTIONS = `Scrinium is a personal notes and tasks app. Notes are markdown files in a vault, addressed by vault-relative path ending in .md. A note's title is its frontmatter "title:" when it has one, else its first "# " heading, and should match the filename. Use [[Note name]] to link notes and #tag for tags.

Tasks live in the app, not in notes. Statuses: ${STATUSES.map((s) => `${s.key} (${s.hint})`).join(', ')}. Keep doing to ${DOING_LIMIT} or fewer. Priorities: ${PRIORITIES.map((p) => p.key).join(', ')}. A task with parent_id is a subtask and always shares its parent's project. Tasks link to existing notes by path.

Tasks and notes group the same way, by project. A project is a folder at the vault root registered with create_project; list_projects shows them. A task's project is that folder name, and the project's notes live inside the folder. Everything else is Quotidian: tasks with no project and notes outside project folders. When a task is about a note in a project folder, give the task that project and link the note. Create a project only when asked. In a project, an undated inbox task is backlog: it shows only on that project's board until it gets a date or another status. Quotidian inbox tasks show everywhere.

Dates are ISO 8601 with a UTC offset. An all-day due date is midnight in the user's local time, e.g. 2026-10-07T00:00:00-04:00. Timestamps in results are UTC.

For "what is on today" questions call get_agenda once. Before creating a task, search with list_tasks(query) to avoid duplicates. delete_note moves notes to the trash, where restore_from_trash can bring them back. archive_note puts a note or folder away without deleting it: archived notes leave the vault tree and plain search, are read-only, and come back with unarchive_note. search_notes with include_archived finds them; read_note reads them by the path it returns.`;

// REST accepts finite timestamps beyond Date's range. toJSON returns null for those.
const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toJSON());
const ms = (v: string | null | undefined) => (v == null ? v : Date.parse(v));

// Agent-facing task shape: readable timestamps, no UI-only columns.
function taskOut(t: TaskRow) {
	return {
		id: t.id,
		title: t.title,
		detail: t.detail,
		status: t.status,
		priority: t.priority,
		parent_id: t.parent_id,
		project: t.project,
		due: iso(t.due_at),
		remind_at: iso(t.remind_at),
		waiting_on: t.waiting_on,
		waiting_since: iso(t.waiting_since),
		linked_notes: t.link_count,
		created: iso(t.created_at),
		updated: iso(t.updated_at)
	};
}

function taskSummary(t: TaskRow) {
	const { detail, created, updated, ...summary } = taskOut(t);
	return Object.fromEntries(Object.entries(summary).filter(([, value]) => value !== null));
}

// Base64 rides inside one JSON request that is parsed whole, so it is held
// in memory several times over. Larger files go through the streaming
// route with curl (see upload_attachment's description).
const MAX_INLINE_BYTES = 5 * 1024 * 1024;

const result = (data: unknown) => ({
	content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data) }]
});

const enc = (p: string) => p.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');

export function createMcpServer(fetch: Fetch, origin: string, onWrite: OnWrite = () => {}) {
	// Throws the route's error message so the SDK reports it as a tool error.
	async function call(path: string, init?: RequestInit): Promise<Response> {
		const headers = new Headers(init?.headers);
		if (typeof init?.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
		const res = await fetch(path, { ...init, headers });
		if (!res.ok) throw await failure(res);
		return res;
	}
	async function failure(res: Response): Promise<Error> {
		const raw = await res.text();
		let msg = raw;
		try {
			msg = JSON.parse(raw).message ?? raw;
		} catch {}
		return new Error(`${res.status}: ${msg}`);
	}
	// Read a note (null when missing), change it and write it back only over
	// the version read, so a save landing in between (the browser, another
	// agent) is never overwritten: the change is applied again to the new
	// text. Resolves whether the note existed.
	async function rewriteNote(path: string, change: (cur: string | null) => string): Promise<boolean> {
		const url = `/api/notes/${enc(path)}`;
		for (let tries = 0; tries < 5; tries++) {
			const res = await fetch(url);
			if (!res.ok && res.status !== 404) throw await failure(res);
			const cur = res.ok ? await res.text() : null;
			const version = res.headers.get('X-Note-Version');
			const guard: Record<string, string> =
				cur === null ? { 'If-None-Match': '*' } : { 'If-Match': version ?? '', 'X-Note-Strict': '1' };
			const put = await fetch(url, {
				method: 'PUT',
				headers: { 'Content-Type': 'text/plain', ...guard },
				body: change(cur)
			});
			if (put.ok) return cur !== null;
			if (put.status !== 409 && put.status !== 412) throw await failure(put);
		}
		throw new Error(`${path} kept changing while it was edited; try again.`);
	}
	const getJson = async <T>(path: string, init?: RequestInit) =>
		(await (await call(path, init)).json()) as T;
	const send = (method: string, path: string, body?: unknown) =>
		call(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
	const readNote = async (path: string) => (await call(`/api/notes/${enc(path)}`)).text();
	const allTasks = () => getJson<TaskRow[]>('/api/tasks');

	const server = new McpServer({ name: 'scrinium', version: '1.0.0' }, { instructions: INSTRUCTIONS });
	const readOnly = { readOnlyHint: true };

	// Notes

	server.registerTool(
		'list_notes',
		{
			description: `List markdown note paths and last-modified times (limit 50, offset 0 by default). ${nextPage}`,
			inputSchema: {
				...pagination(50),
				folder: NotePath.optional().describe('Only notes in this folder and its subfolders')
			},
			annotations: readOnly
		},
		async ({ folder, limit, offset }) => {
			const rows = await getJson<{ path: string; updatedAt: number }[]>('/api/notes/manifest');
			const prefix = folderPrefix(folder);
			const matches = prefix ? rows.filter((r) => r.path.startsWith(prefix)) : rows;
			const page = matches.slice(offset, offset + limit);
			return result(page.map((r) => ({ path: r.path, updated: iso(Math.round(r.updatedAt)) })));
		}
	);

	server.registerTool(
		'search_notes',
		{
			description:
				'Full-text search over note titles and bodies. Returns up to 30 notes with a snippet. An empty query returns recently edited notes. Archived notes are left out unless include_archived is true.',
			inputSchema: {
				query: z.string(),
				include_archived: z.boolean().optional().describe('Also search archived notes (default false)'),
				folder: NotePath.optional().describe('Only notes inside this folder, e.g. a project folder')
			},
			annotations: readOnly
		},
		async ({ query, include_archived, folder }) => {
			const scope = include_archived ? '&scope=all' : '';
			const inFolder = folder ? `&folder=${encodeURIComponent(folder)}` : '';
			const rows = await getJson<{ path: string }[]>(`/api/search?q=${encodeURIComponent(query)}${scope}${inFolder}`);
			if (!include_archived) return result(rows);
			// Archived hits carry their ".archive/<name>/..." path; name the item
			// and where it came from so unarchive_note can bring it back.
			const archive = await getJson<ArchiveEntry[]>('/api/archive');
			return result(
				rows.map((r) => {
					const hit = fromArchivedPath(archive, r.path);
					return hit ? { ...r, archived: true, archive_name: hit.entry.name, original_path: hit.note } : r;
				})
			);
		}
	);

	server.registerTool(
		'read_note',
		{
			description: 'Read a note as raw markdown. Archived notes are read by the ".archive/..." path search_notes returns.',
			inputSchema: { path: NotePath },
			annotations: readOnly
		},
		async ({ path }) => result(await readNote(path))
	);

	server.registerTool(
		'create_note',
		{
			description:
				'Create a new note. Fails if the path already exists. Missing folders are created. Start the content with "# <title>" matching the filename.',
			inputSchema: { path: NotePath, content: z.string() }
		},
		async ({ path, content }) => {
			if (!/\.md$/i.test(path)) throw new Error('Note paths end in .md');
			await call(`/api/notes/${enc(path)}`, {
				method: 'PUT',
				headers: { 'If-None-Match': '*' },
				body: content
			}).catch((e: Error) => {
				throw e.message.startsWith('409') ? new Error(`${path} already exists. Use update_note or append_to_note.`) : e;
			});
			onWrite('create_note', path);
			return result(`Created ${path}`);
		}
	);

	server.registerTool(
		'update_note',
		{
			description: 'Replace the whole content of an existing note. Prefer edit_note or append_to_note for small changes.',
			inputSchema: { path: NotePath, content: z.string() },
			annotations: { destructiveHint: true }
		},
		async ({ path, content }) => {
			await rewriteNote(path, (cur) => {
				if (cur === null) throw new Error(`404: ${path} not found`);
				return content;
			});
			onWrite('update_note', path);
			return result(`Updated ${path}`);
		}
	);

	server.registerTool(
		'edit_note',
		{
			description:
				'Replace one exact snippet of a note, e.g. "- [ ] Buy milk" with "- [x] Buy milk". old_text must appear exactly once.',
			inputSchema: { path: NotePath, old_text: z.string().min(1), new_text: z.string() }
		},
		async ({ path, old_text, new_text }) => {
			await rewriteNote(path, (content) => {
				if (content === null) throw new Error(`404: ${path} not found`);
				const count = content.split(old_text).length - 1;
				if (count !== 1) throw new Error(`old_text found ${count} times in ${path}; it must match exactly once.`);
				return content.replace(old_text, () => new_text);
			});
			onWrite('edit_note', path);
			return result(`Edited ${path}`);
		}
	);

	server.registerTool(
		'append_to_note',
		{
			description: 'Append markdown to the end of a note, creating the note if it does not exist.',
			inputSchema: { path: NotePath, text: z.string().min(1) }
		},
		async ({ path, text }) => {
			if (!/\.md$/i.test(path)) throw new Error('Note paths end in .md');
			const existed = await rewriteNote(path, (cur) => {
				const sep = !cur || cur.endsWith('\n') ? '' : '\n';
				return (cur ?? '') + sep + text + (text.endsWith('\n') ? '' : '\n');
			});
			onWrite('append_to_note', path);
			return result(existed ? `Appended to ${path}` : `Created ${path}`);
		}
	);

	server.registerTool(
		'move_note',
		{
			description:
				'Rename or move a note or folder. Missing folders on the way are created. Links in other notes (wikilinks and markdown links), shares, task links and projects follow it, and a note whose title was its old filename takes the new name as its title. Project folders stay at the vault root.',
			inputSchema: { path: NotePath, new_path: NotePath }
		},
		async ({ path, new_path }) => {
			const to = new_path.replace(/^\/+/, '');
			await send('PATCH', `/api/notes/${enc(path)}`, { newPath: to });
			onWrite('move_note', `${path} -> ${to}`);
			return result(`Moved ${path} to ${new_path}`);
		}
	);

	server.registerTool(
		'create_folder',
		{ description: 'Create a folder (and any missing parents).', inputSchema: { path: NotePath } },
		async ({ path }) => {
			await send('POST', `/api/notes/${enc(path)}`, { folder: true });
			onWrite('create_folder', path);
			return result(`Created folder ${path}`);
		}
	);

	server.registerTool(
		'delete_note',
		{
			description: 'Move a note or folder to the trash. It can be restored with restore_from_trash.',
			inputSchema: { path: NotePath },
			annotations: { destructiveHint: true }
		},
		async ({ path }) => {
			await send('DELETE', `/api/notes/${enc(path)}`);
			onWrite('delete_note', path);
			return result(`Moved ${path} to trash`);
		}
	);

	server.registerTool(
		'list_trash',
		{ description: 'List trashed notes and folders, newest first.', annotations: readOnly },
		async () => {
			const rows = await getJson<TrashRow[]>('/api/trash');
			return result(
				rows.map((r) => ({ trash_name: r.trashName, original_path: r.originalPath, deleted: iso(r.deletedAt || null) }))
			);
		}
	);

	server.registerTool(
		'restore_from_trash',
		{
			description: 'Restore a trashed item to its original path (or a free name next to it).',
			inputSchema: { trash_name: z.string().min(1).describe('trash_name from list_trash') }
		},
		async ({ trash_name }) => {
			const out = (await (await send('POST', '/api/trash/restore', { trashName: trash_name })).json()) as { path: string };
			onWrite('restore_from_trash', out.path);
			return result(out);
		}
	);

	server.registerTool(
		'archive_note',
		{
			description:
				'Archive a note or folder: it leaves the vault tree, plain search and [[link]] completion but is kept (emptying the trash never touches it). Its share links are removed; task links follow it. Bring it back with unarchive_note.',
			inputSchema: { path: NotePath }
		},
		async ({ path }) => {
			const out = (await (await send('POST', '/api/archive', { path })).json()) as { name: string };
			onWrite('archive_note', path);
			return result({ archive_name: out.name, original_path: path });
		}
	);

	server.registerTool(
		'list_archive',
		{
			description: 'List archived notes and folders, newest first, with the notes inside each by original path.',
			annotations: readOnly
		},
		async () => {
			const rows = await getJson<ArchiveEntry[]>('/api/archive');
			return result(
				rows.map((r) => ({
					archive_name: r.name,
					original_path: r.originalPath,
					archived: iso(r.archivedAt || null),
					is_folder: r.isDir,
					notes: r.notes
				}))
			);
		}
	);

	server.registerTool(
		'unarchive_note',
		{
			description: 'Move an archived item back to its original path (or a free name next to it).',
			inputSchema: { archive_name: z.string().min(1).describe('archive_name from list_archive or search_notes') }
		},
		async ({ archive_name }) => {
			const out = (await (await send('POST', '/api/archive/restore', { name: archive_name })).json()) as {
				path: string;
			};
			onWrite('unarchive_note', out.path);
			return result(out);
		}
	);

	server.registerTool(
		'list_tags',
		{ description: 'Every #tag in the vault with the number of notes carrying it.', annotations: readOnly },
		async () => result(await getJson('/api/tags'))
	);

	server.registerTool(
		'find_notes_by_tag',
		{
			description: 'Notes carrying a tag inline or in frontmatter. Nested tags match too: "course" finds "course/neural".',
			inputSchema: { tag: z.string().min(1) },
			annotations: readOnly
		},
		async ({ tag }) => result(await getJson(`/api/tagged?tag=${encodeURIComponent(tag)}`))
	);

	server.registerTool(
		'get_backlinks',
		{
			description: 'Notes that link to this note with [[...]] or a relative markdown link, plus notes that mention its title without linking.',
			inputSchema: { path: NotePath },
			annotations: readOnly
		},
		async ({ path }) => result(await getJson(`/api/backlinks?note=${encodeURIComponent(path)}`))
	);

	server.registerTool(
		'share_note',
		{
			description:
				'Create a public read-only link to a note. Anyone with the link can read it. Only call this when the user asks to share. Without expires_in_days the link never expires.',
			inputSchema: {
				path: NotePath,
				password: z.string().min(4).max(200).optional(),
				expires_in_days: z.number().int().min(1).max(MAX_SHARE_DAYS).optional()
			}
		},
		async ({ path, password, expires_in_days }) => {
			const share = (await (
				await send('POST', '/api/shares', { path, password, expiresInDays: expires_in_days })
			).json()) as { id: string; expiresAt: number | null };
			onWrite('share_note', path);
			return result({
				url: `${origin}/s/${share.id}`,
				password_protected: !!password,
				expires_at: share.expiresAt === null ? null : new Date(share.expiresAt).toISOString()
			});
		}
	);

	const shareOut = (s: PublicShare) => ({
		id: s.id,
		url: `${origin}/s/${s.id}`,
		path: s.notePath,
		password_protected: s.hasPassword,
		created: iso(s.createdAt),
		expires_at: iso(s.expiresAt)
	});

	server.registerTool(
		'list_shares',
		{
			description: 'List public share links, for one note or every note. Expired links are listed with their expiry.',
			inputSchema: { path: NotePath.optional().describe('Only links to this note') },
			annotations: readOnly
		},
		async ({ path }) => {
			const rows = await getJson<PublicShare[]>(`/api/shares${path ? `?path=${encodeURIComponent(path)}` : ''}`);
			return result(rows.map(shareOut));
		}
	);

	server.registerTool(
		'revoke_share',
		{
			description: 'Delete a share link so it stops working. Only call this when the user asks.',
			inputSchema: { id: z.string().min(1).describe('id from list_shares') },
			annotations: { destructiveHint: true }
		},
		async ({ id }) => {
			await send('DELETE', `/api/shares/${encodeURIComponent(id)}`);
			onWrite('revoke_share', id);
			return result(`Revoked share ${id}`);
		}
	);

	server.registerTool(
		'set_share_password',
		{
			description: 'Set or change a share link\'s password, or remove it with null. Viewers have to unlock again.',
			inputSchema: {
				id: z.string().min(1).describe('id from list_shares'),
				password: z.string().min(4).max(200).nullable()
			}
		},
		async ({ id, password }) => {
			const share = (await (await send('PATCH', `/api/shares/${encodeURIComponent(id)}`, { password })).json()) as PublicShare;
			onWrite('set_share_password', share.notePath);
			return result(shareOut(share));
		}
	);

	// Attachments

	server.registerTool(
		'list_files',
		{
			description:
				'List every file and folder in the vault (notes, attachments, PDFs, empty folders), folders ending in "/". Archive and trash are left out.',
			inputSchema: { folder: NotePath.optional().describe('Only entries inside this folder') },
			annotations: readOnly
		},
		async ({ folder }) => {
			const out: string[] = [];
			const walk = (list: VaultEntry[]) => {
				for (const e of list) {
					out.push(e.type === 'directory' ? `${e.path}/` : e.path);
					if (e.children) walk(e.children);
				}
			};
			walk(await getJson<VaultEntry[]>('/api/tree'));
			const prefix = folderPrefix(folder);
			return result(prefix ? out.filter((p) => p.startsWith(prefix) && p !== prefix) : out);
		}
	);

	server.registerTool(
		'upload_attachment',
		{
			description: `Store a file (any type, up to 5 MB) in the vault and get the markdown that links it. Images come back as an embed. Put the markdown in a note with edit_note or append_to_note. Larger files: if you have a shell, stream them instead with \`curl -T <file> -H "Authorization: Bearer <token>" -H "Content-Type: application/octet-stream" "${origin}/api/attachments?name=<file name>"\` (up to 100 MB), which returns {"path"}.`,
			inputSchema: {
				name: z.string().min(1).max(200).describe('File name with extension, e.g. "diagram.png"'),
				data_base64: z.string().min(1).max(Math.ceil(MAX_INLINE_BYTES / 3) * 4).describe('File contents, base64'),
				folder: NotePath.optional().describe('Vault folder to store it in. Default "attachments" inside the project of note_path, or at the vault root'),
				note_path: NotePath.optional().describe('Note the link will go in, so the link is relative to it')
			}
		},
		async ({ name, data_base64, folder, note_path }) => {
			if (folder === undefined) {
				const projects = note_path ? await getJson<ProjectRow[]>('/api/projects') : [];
				const project = note_path && projectOf(note_path, new Set(projects.map((p) => p.path)));
				folder = project ? `${project}/attachments` : 'attachments';
			}
			const query = new URLSearchParams({ name, folder });
			const { path } = await getJson<{ path: string }>(`/api/attachments?${query}`, {
				method: 'POST',
				body: Buffer.from(data_base64, 'base64'),
				headers: { 'Content-Type': 'application/octet-stream' }
			});
			onWrite('upload_attachment', path);
			return result({ path, markdown: attachmentMarkdown(path, note_path ?? null) });
		}
	);

	server.registerTool(
		'read_attachment',
		{
			description:
				'Read a vault file that is not a note. Images up to 5 MB come back as images, text files as text, anything else as its type and size.',
			inputSchema: { path: NotePath.describe('Vault-relative path, e.g. "attachments/diagram.png"') },
			annotations: readOnly
		},
		async ({ path }) => {
			const res = await call(`/api/assets/${enc(path)}`);
			const type = res.headers.get('content-type') ?? '';
			const size = Number(res.headers.get('content-length'));
			if (size > MAX_INLINE_BYTES || !(isImagePath(path) || type.startsWith('text/'))) {
				await res.body?.cancel();
				return result({ path, type, size });
			}
			if (type.startsWith('text/')) return result(await res.text());
			const data = Buffer.from(await res.arrayBuffer()).toString('base64');
			return { content: [{ type: 'image' as const, data, mimeType: type }] };
		}
	);

	// Tasks

	server.registerTool(
		'list_tasks',
		{
			description:
				`List task summaries, open by default (limit 30, offset 0). Filters combine. query matches title and detail, case-insensitive. ${nextPage}`,
			inputSchema: {
				...pagination(30),
				include_detail: z.boolean().default(false).describe('Return full tasks including detail, created, updated and null fields'),
				query: z.string().optional(),
				status: Status.optional(),
				note_path: NotePath.optional().describe('Only tasks linked to this note'),
				parent_id: z.string().optional().describe('Only subtasks of this task'),
				project: z.string().optional().describe('Only tasks in this project (folder path); "" for Quotidian, tasks with no project'),
				include_done: z.boolean().optional().describe('Include done tasks (default false, ignored when status is set)')
			},
			annotations: readOnly
		},
		async ({ query, status, note_path, parent_id, project, include_done, limit, offset, include_detail }) => {
			let rows = note_path
				? await getJson<TaskRow[]>(`/api/tasks?note=${encodeURIComponent(note_path)}`)
				: await allTasks();
			const q = query?.trim().toLowerCase();
			rows = rows.filter(
				(t) =>
					(status ? t.status === status : include_done || t.status !== 'done') &&
					(!parent_id || t.parent_id === parent_id) &&
					(project === undefined || t.project === (project || null)) &&
					(!q || t.title.toLowerCase().includes(q) || t.detail.toLowerCase().includes(q))
			);
			return result(rows.slice(offset, offset + limit).map(include_detail ? taskOut : taskSummary));
		}
	);

	server.registerTool(
		'get_task',
		{
			description: 'One task with its subtasks and linked note paths.',
			inputSchema: { id: z.string() },
			annotations: readOnly
		},
		async ({ id }) => {
			const rows = await allTasks();
			const task = rows.find((t) => t.id === id);
			if (!task) throw new Error(`404: Task ${id} not found`);
			const links = await getJson<string[]>(`/api/tasks/${encodeURIComponent(id)}/links`);
			return result({
				...taskOut(task),
				subtasks: rows.filter((t) => t.parent_id === id).map(taskOut),
				notes: links
			});
		}
	);

	const taskFields = {
		detail: z.string().max(4000).optional().describe('Markdown notes for the task'),
		status: Status.optional(),
		priority: Priority.optional(),
		due: When.nullable().optional(),
		remind_at: When.nullable().optional().describe('When to show a reminder, independent of due'),
		waiting_on: z.string().max(120).nullable().optional().describe('Who a waiting task is blocked on'),
		waiting_since: When.optional().describe(
			'When a waiting task started waiting, e.g. the day an application was sent. Only kept while status is waiting; defaults to the moment it enters waiting'
		),
		parent_id: z.string().nullable().optional().describe('Make this a subtask of another task'),
		project: z.string().nullable().optional().describe('Project folder path from list_projects. Subtasks always follow their parent.')
	};

	server.registerTool(
		'create_task',
		{
			description:
				'Create a task or, with parent_id, a subtask. Status defaults to todo ("This week"); use inbox for unplanned captures. Set project when the task belongs to one, leave it out for Quotidian.',
			inputSchema: {
				title: z.string().min(1).max(200),
				...taskFields,
				note_paths: z.array(NotePath).optional().describe('Notes to link this task to')
			}
		},
		async ({ title, due, remind_at, waiting_since, note_paths, ...rest }) => {
			// The route links the notes and refuses the whole task if one is not a live note.
			const row = (await (
				await send('POST', '/api/tasks', {
					title,
					...rest,
					note_paths,
					due_at: ms(due),
					remind_at: ms(remind_at),
					waiting_since: ms(waiting_since)
				})
			).json()) as TaskRow;
			onWrite('create_task', row.title);
			// POST returns the row before its links are added. Count distinct vault paths.
			const links = new Set(note_paths?.map((p) => posix.resolve('/', p.trim())));
			return result(taskOut({ ...row, link_count: links.size }));
		}
	);

	server.registerTool(
		'update_task',
		{
			description: 'Change a task. Only the given fields change; pass null to clear due, remind_at, waiting_on, parent_id or project.',
			inputSchema: { id: z.string(), title: z.string().min(1).max(200).optional(), ...taskFields }
		},
		async ({ id, due, remind_at, waiting_since, ...rest }) => {
			const patch: Record<string, unknown> = { ...rest };
			if (due !== undefined) patch.due_at = ms(due);
			if (remind_at !== undefined) patch.remind_at = ms(remind_at);
			if (waiting_since !== undefined) patch.waiting_since = ms(waiting_since);
			const row = (await (await send('PATCH', `/api/tasks/${encodeURIComponent(id)}`, patch)).json()) as TaskRow;
			onWrite('update_task', row.title);
			return result(taskOut(row));
		}
	);

	server.registerTool(
		'delete_task',
		{
			description: 'Permanently delete a task and all its subtasks. To finish a task, set status done instead.',
			inputSchema: { id: z.string() },
			annotations: { destructiveHint: true }
		},
		async ({ id }) => {
			const task = (await allTasks()).find((t) => t.id === id);
			if (!task) throw new Error(`404: Task ${id} not found`);
			await send('DELETE', `/api/tasks/${encodeURIComponent(id)}`);
			onWrite('delete_task', task.title);
			return result(`Deleted task ${id}`);
		}
	);

	server.registerTool(
		'link_task_to_note',
		{ description: 'Link a task to a note.', inputSchema: { id: z.string(), note_path: NotePath } },
		async ({ id, note_path }) => {
			const links = await (await send('POST', `/api/tasks/${encodeURIComponent(id)}/links`, { note_path })).json();
			onWrite('link_task_to_note', note_path);
			return result(links);
		}
	);

	server.registerTool(
		'unlink_task_from_note',
		{ description: 'Remove a link between a task and a note.', inputSchema: { id: z.string(), note_path: NotePath } },
		async ({ id, note_path }) => {
			const links = await getJson(
				`/api/tasks/${encodeURIComponent(id)}/links?note_path=${encodeURIComponent(note_path)}`,
				{ method: 'DELETE' }
			);
			onWrite('unlink_task_from_note', note_path);
			return result(links);
		}
	);

	server.registerTool(
		'list_projects',
		{
			description: 'List projects: vault-root folders that group tasks and notes, each with its own task board.',
			annotations: readOnly
		},
		async () => result(await getJson<ProjectRow[]>('/api/projects'))
	);

	server.registerTool(
		'create_project',
		{
			description: 'Register a vault folder as a project, creating the folder when missing. Put project notes in that folder.',
			inputSchema: {
				path: z.string().min(1).describe('Folder name at the vault root, e.g. "Jobs"')
			}
		},
		async ({ path }) => {
			const row = (await (await send('POST', '/api/projects', { path })).json()) as ProjectRow;
			onWrite('create_project', row.path);
			return result(row);
		}
	);

	server.registerTool(
		'remove_project',
		{
			description: 'Stop treating a folder as a project. Its folder and notes stay; its tasks move to Quotidian.',
			inputSchema: { path: z.string().min(1).describe('Project folder path from list_projects') }
		},
		async ({ path }) => {
			await send('DELETE', `/api/projects?path=${encodeURIComponent(path)}`);
			onWrite('remove_project', path);
			return result(`Removed project ${path}`);
		}
	);

	server.registerTool(
		'get_agenda',
		{
			description:
				'Everything open that matters now, in one call: overdue, due today, due in the next 7 days, in progress, waiting (with days waited) and the inbox. Done tasks are left out. Use it for "what is on my plate" questions.',
			inputSchema: {
				timezone: z
					.string()
					.refine((tz) => Intl.supportedValuesOf('timeZone').includes(tz) || tz === 'UTC', 'Unknown time zone')
					.describe('The user\'s IANA time zone, e.g. "America/New_York". Decides what "today" is.')
			},
			annotations: readOnly
		},
		async ({ timezone }) => {
			// Compare calendar days in the user's zone: en-CA formats as YYYY-MM-DD.
			const dayOf = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(t);
			const now = Date.now();
			const today = dayOf(now);
			const weekEnd = dayOf(now + 7 * 86400000);
			// Same tasks as the All board: project backlogs stay off it.
			const open = selectTasks(await allTasks(), 'all').filter((t) => t.status !== 'done');
			const dated = open.filter((t) => iso(t.due_at) !== null).sort((a, b) => a.due_at! - b.due_at!);
			const day = (t: TaskRow) => dayOf(t.due_at!);
			return result({
				today,
				timezone,
				overdue: dated.filter((t) => day(t) < today).map(taskOut),
				due_today: dated.filter((t) => day(t) === today).map(taskOut),
				next_7_days: dated.filter((t) => day(t) > today && day(t) <= weekEnd).map(taskOut),
				doing: open.filter((t) => t.status === 'doing').map(taskOut),
				waiting: open
					.filter((t) => t.status === 'waiting')
					.map((t) => ({
						...taskOut(t),
						days_waiting: t.waiting_since == null ? null : Math.floor((now - t.waiting_since) / 86400000)
					})),
				inbox: open.filter((t) => t.status === 'inbox').map(taskOut)
			});
		}
	);

	return server;
}
