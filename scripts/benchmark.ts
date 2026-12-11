import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CollectionStore } from '../src/lib/server/collections';
import { exportCollection } from '../src/lib/server/collections-export';
import { loadConfig } from '../src/lib/server/config';
import { renderBody } from '../src/lib/server/markdown';
import { buildIndex, indexRows, runSearch, type SearchPageInput, type SearchRowInput } from '../src/lib/server/search';
import { Mdwiki } from '../src/lib/server/service';

function ms(start: number): number {
	return performance.now() - start;
}

function fmt(v: number): string {
	return `${v.toFixed(2)} ms`;
}

function makeMarkdownPage(i: number): string {
	return [
		`# Operational Runbook ${i}: Arzttermin & Steuererklaerung`,
		'',
		`Summary for [[Folder${i % 20}/Page${(i + 1) % 200}|linked note]] and #topic${i % 15} #ops.`,
		'',
		'> [!tip] Deployment Check',
		'> Always verify `<config>` and run health checks before swapping.',
		'',
		'## Configuration',
		'',
		'| Service | Port | Latency |',
		'| --- | --- | --- |',
		`| api-${i} | ${3000 + (i % 50)} | 12.4 ms |`,
		`| worker-${i} | ${4000 + (i % 50)} | 4.8 ms |`,
		'',
		'```ts',
		`export function check${i}(port: number): boolean {`,
		'  return port > 1024 && port < 65535;',
		'}',
		'```',
		'',
		'## Notes',
		'',
		`When scheduling an Arzt and Termin or processing Steuer and Erklaerung for batch ${i}, ensure Kranken and Versicherung records match.`
	].join('\n');
}

function makeSearchPages(count: number): SearchPageInput[] {
	const out: SearchPageInput[] = [];
	const wordsPool = [
		'arzt',
		'termin',
		'steuer',
		'erklaerung',
		'kranken',
		'versicherung',
		'backup',
		'server',
		'docker',
		'sqlite',
		'traefik',
		'authelia',
		'markdown',
		'sveltekit',
		'deployment',
		'monitoring'
	];
	for (let i = 0; i < count; i++) {
		const folder = `Folder${i % 12}`;
		const p = `${folder}/Note-${i}`;
		const w1 = wordsPool[i % wordsPool.length];
		const w2 = wordsPool[(i * 7 + 3) % wordsPool.length];
		const w3 = wordsPool[(i * 13 + 5) % wordsPool.length];
		const text = `Overview of ${w1} and ${w2} in ${folder}. Detailed notes on ${w3}, system reliability, and index item ${i}.`;
		out.push({
			path: p,
			title: `Note ${i}: ${w1} ${w2}`,
			tags: [`tag${i % 10}`, i % 3 === 0 ? 'infra' : 'notes'],
			headings: [
				{ level: 1, text: `Note ${i}` },
				{ level: 2, text: 'Details' }
			],
			sections: [
				{ heading: `Note ${i}`, slug: `note-${i}`, text },
				{ heading: 'Details', slug: 'details', text: `Secondary section covering ${w2} ${w3} and ${w1}termin verification ${i}.` }
			],
			text,
			mtimeMs: 1_700_000_000_000 + i * 1000,
			hidden: false
		});
	}
	return out;
}

function makeSearchRows(count: number, collections = 5): SearchRowInput[] {
	const out: SearchRowInput[] = [];
	for (let i = 0; i < count; i++) {
		const cid = `col-${i % collections}`;
		out.push({
			collectionId: cid,
			collectionName: `Collection ${i % collections}`,
			rowId: `row-${i}`,
			title: `Service Item ${i}`,
			fields: [
				{ property: 'Title', text: `Service Item ${i}` },
				{ property: 'Vendor', text: i % 5 === 0 ? 'Stadtwerke Nordheide' : `Vendor ${i % 40}` },
				{ property: 'Notes', text: `Contract ${i} covering backup server and arzt termin checks.` }
			],
			updatedMs: 1_700_000_000_000 + i * 1000
		});
	}
	return out;
}

