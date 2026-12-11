import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeCollections, getCollections } from '../src/lib/server/collection-service';

let spaceDir: string;
let prevSpace: string | undefined;
let prevDb: string | undefined;
let prevWrite: string | undefined;

let indexRoute: typeof import('../src/routes/databases/+page.server');
let dbRoute: typeof import('../src/routes/databases/[id]/+page.server');
let exportRoute: typeof import('../src/routes/databases/[id]/export/+server');

function formReq(fields: Record<string, string | string[]>, headers: Record<string, string> = {}) {
	const form = new FormData();
	for (const [k, v] of Object.entries(fields)) {
		if (Array.isArray(v)) {
			for (const item of v) form.append(k, item);
		} else {
			form.set(k, v);
		}
	}
	return new Request('http://localhost/databases', {
		method: 'POST',
		body: form,
		headers
	});
}

beforeAll(async () => {
	prevSpace = process.env.SPACE_DIR;
	prevDb = process.env.COLLECTIONS_DB;
	prevWrite = process.env.COLLECTIONS_UI_WRITE;
	spaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stichpunkt-col-ui-'));
	fs.writeFileSync(path.join(spaceDir, 'Guide.md'), '# Guide\n\nTarget page for wikilinks.\n');
	process.env.SPACE_DIR = spaceDir;
	process.env.COLLECTIONS_DB = path.join(spaceDir, 'collections.sqlite');
	process.env.COLLECTIONS_UI_WRITE = '1';
	closeCollections();
	indexRoute = await import('../src/routes/databases/+page.server');
	dbRoute = await import('../src/routes/databases/[id]/+page.server');
	exportRoute = await import('../src/routes/databases/[id]/export/+server');
});

beforeEach(() => {
	process.env.COLLECTIONS_UI_WRITE = '1';
});

afterAll(async () => {
	closeCollections();
	if (prevSpace === undefined) delete process.env.SPACE_DIR;
	else process.env.SPACE_DIR = prevSpace;
	if (prevDb === undefined) delete process.env.COLLECTIONS_DB;
	else process.env.COLLECTIONS_DB = prevDb;
	if (prevWrite === undefined) delete process.env.COLLECTIONS_UI_WRITE;
	else process.env.COLLECTIONS_UI_WRITE = prevWrite;
	fs.rmSync(spaceDir, { recursive: true, force: true });
});

