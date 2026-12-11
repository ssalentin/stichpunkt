import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeCollections, getCollections } from '../src/lib/server/collection-service';
import { CollectionStore } from '../src/lib/server/collections';
import { exportCollection, exportCollectionCsv } from '../src/lib/server/collections-export';
import { parseDatabaseBlockOptions, renderDatabaseBlock } from '../src/lib/server/database-block';
import { buildMcpServer } from '../src/lib/server/mcp';
import { buildIndex, indexRows, runSearch } from '../src/lib/server/search';
import { collectionRowsForIndex } from '../src/lib/server/service';
import { makeMdwiki } from './helpers';

let spaceDir: string;
let dbDir: string;
let mdwiki: Awaited<ReturnType<typeof makeMdwiki>>['mdwiki'];

beforeAll(async () => {
	dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stichpunkt-colv2-'));
	process.env.COLLECTIONS_DB = path.join(dbDir, 'collections.sqlite');
	const made = await makeMdwiki({ env: { COLLECTIONS_DB: process.env.COLLECTIONS_DB } });
	spaceDir = made.dir;
	mdwiki = made.mdwiki;
	mdwiki.stop();
	process.env.SPACE_DIR = spaceDir;
});

afterAll(() => {
	closeCollections();
	delete process.env.COLLECTIONS_DB;
	for (const d of [spaceDir, dbDir]) fs.rmSync(d, { recursive: true, force: true });
});

async function mcpClient(): Promise<Client> {
	const [a, b] = InMemoryTransport.createLinkedPair();
	await buildMcpServer(mdwiki).connect(b);
	const client = new Client({ name: 'test-v2', version: '1' });
	await client.connect(a);
	return client;
}