async function main(): Promise<void> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stichpunkt-bench-'));
	try {
		// 1. Markdown rendering throughput (200 medium pages)
		const mdSources = Array.from({ length: 200 }, (_, i) => makeMarkdownPage(i));
		const tMd = performance.now();
		let mdBytes = 0;
		for (let i = 0; i < mdSources.length; i++) {
			const res = renderBody(mdSources[i], {
				dir: `Folder${i % 20}`,
				resolve: (t) => t,
				label: (p) => p.split('/').pop() ?? p
			});
			mdBytes += res.html.length;
		}
		const mdMs = ms(tMd);

		// 2. Search index build & query latency (1,000 pages + 2,000 rows, 200 mixed queries)
		const searchPages = makeSearchPages(1000);
		const searchRows = makeSearchRows(2000, 5);
		const rowsByCol = new Map<string, SearchRowInput[]>();
		for (const r of searchRows) {
			const arr = rowsByCol.get(r.collectionId) ?? [];
			arr.push(r);
			rowsByCol.set(r.collectionId, arr);
		}

		const tIdx = performance.now();
		const index = buildIndex(searchPages);
		const buildMs = ms(tIdx);

		const tRowIdx = performance.now();
		for (const [cid, rows] of rowsByCol) indexRows(index, cid, rows);
		const indexRowsMs = ms(tRowIdx);

		const queries = [
			'docker',
			'backup server',
			'Arzttermin',
			'Steuererklaerung',
			'"system reliability"',
			'#infra sqlite',
			'in:Folder2 deployment',
			'Stadtwerke',
			'Vendor 17',
			'sveltekit monitoring'
		];
		const tQuery = performance.now();
		let totalHits = 0;
		for (let i = 0; i < 200; i++) {
			const q = queries[i % queries.length];
			const r = runSearch(index, q, { limit: 30 });
			totalHits += r.results.length;
		}
		const queryMs = ms(tQuery);

		// 3. Collection store performance (20 collections, 2,000 rows in primary collection)
		const dbFile = path.join(tmpDir, 'collections.sqlite');
		const store = CollectionStore.open(dbFile);
		const colIds: string[] = [];
		for (let c = 0; c < 20; c++) {
			const col = store.create({
				name: `Collection ${c}`,
				icon: '▦',
				properties: [
					{ name: 'Title', type: 'title' },
					{ name: 'Status', type: 'select', options: ['active', 'paused', 'planned', 'archived'] },
					{ name: 'Amount', type: 'number' },
					{ name: 'Category', type: 'multi_select', options: ['infra', 'finance', 'ops', 'home'] },
					{ name: 'Verified', type: 'checkbox' }
				]
			});
			colIds.push(col.id);
		}
		const mainColId = colIds[0];
		const statuses = ['active', 'paused', 'planned', 'archived'];
		const cats = ['infra', 'finance', 'ops', 'home'];
		for (let i = 0; i < 2000; i++) {
			store.createRow(mainColId, {
				Title: `Record ${String(i).padStart(4, '0')}`,
				Status: statuses[i % statuses.length],
				Amount: (i % 250) + 1.5,
				Category: [cats[i % cats.length], cats[(i + 1) % cats.length]],
				Verified: i % 2 === 0
			});
		}

		const tList = performance.now();
		for (let i = 0; i < 100; i++) store.list();
		const list100Ms = ms(tList);

		const tColQuery = performance.now();
		for (let i = 0; i < 50; i++) {
			store.query(mainColId, {
				filters: [{ property: 'Status', op: 'neq', value: 'archived' }],
				sorts: [{ property: 'Amount', direction: 'desc' }],
				group_by: { property: 'Status', direction: 'asc' },
				aggregates: { Amount: 'sum', Title: 'count' },
				limit: 100
			});
		}
		const colQuery50Ms = ms(tColQuery);

		const tExport = performance.now();
		const exported = exportCollection(store, mainColId);
		const exportMs = ms(tExport);
		store.close();

		// 4. Layout data cost (500 calls to tree + recent + listTags + manifestStatus over 500 pages)
		const spaceDir = path.join(tmpDir, 'space');
		fs.mkdirSync(spaceDir, { recursive: true });
		fs.writeFileSync(
			path.join(spaceDir, 'MANIFEST.md'),
			'---\nmanifest: 1\nsummary: "Benchmark space"\nfolders:\n  Folder0: { owner: "ops" }\n---\nRules.\n'
		);
		for (let i = 0; i < 500; i++) {
			const dir = path.join(spaceDir, `Folder${i % 20}`);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, `Page-${i}.md`),
				`---\ntags: [tag${i % 15}]\n---\n# Page ${i}\n\nContent with [[Page-${(i + 1) % 500}]] #inline${i % 8}\n`
			);
		}
		const benchSpaceDb = path.join(tmpDir, 'bench-space-collections.sqlite');
		process.env.COLLECTIONS_DB = benchSpaceDb;
		const config = loadConfig({ ...process.env, SPACE_DIR: spaceDir, COLLECTIONS_DB: benchSpaceDb });
		const mdwiki = await new Mdwiki(config).start(false);
		const tLayout = performance.now();
		let layoutCheck = 0;
		for (let i = 0; i < 500; i++) {
			const tree = mdwiki.tree();
			const recent = mdwiki.recent(8);
			const tags = mdwiki.listTags().slice(0, 40);
			const manifest = await mdwiki.manifestStatus();
			layoutCheck += tree.length + recent.length + tags.length + (manifest.exists ? 1 : 0);
		}
		const layout500Ms = ms(tLayout);
		mdwiki.stop();

		const results = {
			markdown_200_pages_ms: Number(mdMs.toFixed(2)),
			markdown_bytes: mdBytes,
			search_build_1000_pages_ms: Number(buildMs.toFixed(2)),
			search_index_2000_rows_ms: Number(indexRowsMs.toFixed(2)),
			search_200_queries_ms: Number(queryMs.toFixed(2)),
			search_200_queries_avg_ms: Number((queryMs / 200).toFixed(3)),
			search_total_hits: totalHits,
			collections_list_100x20_ms: Number(list100Ms.toFixed(2)),
			collections_query_50x2000_ms: Number(colQuery50Ms.toFixed(2)),
			collections_export_2000_ms: Number(exportMs.toFixed(2)),
			collections_exported_rows: exported.rows.length,
			layout_500_calls_ms: Number(layout500Ms.toFixed(2)),
			layout_check: layoutCheck
		};

		console.log('=== Stichpunkt Benchmark Results ===');
		console.log(`Markdown render (200 pages):         ${fmt(mdMs)} (${(mdMs / 200).toFixed(2)} ms/page)`);
		console.log(`Search buildIndex (1,000 pages):     ${fmt(buildMs)}`);
		console.log(`Search indexRows (2,000 rows):       ${fmt(indexRowsMs)}`);
		console.log(`Search 200 mixed queries:            ${fmt(queryMs)} (${(queryMs / 200).toFixed(3)} ms/query)`);
		console.log(`Collections list (100x, 20 cols):    ${fmt(list100Ms)}`);
		console.log(`Collections query (50x, 2,000 rows): ${fmt(colQuery50Ms)}`);
		console.log(`Collections export (2,000 rows):     ${fmt(exportMs)}`);
		console.log(`Layout data (500x, 500 pages):       ${fmt(layout500Ms)} (${(layout500Ms / 500).toFixed(2)} ms/call)`);
		console.log('JSON:', JSON.stringify(results));
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
