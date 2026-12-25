import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from 'vite';
import type { TaskRow } from './db.ts';

const notes = [
	'A.md', 'Lab/A.md', 'Laboratory/B.md', 'Lab/Sub/C.md', 'Lab/D.md',
	...Array.from({ length: 96 }, (_, i) => `Note ${i}.md`)
];
const tasks = Array.from({ length: 102 }, (_, i): TaskRow => ({
	id: String(i), title: `Task ${i}`, detail: i % 2 ? 'Find me' : '',
	status: i === 1 ? 'done' : 'todo', priority: 'none', project: i === 3 ? 'Lab' : null,
	due_at: i === 3 ? 0 : null, parent_id: null, remind_at: null, notified_at: null,
	waiting_on: null, waiting_since: null, link_count: 0, position: i,
	created_at: 0, updated_at: 1, gcal_event_id: null
}));
tasks[0].due_at = 1e16;

async function setup() {
	const vite = await createServer({
		configFile: false,
		optimizeDeps: { noDiscovery: true, include: [] },
		server: { middlewareMode: true, ws: false, watch: null },
		resolve: { alias: { $lib: fileURLToPath(new URL('../', import.meta.url)) } }
	});
	after(() => vite.close());
	const { createMcpServer } = await vite.ssrLoadModule('/src/lib/server/mcp.ts') as typeof import('./mcp.ts');
	const server = createMcpServer(async (path, init) => {
		if (path === '/api/notes/manifest') return Response.json(notes.map((path) => ({ path, updatedAt: 0 })));
		if (path === '/api/tasks' && init?.method === 'POST') return Response.json(tasks[3], { status: 201 });
		if (path === '/api/tasks') return Response.json(tasks);
		if (path === '/api/tasks/3/links') return Response.json([]);
		throw new Error(`Unexpected request: ${path}`);
	}, 'https://example.test');
	const [local, remote] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: 'test', version: '1' });
	await server.connect(remote);
	await client.connect(local);
	return client;
}

const client = await setup();
after(() => client.close());

async function call(name: string, args?: Record<string, unknown>) {
	const response = await client.callTool({ name, arguments: args });
	const content = response.content;
	assert.ok(Array.isArray(content) && content[0].type === 'text');
	const text: string = content[0].text;
	assert.ok(!response.isError, text);
	return text;
}

test('lists default to 50 notes and 30 open tasks and accept the maximum page size', async () => {
	for (const [name, size] of [['list_notes', 50], ['list_tasks', 30]] as const) {
		assert.equal(JSON.parse(await call(name)).length, size);
		assert.equal(JSON.parse(await call(name, { limit: 100 })).length, 100);
		assert.equal(JSON.parse(await call(name, { offset: 100 })).length, 1);
		assert.equal(await call(name, { offset: 101 }), '[]');
	}
});

test('list_notes matches whole folders recursively before paging and returns compact JSON', async () => {
	assert.equal(await call('list_notes', { folder: '/Lab/', offset: 1, limit: 1 }),
		'[{"path":"Lab/Sub/C.md","updated":"1970-01-01T00:00:00.000Z"}]');
	assert.equal(await call('list_notes', { folder: 'Missing' }), '[]');
});

test('list_tasks searches detail and filters done tasks before paging and projecting', async () => {
	const args = { query: 'FIND ME', limit: 1 };
	const summary = {
		id: '3', title: 'Task 3', status: 'todo', priority: 'none', project: 'Lab',
		due: new Date(0).toISOString(), linked_notes: 0
	};
	assert.deepEqual(JSON.parse(await call('list_tasks', args)), [summary]);
	assert.deepEqual(JSON.parse(await call('list_tasks', { ...args, include_done: true, offset: 1 })), [summary]);
	const full = {
		...summary, detail: 'Find me', created: new Date(0).toISOString(), updated: new Date(1).toISOString(),
		parent_id: null, remind_at: null, waiting_on: null, waiting_since: null
	};
	assert.deepEqual(JSON.parse(await call('list_tasks', { ...args, include_detail: true })), [full]);
	assert.deepEqual(JSON.parse(await call('get_task', { id: '3' })), { ...full, notes: [], subtasks: [] });
});

test('out-of-range dates leave tasks readable and out of dated agenda groups', async () => {
	const [summary] = JSON.parse(await call('list_tasks', { limit: 1 }));
	assert.equal(summary.id, '0');
	assert.ok(!('due' in summary));
	const [full] = JSON.parse(await call('list_tasks', { limit: 1, include_detail: true }));
	assert.equal(full.due, null);
	const agenda = JSON.parse(await call('get_agenda', { timezone: 'UTC' }));
	assert.deepEqual(agenda.overdue.map((t: { id: string }) => t.id), ['3']);
});

test('create_task counts each linked note once across equivalent paths', async () => {
	const task = JSON.parse(await call('create_task', {
		title: 'Task 3', note_paths: ['Lab/A.md', 'Lab/A.md', ' /Lab//./A.md ', 'Lab/D.md']
	}));
	assert.equal(task.linked_notes, 2);
	assert.equal(task.detail, 'Find me');
});

test('list tools reject invalid page bounds and argument types', async () => {
	for (const name of ['list_notes', 'list_tasks']) {
		for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { offset: -1 }, { offset: 0.5 }]) {
			assert.equal((await client.callTool({ name, arguments: args })).isError, true, JSON.stringify(args));
		}
	}
	assert.equal((await client.callTool({ name: 'list_tasks', arguments: { include_detail: 'false' } })).isError, true);
	assert.equal((await client.callTool({ name: 'list_notes', arguments: { folder: '../Lab' } })).isError, true);
});