describe('collections 2.0 web UI routes and actions', () => {
	it('loads index with property types and creates a database when writes are enabled', async () => {
		const initial = (await indexRoute.load({} as never)) as { canEdit: boolean; propertyTypes: string[] };
		expect(initial.canEdit).toBe(true);
		expect(initial.propertyTypes).toContain('relation');

		let redirectLocation = '';
		try {
			await indexRoute.actions.create({
				request: formReq({
					name: 'Tasks',
					icon: '☑',
					title_name: 'Name',
					prop_name: ['Status', 'Done', 'Estimate'],
					prop_type: ['select', 'checkbox', 'number'],
					prop_options: ['Todo, Doing, Done', '', ''],
					prop_target: ['', '', '']
				})
			} as never);
		} catch (e: unknown) {
			const r = e as { status?: number; location?: string };
			expect(r.status).toBe(303);
			redirectLocation = r.location ?? '';
		}
		expect(redirectLocation).toMatch(/^\/databases\//);
	});

	it('refuses UI write actions when COLLECTIONS_UI_WRITE is disabled', async () => {
		process.env.COLLECTIONS_UI_WRITE = '0';
		const store = getCollections();
		const col = store.create({ name: 'Gate', properties: [{ name: 'Title', type: 'title' }] });

		const res = (await dbRoute.actions.patchCell({
			request: formReq({ row_id: 'x', property: 'Title', value: 'hack' }),
			params: { id: col.id }
		} as never)) as { status: number; data: { error: string } };
		expect(res.status).toBe(403);
		expect(res.data.error).toMatch(/disabled/i);
	});

	it('supports patchCell, save with content/relations, addProperty, board/gallery/quick-search/peek load, saveView, deleteView, and UI export', async () => {
		const store = getCollections();
		const owners = store.create({
			name: 'Owners',
			properties: [{ name: 'Name', type: 'title' }]
		});
		const ownerRow = store.createRow(owners.id, { Name: 'Platform Team' }, 'api');

		const col = store.create({
			name: 'Services',
			icon: '⚙',
			properties: [
				{ name: 'Service', type: 'title' },
				{ name: 'Stage', type: 'select', options: ['Planned', 'Live'] },
				{ name: 'Critical', type: 'checkbox' },
				{ name: 'Owner', type: 'relation', config: { target_collection_id: owners.id } }
			]
		});

		// Add rollup property via action
		await expect(
			dbRoute.actions.addProperty({
				request: formReq({ name: 'Owner count', type: 'rollup', relation_property: 'Owner', fn: 'count', target_property: '' }),
				params: { id: col.id },
				url: new URL(`http://localhost/databases/${col.id}`)
			} as never)
		).rejects.toMatchObject({ status: 303 });

		// Create row with relation + rich Markdown content via save action
		await expect(
			dbRoute.actions.save({
				request: formReq({
					'p:Service': 'Billing API',
					'p:Stage': 'Planned',
					'p:Owner': [ownerRow.id],
					content: 'See [[Guide]] for runbook details.'
				}),
				params: { id: col.id },
				url: new URL(`http://localhost/databases/${col.id}`)
			} as never)
		).rejects.toMatchObject({ status: 303 });

		const rows = store.query(col.id).rows;
		expect(rows).toHaveLength(1);
		const serviceRow = rows[0];
		expect(serviceRow.values['Owner count']).toBe(1);

		// patchCell action toggles checkbox & select inline
		const patchRes = (await dbRoute.actions.patchCell({
			request: formReq({
				row_id: serviceRow.id,
				property: 'Critical',
				base_updated_at: serviceRow.updated_at,
				value: '1'
			}),
			params: { id: col.id }
		} as never)) as { ok: boolean; row: { values: Record<string, unknown> } };
		expect(patchRes.ok).toBe(true);
		expect(patchRes.row.values.Critical).toBe(true);

		// Load in board layout + quick search + cols + agg + peek drawer on target owner row backlinks
		const loaded = (await dbRoute.load({
			params: { id: col.id },
			url: new URL(`http://localhost/databases/${col.id}?layout=board&board_by=Stage&q=Platform&cols=Service,Owner&agg=Critical:count_values&row=${serviceRow.id}`)
		} as never)) as {
			layout: string;
			boardBy: string;
			columns: string[];
			rows: unknown[];
			aggregates: Record<string, { value: unknown }>;
			peek: { renderedContent: string; revisions: unknown[] } | null;
			relationTargets: Record<string, { id: string; title: string }[]>;
		};
		expect(loaded.layout).toBe('board');
		expect(loaded.boardBy).toBe('Stage');
		expect(loaded.columns).toEqual(['Service', 'Owner']);
		expect(loaded.rows).toHaveLength(1);
		expect(loaded.aggregates.Critical.value).toBe(1);
		expect(loaded.peek).not.toBeNull();
		expect(loaded.peek!.renderedContent).toContain('Guide');
		expect(loaded.relationTargets[owners.id]).toEqual([{ id: ownerRow.id, title: 'Platform Team' }]);

		// Owner row peek shows backlink from Services
		const ownerLoaded = (await dbRoute.load({
			params: { id: owners.id },
			url: new URL(`http://localhost/databases/${owners.id}?row=${ownerRow.id}`)
		} as never)) as { peek: { backlinks: { title: string; property_name: string }[] } | null };
		expect(ownerLoaded.peek?.backlinks).toEqual([
			expect.objectContaining({ title: 'Billing API', property_name: 'Owner' })
		]);

		// saveView with board layout + deleteView
		let viewRedirect = '';
		try {
			await dbRoute.actions.saveView({
				request: formReq({
					view_name: 'Stage Board',
					layout: 'board',
					board_by: 'Stage',
					col: ['Service', 'Stage', 'Owner']
				}),
				params: { id: col.id }
			} as never);
		} catch (e: unknown) {
			viewRedirect = (e as { location?: string }).location ?? '';
		}
		const savedViewId = new URL(`http://localhost${viewRedirect}`).searchParams.get('view')!;
		expect(savedViewId).toBeTruthy();
		expect(store.views(col.id).find((v) => v.id === savedViewId)?.layout).toBe('board');

		await expect(
			dbRoute.actions.deleteView({
				request: formReq({ view_id: savedViewId }),
				params: { id: col.id }
			} as never)
		).rejects.toMatchObject({ status: 303 });
		expect(store.views(col.id).find((v) => v.id === savedViewId)).toBeUndefined();

		// Export CSV & JSON routes
		const csvRes = await exportRoute.GET({
			params: { id: col.id },
			url: new URL(`http://localhost/databases/${col.id}/export?format=csv`)
		} as never);
		expect(csvRes.status).toBe(200);
		expect(csvRes.headers.get('content-type')).toContain('text/csv');
		const csvText = await csvRes.text();
		expect(csvText).toContain('Billing API');
		expect(csvText).toContain('Platform Team');

		const jsonRes = await exportRoute.GET({
			params: { id: col.id },
			url: new URL(`http://localhost/databases/${col.id}/export?format=json`)
		} as never);
		expect(jsonRes.status).toBe(200);
		const jsonPayload = await jsonRes.json();
		expect(jsonPayload.rows[0].content).toContain('[[Guide]]');

		await expect(
			exportRoute.GET({
				params: { id: col.id },
				url: new URL(`http://localhost/databases/${col.id}/export?format=xml`)
			} as never)
		).rejects.toMatchObject({ status: 400 });
	});
});