const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text) as Record<string, unknown>;
const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe('Collections 2.0 store, relations, rollups, row content & layouts', () => {
	it('supports row-as-page Markdown content, search indexing, and empty-content cleanup', () => {
		const store = getCollections();
		const notes = store.create({
			name: 'Projects',
			icon: '🚀',
			properties: [
				{ name: 'Title', type: 'title' },
				{ name: 'Status', type: 'select', options: ['active', 'done'] }
			]
		});
		const row = store.createRow(
			notes.id,
			{ Title: 'Project Apollo', Status: 'active' },
			'alice',
			'# Apollo Launch Notes\n\nTarget telemetry pipeline and **checksum** validation.'
		);
		expect(row.has_content).toBe(true);
		expect(row.content).toContain('telemetry pipeline');

		const list = store.query(notes.id);
		expect(list.rows[0].has_content).toBe(true);
		expect(list.rows[0].content).toBeUndefined(); // query list does not bloat payload with full content

		// Search index includes row Markdown content
		const index = buildIndex([]);
		indexRows(index, notes.id, collectionRowsForIndex(store, notes.id));
		const hits = runSearch(index, 'telemetry checksum');
		expect(hits.rows).toBe(1);
		expect(hits.results[0].row?.rowId).toBe(row.id);

		// Update only content (empty values patch)
		const updated = store.updateRow(notes.id, row.id, {}, 'bob', row.updated_at, '');
		expect(updated.has_content).toBe(false);
		expect(updated.content).toBe('');
	});

	it('creates relations and rollups, validates references, resolves titles, computes backlinks and sorts rollups', () => {
		const store = getCollections();
		const contacts = store.create({
			name: 'Contacts',
			icon: '👤',
			properties: [
				{ name: 'Name', type: 'title' },
				{ name: 'Email', type: 'email' }
			]
		});
		const ada = store.createRow(contacts.id, { Name: 'Ada Lovelace', Email: 'ada@example.org' });
		const grace = store.createRow(contacts.id, { Name: 'Grace Hopper', Email: 'grace@example.org' });

		const services = store.create({
			name: 'Services',
			icon: '⚙',
			properties: [
				{ name: 'Service', type: 'title' },
				{ name: 'Cost', type: 'number' },
				{ name: 'Status', type: 'select', options: ['running', 'paused'] },
				{ name: 'Owner', type: 'relation', config: { target_collection_id: contacts.id } }
			]
		});
		const s1 = store.createRow(services.id, { Service: 'DNS', Cost: 12, Status: 'running', Owner: [ada.id] });
		const s2 = store.createRow(services.id, { Service: 'Mail', Cost: 8, Status: 'running', Owner: [ada.id, grace.id] });
		const s3 = store.createRow(services.id, { Service: 'Storage', Cost: 30, Status: 'paused', Owner: [grace.id] });

		// Add relation + rollups back on Contacts (reverse link) or create linked Invoices collection
		const teams = store.create({
			name: 'Teams',
			icon: '🏢',
			properties: [
				{ name: 'Team', type: 'title' },
				{ name: 'Services', type: 'relation', config: { target_collection_id: services.id } },
				{ name: 'Service Count', type: 'rollup', config: { relation_property: 'Services', fn: 'count' } },
				{ name: 'Total Cost', type: 'rollup', config: { relation_property: 'Services', target_property: 'Cost', fn: 'sum' } },
				{ name: 'Avg Cost', type: 'rollup', config: { relation_property: 'Services', target_property: 'Cost', fn: 'average' } }
			]
		});
		const infra = store.createRow(teams.id, { Team: 'Infra', Services: [s1.id, s2.id] });
		const platform = store.createRow(teams.id, { Team: 'Platform', Services: [s3.id] });

		expect(infra.resolved_relations?.Services).toEqual([
			{ id: s1.id, title: 'DNS', collection_id: services.id },
			{ id: s2.id, title: 'Mail', collection_id: services.id }
		]);
		expect(infra.values['Service Count']).toBe(2);
		expect(infra.values['Total Cost']).toBe(20);
		expect(infra.values['Avg Cost']).toBe(10);

		// Writing a rollup directly is rejected
		expect(() => store.updateRow(teams.id, infra.id, { 'Total Cost': 99 })).toThrowError(/computed rollup/i);
		// Referencing unknown row id is rejected
		expect(() => store.createRow(teams.id, { Team: 'Bad', Services: ['nonexistent-row'] })).toThrowError(/unknown row/i);

		// Sort by rollup + aggregate on rollup
		const sorted = store.query(teams.id, {
			sorts: [{ property: 'Total Cost', direction: 'desc' }],
			aggregates: { 'Total Cost': 'sum' }
		});
		expect(sorted.rows.map((r) => r.values.Team)).toEqual(['Platform', 'Infra']);
		expect(sorted.aggregates).toEqual({ 'Total Cost': { fn: 'sum', value: 50 } });

		// Row backlinks on s1 (DNS) show Infra team AND relation from Services->Contacts
		const backlinksOnDns = store.rowBacklinks(services.id, s1.id);
		expect(backlinksOnDns).toEqual([
			{ collection_id: teams.id, collection_name: 'Teams', property_name: 'Services', row_id: infra.id, title: 'Infra' }
		]);
		const backlinksOnAda = store.rowBacklinks(contacts.id, ada.id);
		expect(backlinksOnAda.map((b) => b.title).sort()).toEqual(['DNS', 'Mail']);

		// Relation targets helper
		expect(store.relationTargets(contacts.id).map((t) => t.title)).toEqual(['Ada Lovelace', 'Grace Hopper']);
		void platform;
	});

	it('saves board/gallery layouts, exports content/views/relations, and renders YAML database blocks', () => {
		const store = getCollections();
		const tasks = store.create({
			name: 'Tasks',
			properties: [
				{ name: 'Task', type: 'title' },
				{ name: 'Stage', type: 'select', options: ['Todo', 'Doing', 'Done'] },
				{ name: 'Effort', type: 'number' }
			]
		});
		const r1 = store.createRow(tasks.id, { Task: 'Write spec', Stage: 'Done', Effort: 3 }, 'test', 'Detailed Markdown spec.');
		const r2 = store.createRow(tasks.id, { Task: 'Ship UI', Stage: 'Doing', Effort: 5 });

		const boardView = store.saveView(tasks.id, {
			name: 'Kanban',
			layout: 'board',
			board_by: 'Stage',
			sorts: [{ property: 'Effort', direction: 'desc' }]
		});
		expect(boardView).toMatchObject({ name: 'Kanban', layout: 'board', board_by: 'Stage' });

		const exported = exportCollection(store, tasks.id);
		expect(exported.views).toHaveLength(1);
		expect(exported.rows.find((r) => r.id === r1.id)?.content).toBe('Detailed Markdown spec.');

		const csv = exportCollectionCsv(store, tasks.id);
		expect(csv).toContain('Write spec,Done,3');

		// Database block YAML options
		expect(parseDatabaseBlockOptions('collection: Tasks\nview: Kanban\nlimit: 1\nsort: Effort desc')).toEqual({
			collection: 'Tasks',
			view: 'Kanban',
			limit: 1,
			sort: [{ property: 'Effort', direction: 'desc' }]
		});
		const html = renderDatabaseBlock(store, 'collection: Tasks\nview: Kanban\nlimit: 1');
		expect(html).toContain('Tasks · Kanban');
		expect(html).toContain('Ship UI');
		expect(html).toContain('Showing 1 of 2 rows');
		expect(html).toContain(`/databases/${tasks.id}?row=${r2.id}`);
	});

	it('exposes full v2 parity over REST API and MCP', async () => {
		const client = await mcpClient();
		const createdCol = await client.callTool({
			name: 'create_collection',
			arguments: {
				name: 'MCP Notes',
				icon: '📓',
				properties: [
					{ name: 'Title', type: 'title' },
					{ name: 'Kind', type: 'select', options: ['idea', 'decision'] }
				]
			}
		});
		expect(isErr(createdCol)).toBe(false);
		const colId = text(createdCol).id as string;

		const addedProp = await client.callTool({
			name: 'add_collection_property',
			arguments: { id: colId, name: 'Priority', type: 'number' }
		});
		expect(isErr(addedProp)).toBe(false);
		const propId = text(addedProp).id as string;

		const rowRes = await client.callTool({
			name: 'create_collection_row',
			arguments: {
				id: colId,
				values: { Title: 'Architecture ADR', Kind: 'decision', Priority: 1 },
				content: '## Decision\nUse SQLite WAL.',
				agent: 'architect'
			}
		});
		expect(isErr(rowRes)).toBe(false);
		const row = text(rowRes);
		expect(row.content).toContain('Use SQLite WAL');

		const gotRow = await client.callTool({ name: 'get_collection_row', arguments: { id: colId, row_id: row.id } });
		expect(isErr(gotRow)).toBe(false);
		expect(text(gotRow)).toMatchObject({ id: row.id, content: '## Decision\nUse SQLite WAL.', backlinks: [] });

		// REST routes
		const rowRoute = await import('../src/routes/api/v1/databases/[id]/rows/[rowId]/+server');
		const historyRoute = await import('../src/routes/api/v1/databases/[id]/history/+server');
		const propRoute = await import('../src/routes/api/v1/databases/[id]/properties/[propId]/+server');

		const getRes = await rowRoute.GET({ params: { id: colId, rowId: String(row.id) } } as never);
		expect(getRes.status).toBe(200);
		expect((await getRes.json()).content).toContain('SQLite WAL');

		const patchReq = new Request(`http://localhost/api/v1/databases/${colId}/rows/${row.id}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content: '## Updated ADR' })
		});
		const patchRes = await rowRoute.PATCH({ params: { id: colId, rowId: String(row.id) }, request: patchReq } as never);
		expect(patchRes.status).toBe(200);
		expect((await patchRes.json()).content).toBe('## Updated ADR');

		const histRes = await historyRoute.GET({
			params: { id: colId },
			url: new URL(`http://localhost/api/v1/databases/${colId}/history?row_id=${row.id}`)
		} as never);
		expect(histRes.status).toBe(200);
		expect((await histRes.json()).history).toHaveLength(2);

		const propPatchReq = new Request(`http://localhost/api/v1/databases/${colId}/properties/${propId}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Rank' })
		});
		const propPatchRes = await propRoute.PATCH({ params: { id: colId, propId }, request: propPatchReq } as never);
		expect(propPatchRes.status).toBe(200);
		expect((await propPatchRes.json()).name).toBe('Rank');
	});
});
