import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeCollections, getCollections } from '../src/lib/server/collection-service';
import { readingTimeMinutes, wordCount } from '../src/lib/server/markdown';
import { buildIndex, indexRows, parseSearchQuery, runSearch } from '../src/lib/server/search';
import { getMdwiki } from '../src/lib/server/service';
import { makeMdwiki } from './helpers';

describe('Phase 1 search posting lists, operators and markdown helpers', () => {
	it('computes wordCount and readingTimeMinutes accurately', () => {
		expect(wordCount('')).toBe(0);
		expect(readingTimeMinutes(0)).toBe(0);
		expect(wordCount('Hello, world! 123 foo-bar.')).toBe(4);
		expect(readingTimeMinutes(1)).toBe(1);
		expect(readingTimeMinutes(200)).toBe(1);
		expect(readingTimeMinutes(201)).toBe(2);
	});

	it('parses exclusions and scope filters cleanly', () => {
		expect(parseSearchQuery('-#draft -infra -in:Archive type:row db:Fixkosten "exact match" query')).toEqual({
			terms: ['query'],
			tags: [],
			folders: [],
			phrases: ['exact match'],
			excludeTags: ['draft', 'infra'],
			excludeFolders: ['archive'],
			typeFilter: 'row',
			dbFilters: ['fixkosten']
		});
	});

	it('filters by exclusions, type:, db: and supports sort=recent', () => {
		const pages = [
			{
				path: 'Notes/Old',
				title: 'Old Server Guide',
				tags: ['infra', 'draft'],
				headings: [],
				sections: [{ heading: '', slug: '', text: 'Server setup details' }],
				text: 'Server setup details',
				mtimeMs: 1000,
				hidden: false
			},
			{
				path: 'Notes/New',
				title: 'New Server Guide',
				tags: ['infra'],
				headings: [],
				sections: [{ heading: '', slug: '', text: 'Server deployment guide' }],
				text: 'Server deployment guide',
				mtimeMs: 5000,
				hidden: false
			},
			{
				path: 'Archive/Old',
				title: 'Archived Server',
				tags: ['infra'],
				headings: [],
				sections: [{ heading: '', slug: '', text: 'Server archive notes' }],
				text: 'Server archive notes',
				mtimeMs: 9000,
				hidden: false
			}
		];
		const index = buildIndex(pages);
		indexRows(index, 'c1', [
			{
				collectionId: 'c1',
				collectionName: 'Servers',
				rowId: 'r1',
				title: 'Prod Server',
				fields: [{ property: 'Host', text: 'server.internal' }],
				updatedMs: 7000
			}
		]);
		indexRows(index, 'c2', [
			{
				collectionId: 'c2',
				collectionName: 'Other',
				rowId: 'r2',
				title: 'Server Backup',
				fields: [{ property: 'Note', text: 'Server weekly' }],
				updatedMs: 8000
			}
		]);

		// exclusion filters
		const noDraft = runSearch(index, 'server -#draft -in:Archive');
		expect(noDraft.results.map((h) => h.path)).toEqual(['Notes/New']);

		// type:page excludes rows
		const pageOnly = runSearch(index, 'server type:page');
		expect(pageOnly.rows).toBe(0);
		expect(pageOnly.results.every((h) => !h.row)).toBe(true);

		// type:row returns rows only
		const rowOnly = runSearch(index, 'server type:row');
		expect(rowOnly.results.every((h) => !!h.row)).toBe(true);
		expect(rowOnly.rows).toBe(2);

		// db:<name> scopes to matching collection
		const scopedDb = runSearch(index, 'server db:servers');
		expect(scopedDb.results).toHaveLength(1);
		expect(scopedDb.results[0].row?.collectionId).toBe('c1');

		// sort=recent puts newest items first across pages & rows
		const recent = runSearch(index, 'server', { sort: 'recent' });
		expect(recent.results[0].path).toBe('Archive/Old');
		expect(recent.results[1].row?.rowId).toBe('r2');
	});
});

describe('Phase 1 service caches, graphData, pagePreview & _ui endpoints', () => {
	let dir: string;
	let dbDir: string;
	let mdwiki: Awaited<ReturnType<typeof makeMdwiki>>['mdwiki'];

	beforeAll(async () => {
		dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stichpunkt-p1-db-'));
		const made = await makeMdwiki({ env: { COLLECTIONS_DB: path.join(dbDir, 'collections.sqlite') } });
		dir = made.dir;
		mdwiki = made.mdwiki;
		mdwiki.stop();
		process.env.SPACE_DIR = dir;
		process.env.COLLECTIONS_DB = path.join(dbDir, 'collections.sqlite');
	});

	afterAll(() => {
		closeCollections();
		delete process.env.COLLECTIONS_DB;
		for (const d of [dir, dbDir]) fs.rmSync(d, { recursive: true, force: true });
	});

	it('computes reading stats, pagePreview and graphData', async () => {
		const view = await mdwiki.renderPage('Server');
		expect(view).not.toBeNull();
		expect(view!.wordCount).toBeGreaterThan(0);
		expect(view!.readingTimeMin).toBeGreaterThanOrEqual(1);
		expect(view!.historyCount).toBe(0);

		const preview = mdwiki.pagePreview('Server');
		expect(preview).toMatchObject({ path: 'Server', title: view!.title });
		expect(preview!.excerpt.length).toBeGreaterThan(0);

		const graph = mdwiki.graphData();
		expect(graph.nodes.some((n) => n.id === 'Server')).toBe(true);
		expect(Array.isArray(graph.edges)).toBe(true);
		expect(Array.isArray(graph.folders)).toBe(true);
	});

	it('invalidates cached database-block pages when collections change', async () => {
		const col = getCollections().create({
			name: 'Services',
			properties: [
				{ name: 'Name', type: 'title' },
				{ name: 'Port', type: 'number' }
			]
		});
		getCollections().createRow(col.id, { Name: 'Nginx', Port: 443 });
		await mdwiki.writePage('Infra/Services', '# Services\n\n```database\ncollection: Services\n```\n');
		const first = await mdwiki.renderPage('Infra/Services');
		expect(first!.html).toContain('Nginx');
		expect(first!.html).not.toContain('Postgres');

		getCollections().createRow(col.id, { Name: 'Postgres', Port: 5432 });
		const second = await mdwiki.renderPage('Infra/Services');
		expect(second!.html).toContain('Postgres');
	});

	it('caches tree/recent/tags/manifestStatus and invalidates on writes', async () => {
		const t1 = mdwiki.tree();
		const t2 = mdwiki.tree();
		expect(t1).toBe(t2);

		await mdwiki.writePage('Notes/FreshPage', '# Fresh Page\n\n#freshtag');
		const t3 = mdwiki.tree();
		expect(t3).not.toBe(t1);
		expect(mdwiki.listTags().some((t) => t.name === 'freshtag')).toBe(true);

		const m1 = await mdwiki.manifestStatus();
		expect(m1.exists).toBe(false);
		await mdwiki.writePage('MANIFEST', '---\nmanifest: 1\nsummary: "Test rules"\n---\nBody\n');
		const m2 = await mdwiki.manifestStatus();
		expect(m2).toEqual({ exists: true, valid: true, active: true, issues: 0 });
	});

	it('serves _ui endpoints with ETag/304 and instant search', async () => {
		// Ensure singleton mdwiki is running against the isolated temp space
		await getMdwiki();
		const titlesRoute = await import('../src/routes/_ui/titles/+server');
		const tagsRoute = await import('../src/routes/_ui/tags/+server');
		const searchRoute = await import('../src/routes/_ui/search/+server');
		const previewRoute = await import('../src/routes/_ui/preview/[...path]/+server');
		const graphRoute = await import('../src/routes/_ui/graph/+server');
		const dbsRoute = await import('../src/routes/_ui/databases/+server');

		const r1 = await titlesRoute.GET({ request: new Request('http://localhost/_ui/titles') } as never);
		expect(r1.status).toBe(200);
		const etag = r1.headers.get('etag');
		expect(etag).toBeTruthy();
		const r2 = await titlesRoute.GET({
			request: new Request('http://localhost/_ui/titles', { headers: { 'if-none-match': etag! } })
		} as never);
		expect(r2.status).toBe(304);

		const t1 = await tagsRoute.GET({ request: new Request('http://localhost/_ui/tags') } as never);
		expect(t1.status).toBe(200);
		const tagEtag = t1.headers.get('etag')!;
		const t2 = await tagsRoute.GET({
			request: new Request('http://localhost/_ui/tags', { headers: { 'if-none-match': tagEtag } })
		} as never);
		expect(t2.status).toBe(304);

		const s1 = await searchRoute.GET({ url: new URL('http://localhost/_ui/search?q=Server') } as never);
		expect(s1.status).toBe(200);
		const sJson = await s1.json();
		expect(sJson.results.length).toBeGreaterThan(0);

		const p1 = await previewRoute.GET({
			params: { path: 'Server' },
			request: new Request('http://localhost/_ui/preview/Server')
		} as never);
		expect(p1.status).toBe(200);
		expect((await p1.json()).path).toBe('Server');

		const g1 = await graphRoute.GET({
			url: new URL('http://localhost/_ui/graph'),
			request: new Request('http://localhost/_ui/graph')
		} as never);
		expect(g1.status).toBe(200);
		expect((await g1.json()).nodes.length).toBeGreaterThan(0);

		const d1 = await dbsRoute.GET({} as never);
		expect(d1.status).toBe(200);
		expect(Array.isArray(await d1.json())).toBe(true);
	});
});
