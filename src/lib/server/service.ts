import fs from 'node:fs';
import { checkPage, folderOwner, layerOfPage, LAYERS, MANIFEST_PAGE, manifestInstructions, parseDateValue, parseManifest, rulesForPage, sameActor, type Layer, type ManifestIssue, type ManifestRules, type PageWarning } from './agent-manifest';
import { loadConfig, type MdwikiConfig } from './config';
import { MdwikiError } from './errors';
import { escapeHtml, parseFrontmatter, readingTimeMinutes, slugify, renderBody, sectionOf, wordCount, type EmbedRef, type ExprSource, type PagesBlock, type Rendered, type Widget } from './markdown';
import { renderWidget } from './widgets';
import { parsePagesBlock, parsePagesQuery, renderPagesError, renderPagesResult, runPagesQuery, PagesQueryError } from './pages-query';
import { plainCellText, renderDatabaseBlock, renderDatabaseError } from './database-block';
import { collectionsIfOpen, getCollections, whenCollectionsOpen } from './collection-service';
import { CollectionError, collectionsFile, type CollectionStore } from './collections';
import type { SearchRowInput } from './search';
import { evaluateNode, parseExpr, QueryBudget, MAX_EXPRS_PER_PAGE, ExprRuntimeError, ExprParseError, type EvalContext } from './expr';
import { renderValue } from './expr-render';
import { valueToJson, valueToText } from './expr-render';
import { isImageTarget, lineAt, PathResolver, rewriteLinksForMove, scanLinks } from './links';
import { assertAllowedExtension, fileToPage, normalizeRel, pageToFile } from './paths';
import { SpaceIndex, type PageRec } from './space';
import { hashOf, Store, type FileInfo } from './store';
import { historyRel, listActivity, listRevisions, moveHistory, readRevision, recordRevision as writeRevision, type ActorSource, type Revision, type RevisionTool } from './history';
import { changeStats, unifiedDiff } from './diff';

export interface PageView {
	path: string;
	title: string;
	layer: Layer;
	html: string;
	headings: Rendered['headings'];
	frontmatter: Record<string, unknown>;
	tags: string[];
	hash: string;
	mtimeMs: number;
	wordCount: number;
	readingTimeMin: number;
	historyCount: number;
	usedClient: string[];
	backlinks: { path: string; title: string; count: number }[];
	outlinks: { path: string; title: string }[];
	tagLists: { tag: string; pages: { path: string; title: string }[] }[];
}

export interface PagePreview {
	path: string;
	title: string;
	folder: string;
	layer: Layer;
	tags: string[];
	wordCount: number;
	readingTimeMin: number;
	mtime: string;
	excerpt: string;
	backlinksCount: number;
}

export interface GraphData {
	nodes: { id: string; title: string; folder: string; layer: Layer; tags: string[]; degree: number; backlinks: number; words: number }[];
	edges: { source: string; target: string }[];
	folders: string[];
}

export interface TreeNode {
	/** display label: the page title, or the folder name for a folder */
	name: string;
	/** filename stub (kept for sorting and folder identity) */
	stub: string;
	path: string;
	layer: Layer;
	page: boolean;
	children: TreeNode[];
}

interface CacheEntry {
	hash: string;
	setVersion: number;
	/** index generation for pages with widgets/expressions (their output depends on other pages), else 0 */
	version: number;
	/** collections version when the page embeds database blocks, else 0 */
	collectionsVersion: number;
	/** day key when the page uses `today()`, else '' */
	day: string;
	wordCount: number;
	rendered: Rendered;
}

const MAX_EMBED_DEPTH = 3;
const MAX_EMBEDS_PER_PAGE = 20;
const MAX_EMBED_CHARS = 200_000;
/** a burst of row writes inside this window re-indexes each collection once (like the SSE coalescing) */
const ROW_INDEX_COALESCE_MS = 250;

interface EmbedCtx {
	depth: number;
	/** pages currently being embedded, outermost first (loop guard) */
	stack: string[];
	docId: string;
	/** shared by every level of one host page */
	shared: { count: number; usedClient: Set<string> };
}

export class Mdwiki {
	readonly store: Store;
	readonly index: SpaceIndex;
	private htmlCache = new Map<string, CacheEntry>();
	/** last valid manifest (kept when the file later turns invalid) */
	private manifest: { rules: ManifestRules; prose: string; hash: string } | null = null;
	/** issues of the MANIFEST.md currently on disk, when it is invalid */
	private manifestInvalid: { hash: string; issues: ManifestIssue[] } | null = null;
	/** row-index watch: store, unsubscribe handles, dirty collections and the coalescing timer */
	private rowsStore: CollectionStore | null = null;
	private rowsUnsubscribe: (() => void) | null = null;
	private rowsWaiter: (() => void) | null = null;
	private rowsDirty = new Set<string>();
	private rowsTimer: NodeJS.Timeout | null = null;
	// Recheck after writes and filesystem refreshes, including changes to the manifest.
	private checkedSpace: { key: string; blocked: boolean } | null = null;
	private cachedTree: { key: string; value: TreeNode[] } | null = null;
	private cachedRecent: { key: string; byLimit: Map<number, ReturnType<typeof summary>[]> } | null = null;
	private cachedTags: { version: number; value: { name: string; count: number }[] } | null = null;
	private cachedTitles: { key: string; value: { path: string; title: string; layer: Layer; mtimeMs: number }[] } | null = null;
	private cachedManifestStatus: {
		mtimeMs: number;
		size: number;
		active: boolean;
		status: { exists: boolean; valid: boolean; active: boolean; issues: number };
	} | null = null;

	constructor(readonly config: MdwikiConfig = loadConfig()) {
		this.store = new Store(config.spaceDir, {
			maxWriteBytes: config.maxWriteBytes,
			maxUploadBytes: config.maxUploadBytes
		});
		this.index = new SpaceIndex(this.store);
		this.index.onChange = () => this.reloadManifest();
	}

	async start(poll = true): Promise<this> {
		await this.index.init();
		await this.reloadManifest();
		this.startRowIndexing();
		if (poll) this.index.startPolling(this.config.pollInterval);
		return this;
	}

	stop(): void {
		this.index.stopPolling();
		this.rowsUnsubscribe?.();
		this.rowsUnsubscribe = null;
		this.rowsWaiter?.();
		this.rowsWaiter = null;
		if (this.rowsTimer) clearTimeout(this.rowsTimer);
		this.rowsTimer = null;
		this.rowsDirty.clear();
		this.rowsStore = null;
	}

	// ---- collection rows in the search index --------------------------------------------

	/**
	 * A restart with an existing collections DB indexes rows at boot; without the file the watch
	 * attaches to the first UI open instead. Opening must never happen as a side effect here:
	 * a live event creating a database would be worse than a cold search index.
	 */
	private startRowIndexing(): void {
		if (fs.existsSync(collectionsFile(this.config.spaceDir))) {
			this.watchCollectionRows(getCollections());
			return;
		}
		this.rowsWaiter = whenCollectionsOpen((store) => {
			this.rowsWaiter = null;
			this.watchCollectionRows(store);
		});
	}

	/** Seeds every collection once, then marks collections dirty on each store event. */
	private watchCollectionRows(store: CollectionStore): void {
		if (this.rowsStore === store) return;
		this.rowsStore = store;
		for (const collection of store.list()) {
			this.index.setCollectionRows(collection.id, collectionRowsForIndex(store, collection.id));
		}
		this.rowsUnsubscribe = store.subscribe((collectionId) => {
			this.rowsDirty.add(collectionId);
			// bursts coalesce into one rebuild per collection: the flush re-reads current state
			this.rowsTimer ??= setTimeout(() => this.flushCollectionRows(), ROW_INDEX_COALESCE_MS);
			this.rowsTimer.unref();
		});
	}

	/**
	 * Applies every pending row change now (the coalescing timer calls the same path). The
	 * operation is always "derive collection X from the current DB state", never a delta, so
	 * missed events, bursts and crashes all converge on the same index.
	 */
	flushCollectionRows(): void {
		if (this.rowsTimer) clearTimeout(this.rowsTimer);
		this.rowsTimer = null;
		const ids = [...this.rowsDirty];
		this.rowsDirty.clear();
		if (!this.rowsStore) return;
		for (const id of ids) {
			try {
				this.index.setCollectionRows(id, collectionRowsForIndex(this.rowsStore, id));
			} catch (e) {
				if (e instanceof CollectionError && e.status === 404) this.index.setCollectionRows(id, null); // collection is gone
				else console.error('[mdwiki] row index failed:', e);
			}
		}
	}

	needsUpgrade(): boolean {
		if (this.manifestInvalid && !this.manifest) return true;
		const key = this.navKey();
		if (this.checkedSpace?.key !== key) {
			let blocked = false;
			for (const page of this.index.pages.values()) {
				if (layerOfPage(this.manifest?.rules ?? null, page.path, page.frontmatter) === 'working') {
					blocked = true;
					break;
				}
			}
			this.checkedSpace = { key, blocked };
		}
		return this.checkedSpace.blocked;
	}

	// ---- queries -------------------------------------------------------------------------

	search(query: string, limit = 30, sort: 'relevance' | 'recent' = 'relevance') {
		return this.index.search(String(query ?? ''), clamp(limit, 1, 200), {
			layerOf: (path) => this.layerOf(path),
			sort
		});
	}

	/** All pages (UI data); `listPagesResult` applies the tool/API visibility rules. */
	listPages(prefix = '') {
		return this.index.list(prefix).map((p) => summary(p, this.layerOf(p.path)));
	}

	/** Page list for `list_pages` and REST: paged. */
	listPagesResult(prefix = '', opts: { limit?: number; offset?: number } = {}) {
		const all = this.index.list(prefix).filter((p) => this.layerOf(p.path) !== 'working');
		const offset = Math.max(0, opts.offset ?? 0);
		const limit = clamp(opts.limit ?? 200, 1, 1000);
		const pages = all.slice(offset, offset + limit).map((p) => summary(p, this.layerOf(p.path)));
		return { pages, total: all.length, truncated: offset + pages.length < all.length };
	}

	layerOf(path: string): Layer {
		return layerOfPage(this.manifest?.rules ?? null, path, this.index.get(path)?.frontmatter);
	}

	listTags() {
		if (this.cachedTags?.version === this.index.version) return this.cachedTags.value;
		const value = this.index.tags();
		this.cachedTags = { version: this.index.version, value };
		return value;
	}

	pagesByTag(tag: string) {
		return this.index.pagesByTag(tag).map((p) => summary(p, this.layerOf(p.path)));
	}

	/**
	 * Runs the same declarative query engine as the `pages` block. Agents can try a query here
	 * (MCP `query_pages` / `POST /api/v1/query`) before writing it into a page.
	 */
	queryPages(query: unknown, self = '') {
		try {
			return runPagesQuery(this.index, parsePagesQuery(query), self, {
				layerOf: (path) => this.layerOf(path)
			});
		} catch (e) {
			if (e instanceof PagesQueryError) throw new MdwikiError(400, 'bad_query', e.message, { source: e.source });
			throw e;
		}
	}

	getBacklinks(page: string) {
		const name = this.pageName(page);
		return this.index.backlinks(this.index.resolve(name, '') ?? name);
	}

	/**
	 * Evaluates one expression against the index (MCP `evaluate` / `POST /api/v1/eval`). `page`
	 * sets `this`; an unknown page is a bad request. Parsing failures are 400s; runtime failures
	 * (unknown name, type error, a limit) are 400s too, because this is a diagnostic entry point.
	 */
	evaluateExpression(expr: unknown, page = '') {
		if (typeof expr !== 'string') throw new MdwikiError(400, 'bad_expr', '"expr" must be a string');
		const self = page ? this.pageName(page) : '';
		if (self && !this.index.get(self)) {
			throw new MdwikiError(404, 'not_found', `Page "${self}" does not exist`);
		}
		const ctx: EvalContext = { index: this.index, self, budget: new QueryBudget(), now: new Date() };
		try {
			const parsed = parseExpr(expr);
			const value = evaluateNode(parsed.node, ctx);
			return { value: valueToJson(value), text: valueToText(value) };
		} catch (e) {
			if (e instanceof ExprParseError) throw new MdwikiError(400, 'bad_expr', e.message);
			if (e instanceof ExprRuntimeError) throw new MdwikiError(400, 'expr_error', e.message);
			throw e;
		}
	}

	async readPage(page: string) {
		const rel = pageToFile(page);
		const file = await this.store.read(rel);
		if (!file) throw new MdwikiError(404, 'not_found', `Page "${fileToPage(rel)}" does not exist`);
		const content = file.data.toString('utf8');
		const fm = parseFrontmatter(content);
		return {
			path: fileToPage(rel),
			layer: this.layerOf(fileToPage(rel)),
			content,
			frontmatter: fm.data,
			hash: hashOf(file.data),
			mtime: new Date(file.info.mtimeMs).toISOString()
		};
	}

	// ---- agent manifest --------------------------------------------------------------------

	/** Re-reads MANIFEST.md from disk (start, poll). A valid file replaces the active manifest; an invalid one is logged and ignored. */
	private async reloadManifest(): Promise<void> {
		const file = await this.store.read(pageToFile(MANIFEST_PAGE));
		if (!file) {
			this.manifest = null;
			this.manifestInvalid = null;
			this.cachedManifestStatus = null;
			return;
		}
		const hash = hashOf(file.data);
		if (hash === this.manifest?.hash || hash === this.manifestInvalid?.hash) return;
		this.adoptManifest(file.data.toString('utf8'), hash);
	}

	private adoptManifest(raw: string, hash: string): void {
		this.cachedManifestStatus = null;
		const res = parseManifest(raw);
		if (res.ok) {
			this.manifest = { ...res.value, hash };
			this.manifestInvalid = null;
		} else {
			this.manifestInvalid = { hash, issues: res.issues };
			console.error(`[mdwiki] MANIFEST.md is invalid, ${this.manifest ? 'keeping the last valid manifest' : 'no manifest active'}:`, JSON.stringify(res.issues));
		}
	}

	/** Rules for the MCP `initialize` response; null without a valid manifest. */
	manifestInstructions(): string | null {
		return this.manifest ? manifestInstructions(this.manifest.rules) : null;
	}

	getManifest() {
		if (!this.manifest) {
			if (this.manifestInvalid) {
				throw new MdwikiError(422, 'manifest_invalid', 'MANIFEST.md is invalid and no earlier valid version is active', { issues: this.manifestInvalid.issues });
			}
			return { exists: false as const };
		}
		return {
			exists: true as const,
			path: MANIFEST_PAGE,
			hash: this.manifest.hash,
			rules: this.manifest.rules,
			prose: this.manifest.prose,
			...(this.manifestInvalid ? { invalid_on_disk: { issues: this.manifestInvalid.issues } } : {})
		};
	}

	/**
	 * Validates MANIFEST.md against the current schema and the space: strict key/enum errors,
	 * `allowed_tags` without a matching `tag.define` in CONFIG, folders without any page, and
	 * folder keys that collide after path normalisation. Read-only.
	 */
	async checkManifest(): Promise<{ ok: boolean; issues: { path: string; message: string }[] }> {
		const file = await this.store.read(pageToFile(MANIFEST_PAGE));
		if (!file) return { ok: true, issues: [] };
		const parsed = parseManifest(file.data.toString('utf8'));
		if (!parsed.ok) {
			return {
				ok: false,
				issues: parsed.issues.map((issue) => ({ path: issue.path.map(String).join('.') || '(root)', message: issue.message }))
			};
		}
		const rules = parsed.value.rules;
		const issues: { path: string; message: string }[] = [];
		const pages = [...this.index.pages.keys()].map((page) => page.toLowerCase());
		const folders = new Map<string, string>();
		for (const key of Object.keys(rules.folders ?? {})) {
			const normalized = key.trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/').toLowerCase();
			if (!normalized) {
				issues.push({ path: `folders.${key}`, message: 'Folder name is empty' });
				continue;
			}
			const clash = folders.get(normalized);
			if (clash !== undefined) {
				issues.push({ path: `folders.${key}`, message: `Folder collides with "${clash}" after path normalisation` });
			} else {
				folders.set(normalized, key);
			}
			// A retired working folder reserves a path for old backups. Populating it
			// would block the space, so it must be allowed to remain empty.
			if (rules.folders?.[key]?.layer === 'working') continue;
			// a folder exists when it has pages below it or its own root page (Folder.md)
			if (!pages.some((page) => page === normalized || page.startsWith(normalized + '/'))) {
				issues.push({ path: `folders.${key}`, message: `Folder "${key}" has no page` });
			}
		}
		const definedTags = new Set(this.index.categories().map((category) => category.tag.toLowerCase()));
		const checkTags = (tags: string[] | undefined, path: string) => {
			for (const tag of tags ?? []) {
				const normalized = tag.trim().replace(/^#/, '').toLowerCase();
				if (!normalized) issues.push({ path, message: 'Tag is empty' });
				else if (!definedTags.has(normalized)) {
					issues.push({ path, message: `Tag "#${normalized}" has no tag.define in CONFIG` });
				}
			}
		};
		checkTags(rules.pages?.allowed_tags, 'pages.allowed_tags');

		const usedLayers = new Set(Object.values(rules.folders ?? {}).map((entry) => entry.layer ?? 'reading'));
		const mappedPages = rules.layers?.pages ?? {};
		for (const layer of Object.values(mappedPages)) usedLayers.add(layer);
		for (const pagePath of Object.keys(mappedPages)) {
			if (pagePath.startsWith('/') || pagePath.toLowerCase().endsWith('.md') || pagePath === '') {
				issues.push({ path: `layers.pages.${pagePath}`, message: 'Page paths have no leading slash, no ".md" suffix and must not be empty' });
			}
		}
		for (const [layer, raw] of Object.entries(rules.layers ?? {})) {
			if (layer === 'pages') continue;
			if (!(LAYERS as readonly string[]).includes(layer)) {
				issues.push({ path: `layers.${layer}`, message: `Unknown layer "${layer}" (use ${LAYERS.join(', ')})` });
				continue;
			}
			if (!usedLayers.has(layer as Layer)) {
				issues.push({ path: `layers.${layer}`, message: `Layer "${layer}" has no folder in folders` });
			}
			const block = raw as { pages?: { allowed_tags?: string[] } };
			checkTags(block.pages?.allowed_tags, `layers.${layer}.pages.allowed_tags`);
		}
		for (const page of this.index.pages.values()) {
			const raw = page.frontmatter.layer;
			if (raw !== undefined && !(LAYERS as readonly string[]).includes(String(raw))) {
				issues.push({ path: page.path, message: `Frontmatter layer "${String(raw)}" is not one of ${LAYERS.join(', ')}` });
			}
		}
		return { ok: issues.length === 0, issues };
	}

	/** State for the fixed sidebar entry; uses a cheap stat check before reading or parsing YAML. */
	async manifestStatus() {
		const st = await this.store.stat(pageToFile(MANIFEST_PAGE));
		if (!st) {
			this.cachedManifestStatus = null;
			return { exists: false, valid: true, active: false, issues: 0 };
		}
		const active = !!this.manifest;
		if (
			this.cachedManifestStatus &&
			this.cachedManifestStatus.mtimeMs === st.mtimeMs &&
			this.cachedManifestStatus.size === st.size &&
			this.cachedManifestStatus.active === active
		) {
			return this.cachedManifestStatus.status;
		}
		const file = await this.store.read(pageToFile(MANIFEST_PAGE));
		if (!file) {
			this.cachedManifestStatus = null;
			return { exists: false, valid: true, active: false, issues: 0 };
		}
		const parsed = parseManifest(file.data.toString('utf8'));
		const status = parsed.ok
			? { exists: true, valid: true, active: true, issues: 0 }
			: { exists: true, valid: false, active, issues: parsed.issues.length };
		this.cachedManifestStatus = { mtimeMs: st.mtimeMs, size: st.size, active, status };
		return status;
	}

	/**
	 * Read-only view model for the `/manifest` console: the state on disk, the active rules and
	 * every rule as data the page can render. Never throws on an invalid manifest; the disk state
	 * and the last valid rules are reported separately.
	 */
	async manifestView() {
		const file = await this.store.read(pageToFile(MANIFEST_PAGE));
		if (!file) return { exists: false as const, path: MANIFEST_PAGE };
		const raw = file.data.toString('utf8');
		const fm = parseFrontmatter(raw);
		const parsed = parseManifest(raw);
		const check = await this.checkManifest();
		const rules = parsed.ok ? parsed.value.rules : (this.manifest?.rules ?? null);
		const rendered = renderBody(fm.body, {
			dir: '',
			lineOffset: fm.lineOffset,
			resolve: (target) => this.index.resolve(target, MANIFEST_PAGE),
			label: (path) => this.index.displayName(path)
		});
		const pagePaths = [...this.index.pages.keys()];
		const folders = Object.entries(rules?.folders ?? {})
			.map(([name, folder]) => ({
				name,
				owner: folder.owner ?? null,
				description: folder.description ?? null,
				pages: pagePaths.filter((page) => page === name || page.startsWith(name + '/')).length
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
		return {
			exists: true as const,
			path: MANIFEST_PAGE,
			hash: hashOf(file.data),
			mtimeMs: file.info.mtimeMs,
			valid: parsed.ok,
			active: !!this.manifest,
			/** the whole file, so the console can offer an in-place editor */
			raw,
			/** the file on disk is invalid, the last valid rules stay active */
			stale: !parsed.ok && !!this.manifest,
			stand: typeof fm.data.Stand === 'string' ? fm.data.Stand : null,
			rules,
			issues: check.issues,
			proseHtml: rendered.html,
			yaml: /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] ?? '',
			folders,
			counts: { pages: pagePaths.length, folders: folders.length }
		};
	}

	/** Same warnings as a write would return, without writing. */
	validatePage(page: unknown, content: unknown, agent?: string): { warnings: PageWarning[] } {
		if (typeof page !== 'string') throw new MdwikiError(400, 'bad_path', '"path" must be a string');
		if (typeof content !== 'string') throw new MdwikiError(400, 'bad_content', '"content" must be a string');
		const path = this.pageName(page);
		this.assertCompatible([{ path, content }]);
		return { warnings: this.warningsFor(path, content, undefined, agent) };
	}

	private actorInfo(page: string, agent?: string) {
		const owner = folderOwner(this.manifest?.rules ?? null, page) ?? null;
		const actor = agent?.trim() || null;
		return { actor, owner, owner_ok: sameActor(agent, owner ?? undefined) };
	}

	private warningsFor(page: string, content: string, resolver?: PathResolver, agent?: string): PageWarning[] {
		const rules = this.manifest ? rulesForPage(this.manifest.rules, page, parseFrontmatter(content).data) : null;
		const warnings = checkPage(rules, page, content, { agent });
		if (rules?.checks?.includes('links')) {
			const resolve = resolver ?? new PathResolver(this.index.pages.keys());
			for (const link of scanLinks(content)) {
				if (!link.target || (link.embed && isImageTarget(link.target))) continue;
				if (resolve.resolve(link.target, page)) continue;
				warnings.push({ rule: 'dead_link', message: `Link target "${link.target}" does not exist`, line: lineAt(content, link.start) });
			}
		}
		return warnings;
	}

	/** Validate the resulting space before any revision or file is written. */
	private assertCompatible(entries: { path: string; content: string }[]): void {
		const manifest = entries.find((entry) => entry.path === MANIFEST_PAGE);
		let rules = this.manifest?.rules ?? null;
		if (manifest) {
			const res = parseManifest(manifest.content);
			if (!res.ok) throw new MdwikiError(400, 'manifest_invalid', 'MANIFEST is invalid; the file was not changed', { issues: res.issues });
			rules = res.value.rules;
		}
		const check = (path: string, fm: Record<string, unknown>) => {
			if (layerOfPage(rules, path, fm) === 'working') {
				throw new MdwikiError(409, 'upgrade_required', 'Legacy working pages require offline review. No files changed.');
			}
		};
		for (const entry of entries) check(entry.path, parseFrontmatter(entry.content).data);
		if (manifest) {
			const replaced = new Set(entries.map((entry) => entry.path));
			for (const page of this.index.pages.values()) {
				if (!replaced.has(page.path)) check(page.path, page.frontmatter);
			}
		}
	}

	// ---- writes --------------------------------------------------------------------------

	/** `baseHash`: undefined = overwrite blindly, "" = page must not exist, else must match. */
	async writePage(page: string, content: unknown, baseHash?: string | null, agent?: string, note?: string) {
		if (typeof content !== 'string') throw new MdwikiError(400, 'bad_content', '"content" must be a string');
		const rel = pageToFile(page);
		const name = fileToPage(rel);
		const data = Buffer.from(content, 'utf8');
		return this.store.withLock(rel, async () => {
			const cur = await this.store.read(rel);
			if (baseHash !== undefined && baseHash !== null) {
				const curHash = cur ? hashOf(cur.data) : null;
				const ok = baseHash === '' ? cur === null : curHash === baseHash;
				if (!ok) throw conflict(cur);
			}
			this.assertCompatible([{ path: name, content }]);
			const warnings = this.warningsFor(name, content, undefined, agent);
			if (cur) await this.recordRevision(name, cur.data, { tool: 'write_page', agent, note, next: content, warnings: warnings.map((w) => w.rule) });
			const info = await this.store.write(rel, data, 'page');
			this.index.applyWrite(name, content, info);
			if (name === MANIFEST_PAGE) this.adoptManifest(content, hashOf(data));
			return { path: name, hash: hashOf(data), created: cur === null, warnings, ...this.actorInfo(name, agent) };
		});
	}

	async appendToPage(page: string, text: unknown, agent?: string, note?: string) {
		if (typeof text !== 'string' || text === '') {
			throw new MdwikiError(400, 'bad_content', '"content" must be a non-empty string');
		}
		const rel = pageToFile(page);
		const name = fileToPage(rel);
		return this.store.withLock(rel, async () => {
			const cur = await this.store.read(rel);
			const old = cur ? cur.data.toString('utf8') : '';
			const sep = old && !old.endsWith('\n') ? '\n' : '';
			const next = old + sep + text + (text.endsWith('\n') ? '' : '\n');
			const data = Buffer.from(next, 'utf8');
			this.assertCompatible([{ path: name, content: next }]);
			const warnings = this.warningsFor(name, next, undefined, agent);
			if (cur) await this.recordRevision(name, cur.data, { tool: 'append_to_page', agent, note, next, warnings: warnings.map((w) => w.rule) });
			const info = await this.store.write(rel, data, 'page');
			this.index.applyWrite(name, next, info);
			if (name === MANIFEST_PAGE) this.adoptManifest(next, hashOf(data));
			return { path: name, hash: hashOf(data), created: cur === null, warnings, ...this.actorInfo(name, agent) };
		});
	}

	async deletePage(page: string, agent?: string, note?: string) {
		const rel = pageToFile(page);
		if (fileToPage(rel) === MANIFEST_PAGE) {
			throw new MdwikiError(409, 'manifest_fixed', 'MANIFEST is a fixed system page and cannot be deleted');
		}
		return this.store.withLock(rel, async () => {
			const cur = await this.store.read(rel);
			if (cur) {
				await this.recordRevision(fileToPage(rel), cur.data, { tool: 'delete_page', agent, note, marker: 'deleted', next: '', warnings: [] });
			}
			const removed = await this.store.remove(rel);
			if (!removed) throw new MdwikiError(404, 'not_found', `Page "${fileToPage(rel)}" does not exist`);
			this.index.applyDelete(fileToPage(rel));
			return { path: fileToPage(rel), deleted: true };
		});
	}

	// ---- page operations -----------------------------------------------------------------

	/**
	 * Moves a page and rewrites only those links that would stop resolving to it. Links that
	 * keep working (a unique basename, a relative target inside the folder) stay untouched;
	 * the move itself runs as one transaction with the rewritten backlinks.
	 */
	async movePage(fromInput: unknown, toInput: unknown, dryRun = false, agent?: string, overwrite = false, note?: string) {
		if (typeof fromInput !== 'string' || typeof toInput !== 'string') {
			throw new MdwikiError(400, 'bad_path', '"from" and "to" must be strings');
		}
		const from = fileToPage(pageToFile(fromInput));
		const to = fileToPage(pageToFile(toInput));
		if (from === MANIFEST_PAGE || to === MANIFEST_PAGE) {
			throw new MdwikiError(409, 'manifest_fixed', 'MANIFEST is a fixed system page and cannot be moved or renamed');
		}
		if (from === to) throw new MdwikiError(400, 'bad_path', '"from" and "to" are the same page');
		const fromRel = pageToFile(from);
		const toRel = pageToFile(to);
		const rels = [...this.index.pages.keys()].map(pageToFile);
		return this.store.withLocks([...rels, fromRel, toRel], async () => {
			const source = await this.store.read(fromRel);
			if (!source) throw new MdwikiError(404, 'not_found', `Page "${from}" does not exist`);
			const target = await this.store.read(toRel);
			if (target && !overwrite) throw new MdwikiError(409, 'target_exists', `Page "${to}" already exists`);
			const raw = source.data.toString('utf8');
			const pages: { path: string; content: string }[] = [];
			for (const path of new Set([...this.index.pages.keys(), from])) {
				// an overwritten target is replaced wholesale, so its old links do not matter
				if (target && path === to) continue;
				const file = path === from ? source : await this.store.read(pageToFile(path));
				if (file) pages.push({ path, content: file.data.toString('utf8') });
			}
			const plan = rewriteLinksForMove(pages, from, to);
			const movedContent = plan.rewritten.find((r) => r.path === to)?.content ?? raw;
			this.assertCompatible([{ path: to, content: movedContent }]);
			const after = new PathResolver([...this.index.pages.keys()].filter((p) => p !== from).concat(to));
			const warnings = this.warningsFor(to, movedContent, after, agent);
			const result = {
				from,
				to,
				dry_run: dryRun,
				moved: !dryRun,
				hash: hashOf(movedContent),
				...(target ? { overwrite: true, previous_hash: hashOf(target.data) } : {}),
				rewritten: plan.rewritten.map(({ path, links }) => ({ path, links })),
				unresolved: plan.unresolved,
				warnings
			};
			if (dryRun) return result;
			const rewritten = new Map(plan.rewritten.map((r) => [r.path, r.content]));
			const ruleNames = warnings.map((w) => w.rule);
			const writes = [{ path: to, content: movedContent }, ...plan.rewritten.filter((r) => r.path !== to)];
			const journal: { rel: string; prev: Buffer | null }[] = [];
			try {
				for (const write of writes) {
					const rel = pageToFile(write.path);
					const cur = await this.store.read(rel);
					journal.push({ rel, prev: cur ? cur.data : null });
					await this.store.write(rel, Buffer.from(write.content, 'utf8'), 'page');
				}
				journal.push({ rel: fromRel, prev: source.data });
				if (!(await this.store.remove(fromRel))) throw new Error('the source page disappeared during the move');
			} catch {
				const rolledBack = await this.rollback(journal);
				throw new MdwikiError(500, 'write_failed', `Moving "${from}" to "${to}" failed`, { rolled_back: rolledBack, path: to });
			}
			const changes: { path: string; content: string; info: FileInfo }[] = [];
			for (const write of writes) {
				const info = await this.store.stat(pageToFile(write.path));
				if (info) changes.push({ path: write.path, content: write.content, info });
			}
			this.index.applyBatch(changes, [from]);
			if (from === MANIFEST_PAGE || to === MANIFEST_PAGE) await this.reloadManifest();
			// Revisions only after every file write succeeded, so a rolled-back move leaves no
			// history behind. The overwrite record comes first so moveHistory offsets after it.
			if (target) {
				await this.recordRevision(to, target.data, {
					tool: 'move_page',
					agent,
					note,
					marker: `overwritten by move from ${from}`,
					next: movedContent,
					warnings: ruleNames
				});
			}
			// the page keeps its history: no restart at version 1 on the new path
			await moveHistory(this.store, from, to);
			await this.recordRevision(to, source.data, {
				tool: 'move_page',
				agent,
				note,
				marker: `moved from ${from}`,
				next: movedContent,
				warnings: ruleNames
			});
			for (const page of pages) {
				if (page.path === from || page.path === to) continue;
				const nextContent = rewritten.get(page.path);
				if (nextContent === undefined) continue;
				await this.recordRevision(page.path, Buffer.from(page.content, 'utf8'), {
					tool: 'move_page',
					agent,
					note,
					next: nextContent,
					warnings: this.warningsFor(page.path, nextContent, after, agent).map((w) => w.rule)
				});
			}
			return result;
		});
	}

	/**
	 * Writes several pages as one transaction: all locks in sorted order, every base hash
	 * checked before the first write, one index rebuild. A conflict changes nothing; an
	 * unexpected disk error rolls the already written files back.
	 */
	async writePages(input: unknown, dryRun = false, agent?: string, note?: string) {
		if (!Array.isArray(input)) throw new MdwikiError(400, 'bad_request', '"pages" must be an array');
		const entries = input.map((raw, i) => this.batchEntry(raw, i));
		const seen = new Set<string>();
		for (const entry of entries) {
			if (seen.has(entry.path)) throw new MdwikiError(400, 'duplicate_path', `Page "${entry.path}" appears more than once in the batch`);
			seen.add(entry.path);
			if (Buffer.byteLength(entry.content, 'utf8') > this.config.maxWriteBytes) {
				throw new MdwikiError(413, 'too_large', `The content of "${entry.path}" exceeds the limit of ${this.config.maxWriteBytes} bytes`);
			}
		}
		const rels = entries.map((e) => pageToFile(e.path));
		return this.store.withLocks(rels, async () => {
			const conflicts: { path: string; expected: string; actual: string | null }[] = [];
			const previous = new Map<string, Buffer | null>();
			for (const entry of entries) {
				const file = await this.store.read(pageToFile(entry.path));
				previous.set(entry.path, file ? file.data : null);
				if (entry.baseHash === undefined) continue;
				const actual = file ? hashOf(file.data) : null;
				const matches = entry.baseHash === '' ? file === null : actual === entry.baseHash;
				if (!matches) conflicts.push({ path: entry.path, expected: entry.baseHash, actual });
			}
			if (conflicts.length) {
				throw new MdwikiError(409, 'conflict', 'One or more pages changed since they were read', { conflicts });
			}
			this.assertCompatible(entries);
			const resolver = new PathResolver([...this.index.pages.keys(), ...entries.map((e) => e.path)]);
			const written = entries.map((entry) => ({
				path: entry.path,
				hash: hashOf(entry.content),
				warnings: this.warningsFor(entry.path, entry.content, resolver, agent),
				...this.actorInfo(entry.path, agent)
			}));
			if (dryRun) return { dry_run: true, written };
			for (const entry of entries) {
				const previousData = previous.get(entry.path);
				if (!previousData) continue;
				const record = written.find((w) => w.path === entry.path);
				await this.recordRevision(entry.path, previousData, {
					tool: 'write_page',
					agent,
					note,
					next: entry.content,
					warnings: record?.warnings.map((w) => w.rule) ?? []
				});
			}
			const journal: { rel: string; prev: Buffer | null }[] = [];
			for (const entry of entries) {
				const rel = pageToFile(entry.path);
				journal.push({ rel, prev: previous.get(entry.path) ?? null });
				try {
					await this.store.write(rel, Buffer.from(entry.content, 'utf8'), 'page');
				} catch {
					const rolledBack = await this.rollback(journal);
					throw new MdwikiError(500, 'write_failed', `Writing "${entry.path}" failed`, { rolled_back: rolledBack, path: entry.path });
				}
			}
			const changes: { path: string; content: string; info: FileInfo }[] = [];
			for (const entry of entries) {
				const info = await this.store.stat(pageToFile(entry.path));
				if (info) changes.push({ path: entry.path, content: entry.content, info });
			}
			this.index.applyBatch(changes, []);
			const manifest = entries.find((e) => e.path === MANIFEST_PAGE);
			if (manifest) this.adoptManifest(manifest.content, hashOf(manifest.content));
			return { dry_run: false, written };
		});
	}

	/** Reads-only link audit: dead and ambiguous targets, anchors, orphans. */
	async checkLinks(path?: unknown, includeHidden = false) {
		let scope = '';
		if (path !== undefined && path !== null && path !== '') {
			if (typeof path !== 'string') throw new MdwikiError(400, 'bad_path', '"path" must be a string');
			scope = fileToPage(pageToFile(path));
		}
		const all = [...this.index.pages.values()];
		const resolver = new PathResolver(all.map((p) => p.path));
		const files = await Promise.all(
			all.map(async (page) => ({
				page,
				raw: (await this.store.read(pageToFile(page.path)))?.data.toString('utf8') ?? ''
			}))
		);
		const visible = (p: { path: string; hidden: boolean }) =>
			(includeHidden || !p.hidden) && (!scope || p.path === scope || p.path.startsWith(scope + '/'));
		const dead: { path: string; line: number; target: string }[] = [];
		const ambiguous: { path: string; target: string; candidates: string[] }[] = [];
		const anchors: { path: string; target: string; heading: string }[] = [];
		let linkCount = 0;
		const inbound = new Map<string, Set<string>>();
		for (const { page, raw } of files) {
			if (!visible(page)) continue;
			for (const link of scanLinks(raw)) {
				if (!link.target || (link.embed && isImageTarget(link.target))) continue;
				linkCount++;
				const resolved = resolver.resolve(link.target, page.path);
				const line = lineAt(raw, link.start);
				if (!resolved) {
					dead.push({ path: page.path, line, target: link.target });
					const candidates = resolver.basenames(link.target);
					if (candidates.length >= 2) ambiguous.push({ path: page.path, target: link.target, candidates });
					continue;
				}
				if (link.heading) {
					const target = this.index.get(resolved);
					const slug = slugify(link.heading);
					if (target && !target.headings.some((h) => h.slug === slug)) {
						anchors.push({ path: page.path, target: link.target, heading: link.heading });
					}
				}
			}
		}
		// links from outside the scope still count as incoming, otherwise a folder looks orphaned
		const inboundScope = (p: { path: string; hidden: boolean }) => includeHidden || !p.hidden;
		for (const { page, raw } of files) {
			if (!inboundScope(page)) continue;
			for (const link of scanLinks(raw)) {
				if (!link.target || (link.embed && isImageTarget(link.target))) continue;
				const resolved = resolver.resolve(link.target, page.path);
				if (!resolved || resolved === page.path) continue;
				let from = inbound.get(resolved);
				if (!from) inbound.set(resolved, (from = new Set()));
				from.add(page.path);
			}
		}
		const orphans = files
			.map((f) => f.page)
			.filter((p) => visible(p) && (inbound.get(p.path)?.size ?? 0) === 0)
			.map((p) => ({ path: p.path, root: !p.path.includes('/') }));
		const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
		return {
			dead: dead.sort(byPath),
			ambiguous: ambiguous.sort(byPath),
			orphans: orphans.sort(byPath),
			anchors: anchors.sort(byPath),
			counts: {
				pages: files.filter((f) => visible(f.page)).length,
				links: linkCount,
				dead: dead.length,
				ambiguous: ambiguous.length,
				orphans: orphans.length,
				anchors: anchors.length
			}
		};
	}

	/** Revisions of a page, newest first. Read-only. */
	async history(page: unknown, limit = 50) {
		const path = this.historyPage(page);
		const revisions = await listRevisions(this.store, path);
		return { path, total: revisions.length, revisions: revisions.slice(0, clamp(limit, 1, 500)).map((r) => this.withActorName(r)) };
	}

	/** Revisions across all pages, newest first, filterable by time, actor, folder and page. */
	async activity(since?: unknown, actor?: unknown, folder?: unknown, page?: unknown, limit = 50) {
		const sinceDate = this.optionalDate(since, 'since');
		const actorSlug = this.optionalText(actor, 'actor');
		const pagePath = this.optionalPage(page, 'page');
		const folderPath = this.optionalPage(folder, 'folder');
		const result = await listActivity(this.store, {
			since: sinceDate,
			actor: actorSlug,
			folder: folderPath,
			page: pagePath,
			limit: clamp(limit, 1, 500)
		});
		return { total: result.total, records: result.records.map((r) => ({ ...this.withActorName(r), path: r.path })) };
	}

	private withActorName<T extends Revision>(revision: T): T & { actor_name: string } {
		const name = this.manifest?.rules.actors?.[revision.actor]?.name;
		return { ...revision, actor_name: name ?? revision.actor };
	}

	private optionalText(value: unknown, field: string): string | undefined {
		if (value === undefined || value === null || value === '') return undefined;
		if (typeof value !== 'string') throw new MdwikiError(400, 'bad_query', `"${field}" must be a string`);
		return value.trim();
	}

	private optionalPage(value: unknown, field: string): string | undefined {
		const text = this.optionalText(value, field);
		return text === undefined ? undefined : fileToPage(pageToFile(text));
	}

	private optionalDate(value: unknown, field: string): Date | undefined {
		const text = this.optionalText(value, field);
		if (text === undefined) return undefined;
		const date = parseDateValue(text);
		if (!date) throw new MdwikiError(400, 'bad_query', `"${field}" must be a date`);
		return date;
	}

	/** Unified diff between one revision (hash or ISO time, default: the last one) and the page now. */
	async diff(page: unknown, since?: unknown) {
		const path = this.historyPage(page);
		const revisions = await listRevisions(this.store, path);
		if (!revisions.length) throw new MdwikiError(404, 'no_history', `Page "${path}" has no revisions yet`);
		const revision = pickRevision(revisions, since);
		if (!revision) throw new MdwikiError(404, 'revision_not_found', 'No revision matches "since"');
		const saved = await readRevision(this.store, path, revision.id);
		if (!saved) throw new MdwikiError(404, 'revision_not_found', `Revision "${revision.id}" is not readable`);
		const current = await this.store.read(pageToFile(path));
		const result = unifiedDiff(saved.content, current ? current.data.toString('utf8') : '', `${path} @ ${revision.id}`, `${path} (current)`);
		return {
			path,
			since: this.withActorName(revision),
			current: { exists: current !== null, hash: current ? hashOf(current.data) : null },
			diff: result.diff,
			added: result.added,
			removed: result.removed,
			truncated: result.truncated
		};
	}

	private historyPage(page: unknown): string {
		if (typeof page !== 'string') throw new MdwikiError(400, 'bad_path', '"path" must be a string');
		return fileToPage(pageToFile(page));
	}

	private async recordRevision(
		page: string,
		data: Buffer,
		opts: { tool: RevisionTool; agent?: string; note?: string; marker?: string; next?: string; warnings?: string[] }
	): Promise<void> {
		const oldText = data.toString('utf8');
		const stats = changeStats(oldText, opts.next ?? oldText);
		const actor = opts.agent?.trim();
		await writeRevision(this.store, page, data, {
			keep: this.config.historyKeep,
			actor: actor || 'unknown',
			actorSource: (actor ? 'field' : 'unknown') as ActorSource,
			tool: opts.tool,
			bytesAdded: stats.bytesAdded,
			bytesRemoved: stats.bytesRemoved,
			warnings: opts.warnings ?? [],
			note: opts.note ? opts.note.slice(0, 500) : undefined,
			marker: opts.marker
		});
	}

	private batchEntry(raw: unknown, index: number): { path: string; content: string; baseHash: string | undefined } {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			throw new MdwikiError(400, 'bad_request', `pages[${index}] must be an object`);
		}
		const entry = raw as Record<string, unknown>;
		if (typeof entry.path !== 'string') throw new MdwikiError(400, 'bad_path', `pages[${index}].path must be a string`);
		if (typeof entry.content !== 'string') throw new MdwikiError(400, 'bad_content', `pages[${index}].content must be a string`);
		if (entry.base_hash !== undefined && entry.base_hash !== null && typeof entry.base_hash !== 'string') {
			throw new MdwikiError(400, 'bad_base_hash', `pages[${index}].base_hash must be a string`);
		}
		return {
			path: fileToPage(pageToFile(entry.path)),
			content: entry.content,
			baseHash: (entry.base_hash ?? undefined) as string | undefined
		};
	}

	/** Restores the journal in reverse order; returns false when at least one restore failed. */
	private async rollback(journal: { rel: string; prev: Buffer | null }[]): Promise<boolean> {
		let ok = true;
		for (const step of [...journal].reverse()) {
			try {
				if (step.prev === null) await this.store.remove(step.rel);
				else await this.store.write(step.rel, step.prev, 'page');
			} catch {
				ok = false;
			}
		}
		return ok;
	}


	/** Stores any allowed file type (images, PDFs, ...). Markdown goes through the page path. */
	async uploadAttachment(relPath: string, bytes: Buffer) {
		const rel = normalizeRel(relPath);
		const ext = assertAllowedExtension(rel);
		if (ext === 'md') return this.writePage(rel, bytes.toString('utf8'));
		return this.store.withLock(rel, async () => {
			const info = await this.store.write(rel, bytes, 'upload');
			return { path: rel, size: info.size, hash: hashOf(bytes) };
		});
	}

	// ---- rendering ---------------------------------------------------------------------

	async renderPage(page: string): Promise<PageView | null> {
		const name = this.pageName(page);
		const rec = this.index.get(name);
		if (!rec) return null;
		let entry = this.htmlCache.get(name);
		const day = todayKey();
		const colVersion = collectionsIfOpen()?.version ?? 0;
		const isDynamic = (e: CacheEntry) =>
			e.rendered.widgets.length > 0 ||
			e.rendered.pagesBlocks.length > 0 ||
			e.rendered.databaseBlocks.length > 0 ||
			e.rendered.exprs.length > 0 ||
			e.rendered.embeds.length > 0;
		if (
			!entry ||
			entry.hash !== rec.hash ||
			entry.setVersion !== this.index.setVersion ||
			(isDynamic(entry) && entry.version !== this.index.version) ||
			(entry.rendered.databaseBlocks.length > 0 && entry.collectionsVersion !== colVersion) ||
			(entry.day !== '' && entry.day !== day)
		) {
			const file = await this.store.read(pageToFile(name));
			if (!file) return null;
			const raw = file.data.toString('utf8');
			const fm = parseFrontmatter(raw);
			const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
			const rendered = renderBody(fm.body, {
				dir,
				lineOffset: fm.lineOffset,
				resolve: (t) => this.index.resolve(t, name),
				label: (p) => this.index.displayName(p)
			});
			const withWidgets = this.fillWidgets(rendered.html, rendered.widgets, name);
			// one query budget per page, shared by `pages` blocks and expressions
			const budget = new QueryBudget();
			const withPages = this.fillPagesBlocks(withWidgets, rendered.pagesBlocks, name, budget);
			const withDatabases = this.fillDatabaseBlocks(withPages, rendered.databaseBlocks);
			const withExprs = this.fillExpressions(withDatabases, rendered.exprs, name, budget);
			const embedded = await this.fillEmbeds(withExprs, rendered.embeds, name, { depth: 0, stack: [name], docId: '', shared: { count: 0, usedClient: new Set() } });
			const html = embedded.html;
			const done = { ...rendered, html, usedClient: [...new Set([...rendered.usedClient, ...embedded.usedClient])] };
			const dynamic =
				rendered.widgets.length > 0 ||
				rendered.pagesBlocks.length > 0 ||
				rendered.databaseBlocks.length > 0 ||
				rendered.exprs.length > 0 ||
				rendered.embeds.length > 0;
			entry = {
				hash: hashOf(file.data),
				setVersion: this.index.setVersion,
				version: dynamic ? this.index.version : 0,
				collectionsVersion: rendered.databaseBlocks.length > 0 ? colVersion : 0,
				day: rendered.exprs.some((x) => x.usesToday) ? day : '',
				wordCount: wordCount(rec.text),
				rendered: done
			};
			this.htmlCache.delete(name);
			this.htmlCache.set(name, entry);
			if (this.htmlCache.size > 500) this.htmlCache.delete(this.htmlCache.keys().next().value!);
		} else {
			// promote on hit for true LRU eviction
			this.htmlCache.delete(name);
			this.htmlCache.set(name, entry);
		}
		// a kb.recent widget already lists the tagged pages: do not append the automatic list as well
		const hasRecent = entry.rendered.widgets.some((w) => w.kind === 'recent');
		const tagLists = (hasRecent ? [] : this.index.tagsForPage(name)).map((tag) => ({
			tag,
			pages: this.index
				.pagesByTag(tag)
				.filter((p) => p.path !== name)
				.map((p) => ({ path: p.path, title: p.title }))
		}));
		const revFiles = await this.store.list(historyRel(name));
		const historyCount = revFiles.filter((f) => f.endsWith('.md')).length;
		const seenOut = new Set<string>();
		const outlinks: { path: string; title: string }[] = [];
		for (const link of rec.links) {
			if (!link.target) continue;
			const targetPath = this.index.resolve(link.target, name);
			if (!targetPath || targetPath === name || seenOut.has(targetPath)) continue;
			const targetRec = this.index.get(targetPath);
			if (!targetRec || targetRec.hidden) continue;
			seenOut.add(targetPath);
			outlinks.push({ path: targetPath, title: targetRec.title });
		}
		return {
			path: name,
			title: rec.title,
			layer: this.layerOf(name),
			html: entry.rendered.html,
			headings: entry.rendered.headings,
			frontmatter: rec.frontmatter,
			tags: rec.tags,
			hash: entry.hash,
			mtimeMs: rec.mtimeMs,
			wordCount: entry.wordCount,
			readingTimeMin: readingTimeMinutes(entry.wordCount),
			historyCount,
			usedClient: entry.rendered.usedClient,
			backlinks: this.index.backlinks(name),
			outlinks,
			tagLists
		};
	}

	pagePreview(page: string): PagePreview | null {
		const name = this.pageName(page);
		const rec = this.index.get(name);
		if (!rec) return null;
		const words = wordCount(rec.text);
		let plain = rec.text.replace(/\s+/g, ' ').trim();
		if (rec.title && plain.toLowerCase().startsWith(rec.title.toLowerCase())) {
			plain = plain.slice(rec.title.length).replace(/^[\s:–—-]+/, '').trim();
		}
		let excerpt = plain;
		if (excerpt.length > 240) {
			const cut = excerpt.slice(0, 240);
			const lastSpace = cut.lastIndexOf(' ');
			excerpt = (lastSpace > 140 ? cut.slice(0, lastSpace) : cut).trim() + ' …';
		}
		return {
			path: name,
			title: rec.title,
			folder: name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '',
			layer: this.layerOf(name),
			tags: rec.tags,
			wordCount: words,
			readingTimeMin: readingTimeMinutes(words),
			mtime: new Date(rec.mtimeMs).toISOString(),
			excerpt,
			backlinksCount: this.index.backlinks(name).length
		};
	}

	graphData(opts: { includeHidden?: boolean } = {}): GraphData {
		const visible = new Map<string, PageRec>();
		for (const p of this.index.pages.values()) {
			if (p.path === MANIFEST_PAGE) continue;
			if (p.hidden && !opts.includeHidden) continue;
			if (this.layerOf(p.path) === 'working') continue;
			visible.set(p.path, p);
		}
		const edgeSet = new Set<string>();
		const edges: { source: string; target: string }[] = [];
		const degrees = new Map<string, number>();
		const backlinkCounts = new Map<string, number>();
		const folders = new Set<string>();
		for (const p of visible.values()) {
			const top = p.path.includes('/') ? p.path.slice(0, p.path.indexOf('/')) : '';
			if (top) folders.add(top);
			for (const l of p.links) {
				if (!l.target) continue;
				const target = this.index.resolve(l.target, p.path);
				if (!target || target === p.path || !visible.has(target)) continue;
				const key = `${p.path}\0${target}`;
				if (edgeSet.has(key)) continue;
				edgeSet.add(key);
				edges.push({ source: p.path, target });
				degrees.set(p.path, (degrees.get(p.path) ?? 0) + 1);
				degrees.set(target, (degrees.get(target) ?? 0) + 1);
				backlinkCounts.set(target, (backlinkCounts.get(target) ?? 0) + 1);
			}
		}
		const nodes = [...visible.values()]
			.sort((a, b) => a.path.localeCompare(b.path))
			.map((p) => ({
				id: p.path,
				title: p.title,
				folder: p.path.includes('/') ? p.path.slice(0, p.path.indexOf('/')) : '',
				layer: this.layerOf(p.path),
				tags: p.tags,
				degree: degrees.get(p.path) ?? 0,
				backlinks: backlinkCounts.get(p.path) ?? 0,
				words: wordCount(p.text)
			}));
		return { nodes, edges, folders: [...folders].sort((a, b) => a.localeCompare(b)) };
	}

	/**
	 * Replaces every `<!--embed:n-->` placeholder with the embedded page (or section). An embed
	 * alone in its paragraph becomes a block; inside running text it degrades to a plain link.
	 * Embedded pages are rendered with the full pipeline, but their headings lose their ids (the
	 * outline and anchors belong to the host page) and their footnote ids get a unique suffix.
	 */
	private async fillEmbeds(html: string, embeds: EmbedRef[], self: string, ctx: EmbedCtx): Promise<{ html: string; usedClient: Set<string> }> {
		if (!embeds.length) return { html, usedClient: ctx.shared.usedClient };
		const out = await Promise.all(embeds.map((e, i) => this.renderEmbed(e, i, self, ctx)));
		const inline = (id: string) => {
			const e = embeds[Number(id)];
			const to = this.index.resolve(e.target, self);
			const label = escapeHtml(to ? this.index.displayName(to) : e.target);
			return to ? `<a class="wikilink" href="/${encodeURI(to)}">${label}</a>` : `<span class="wikilink missing">${label}</span>`;
		};
		const filled = html
			.replace(/<p><!--embed:(\d+)--><\/p>/g, (_m, id) => out[Number(id)]?.block ?? '')
			.replace(/<!--embed:(\d+)-->/g, (_m, id) => inline(id));
		return { html: filled, usedClient: ctx.shared.usedClient };
	}

	private async renderEmbed(e: EmbedRef, index: number, self: string, ctx: EmbedCtx): Promise<{ block: string }> {
		const note = (cls: string, msg: string) => ({ block: `<div class="embed embed-${cls}" role="note">${escapeHtml(msg)}</div>\n` });
		const to = this.index.resolve(e.target, self);
		if (!to) return note('missing', `Embedded page “${e.target}” does not exist`);
		if (ctx.stack.includes(to)) return note('loop', `Embedding “${to}” here would loop; skipped`);
		if (ctx.depth >= MAX_EMBED_DEPTH) return note('limit', `Embeds are nested too deeply (limit ${MAX_EMBED_DEPTH}); “${to}” skipped`);
		if (++ctx.shared.count > MAX_EMBEDS_PER_PAGE) return note('limit', `Too many embeds on this page (limit ${MAX_EMBEDS_PER_PAGE})`);
		const file = await this.store.read(pageToFile(to));
		if (!file) return note('missing', `Embedded page “${to}” does not exist`);
		const fm = parseFrontmatter(file.data.toString('utf8'));
		let body = fm.body;
		if (e.heading) {
			const part = sectionOf(body, e.heading);
			if (part === null) return note('missing', `“${to}” has no heading “${e.heading}”`);
			body = part;
		}
		if (body.length > MAX_EMBED_CHARS) body = body.slice(0, MAX_EMBED_CHARS);
		const docId = `${ctx.docId}e${index}`;
		const dir = to.includes('/') ? to.slice(0, to.lastIndexOf('/')) : '';
		const rendered = renderBody(body, { dir, docId, resolve: (t) => this.index.resolve(t, to), label: (p) => this.index.displayName(p) });
		const budget = new QueryBudget();
		let inner = this.fillWidgets(rendered.html, rendered.widgets, to);
		inner = this.fillPagesBlocks(inner, rendered.pagesBlocks, to, budget);
		inner = this.fillDatabaseBlocks(inner, rendered.databaseBlocks);
		inner = this.fillExpressions(inner, rendered.exprs, to, budget);
		const nested = await this.fillEmbeds(inner, rendered.embeds, to, { ...ctx, depth: ctx.depth + 1, stack: [...ctx.stack, to], docId });
		for (const c of rendered.usedClient) ctx.shared.usedClient.add(c);
		const content = nested.html.replace(/(<h[1-6]) id="[^"]*"/g, '$1');
		const frag = e.heading ? '#' + slugify(e.heading) : '';
		const label = (this.index.get(to)?.title ?? to) + (e.heading ? ` › ${e.heading}` : '');
		return {
			block:
				`<aside class="embed" data-embed="${escapeHtml(to)}"><div class="embed-head"><a class="wikilink" href="/${encodeURI(to)}${frag}" title="${escapeHtml(to)}">${escapeHtml(label)}</a></div>` +
				`<div class="embed-body">${content}</div></aside>\n`
		};
	}

	private fillWidgets(html: string, widgets: Widget[], self: string): string {
		if (!widgets.length) return html;
		const out = widgets.map((w) => renderWidget(w, this.index, self));
		return html
			.replace(/<p><!--widget:(\d+)--><\/p>/g, (_m, id) => out[Number(id)] ?? '')
			.replace(/<!--widget:(\d+)-->/g, (_m, id) => out[Number(id)] ?? '');
	}

	/**
	 * Fills every `<!--pages:n-->` placeholder with the query result. An invalid block shows its
	 * error message and the block source instead of failing the whole page. All blocks share the
	 * page's query budget with the expressions.
	 */
	private fillPagesBlocks(html: string, blocks: PagesBlock[], self: string, budget: QueryBudget): string {
		if (!blocks.length) return html;
		const out = blocks.map((block) => {
			try {
				budget.take();
				return renderPagesResult(runPagesQuery(this.index, parsePagesBlock(block.source), self));
			} catch (e) {
				const message =
					e instanceof PagesQueryError || e instanceof ExprRuntimeError ? e.message : 'Could not run this query';
				return renderPagesError(message, block.source);
			}
		});
		return html
			.replace(/<p><!--pages:(\d+)--><\/p>/g, (_m, id) => out[Number(id)] ?? '')
			.replace(/<!--pages:(\d+)-->/g, (_m, id) => out[Number(id)] ?? '');
	}

	/**
	 * Fills every `<!--database:n-->` placeholder with a read-only table of that collection. The
	 * page is a pointer; the rows live in the store and are current on every render. A missing
	 * collection or a closed store shows the error with the block source instead of a blank page.
	 */
	fillDatabaseBlocks(html: string, blocks: { source: string }[]): string {
		if (!blocks.length) return html;
		const out = blocks.map((block) => {
			try {
				return renderDatabaseBlock(getCollections(), block.source);
			} catch (e) {
				return renderDatabaseError(block.source, e instanceof Error ? e.message : 'Could not read this collection');
			}
		});
		return html
			.replace(/<p><!--database:(\d+)--><\/p>/g, (_m, id) => out[Number(id)] ?? '')
			.replace(/<!--database:(\d+)-->/g, (_m, id) => out[Number(id)] ?? '');
	}

	/**
	 * Fills every `<!--expr:n-->` placeholder with the rendered value of an expression. A runtime
	 * failure shows the red error chip with its message and the source text; it never blanks the
	 * page. All expressions share the page's query budget with the `pages` blocks.
	 */
	private fillExpressions(html: string, exprs: ExprSource[], self: string, budget: QueryBudget): string {
		if (!exprs.length) return html;
		const ctx: EvalContext = { index: this.index, self, budget, now: new Date() };
		const limited = `too many expressions on this page (limit ${MAX_EXPRS_PER_PAGE})`;
		// every placeholder gets a rendering; past the limit it is the red error chip
		const out = exprs.map((ex, i) => (i < MAX_EXPRS_PER_PAGE ? renderExpression(ex, ctx) : exprErrorChip(limited, ex.source)));
		// the placeholder is an inline token: replace it inside its paragraph first, then anywhere
		// a block result (a page list) replaces its whole paragraph, like a widget; inline stays inside
		const isBlock = (h: string) => /^<(ul|ol|div|table)[\s>]/.test(h);
		return html
			.replace(/<p><!--expr:(\d+)--><\/p>/g, (_m, id) => {
				const h = out[Number(id)] ?? '';
				return isBlock(h) ? h : `<p>${h}</p>`;
			})
			.replace(/<!--expr:(\d+)-->/g, (_m, id) => out[Number(id)] ?? '');
	}

	// ---- navigation data -------------------------------------------------------------------

	navKey(): string {
		return `${this.index.version}:${this.manifest?.hash ?? ''}`;
	}

	tree(): TreeNode[] {
		const key = this.navKey();
		if (this.cachedTree?.key === key) return this.cachedTree.value;
		const root: TreeNode = { name: '', stub: '', path: '', layer: 'reading', page: false, children: [] };
		for (const p of this.index.list()) {
			// the manifest is a system page with its own console (/manifest), not part of the note tree
			if (p.path === MANIFEST_PAGE) continue;
			let node = root;
			const parts = p.path.split('/');
			parts.forEach((part, i) => {
				const path = parts.slice(0, i + 1).join('/');
				let child = node.children.find((c) => c.stub === part);
				if (!child) node.children.push((child = { name: part, stub: part, path, layer: this.layerOf(path), page: false, children: [] }));
				if (i === parts.length - 1) {
					child.page = true;
					child.name = p.title;
					child.layer = this.layerOf(p.path);
				}
				node = child;
			});
		}
		const sort = (n: TreeNode) => {
			n.children.sort((a, b) => Number(!!b.children.length) - Number(!!a.children.length) || a.name.localeCompare(b.name));
			n.children.forEach(sort);
		};
		sort(root);
		this.cachedTree = { key, value: root.children };
		return root.children;
	}

	recent(n = 8) {
		const key = this.navKey();
		if (this.cachedRecent?.key !== key) this.cachedRecent = { key, byLimit: new Map() };
		const hit = this.cachedRecent.byLimit.get(n);
		if (hit) return hit;
		const value = this.index
			.recent(n + 1)
			.filter((p) => p.path !== MANIFEST_PAGE)
			.slice(0, n)
			.map((p) => summary(p, this.layerOf(p.path)));
		this.cachedRecent.byLimit.set(n, value);
		return value;
	}

	titles() {
		const key = this.navKey();
		if (this.cachedTitles?.key === key) return this.cachedTitles.value;
		const value = this.index
			.list()
			.filter((p) => p.path !== MANIFEST_PAGE)
			.map((p) => ({ path: p.path, title: p.title, layer: this.layerOf(p.path), mtimeMs: p.mtimeMs }));
		this.cachedTitles = { key, value };
		return value;
	}

	namespace(prefix: string) {
		const pre = prefix.replace(/\/+$/, '') + '/';
		return this.index.list(pre).map((p) => summary(p, this.layerOf(p.path)));
	}

	private pageName(page: string): string {
		return fileToPage(pageToFile(page));
	}
}

/**
 * Maps a collection's current rows to search index inputs: the title property becomes the row
 * title, every other non-empty cell becomes one `property: text` field. Checkbox cells are skipped
 * (a bare true/false has no searchable meaning); multi_select values join and dates, urls and
 * emails go in as text. The cell rule is the database block's `plainCellText`.
 */
export function collectionRowsForIndex(store: CollectionStore, collectionId: string): SearchRowInput[] {
	const collection = store.get(collectionId); // also the 404 for a vanished collection
	const { properties, rows } = store.allRows(collectionId, { includeContent: true });
	const titleProp = properties.find((p) => p.type === 'title');
	return rows.map((row) => {
		const values = row.values as Record<string, unknown>;
		const fields: { property: string; text: string }[] = [];
		for (const prop of properties) {
			if (prop.type === 'checkbox') continue;
			let text: string;
			if (prop.type === 'relation' && row.resolved_relations?.[prop.name]?.length) {
				text = row.resolved_relations[prop.name].map((r) => r.title).join(', ');
			} else {
				text = plainCellText(values[prop.name]);
			}
			if (text) fields.push({ property: prop.name, text });
		}
		if (row.content && row.content.trim()) {
			fields.push({ property: 'Notes', text: row.content.trim() });
		}
		return {
			collectionId: collection.id,
			collectionName: collection.name,
			rowId: row.id,
			title: titleProp ? plainCellText(values[titleProp.name]) : '',
			fields,
			updatedMs: Date.parse(row.updated_at) || 0
		};
	});
}

/** Red error chip in the style of IS-181: the message and the source text, never blank. */
export function exprErrorChip(message: string, source: string): string {
	return (
		`<span class="chip error" role="alert"><strong>expression error: ${escapeHtml(message)}</strong>` +
		`<code>${escapeHtml(source)}</code></span>`
	);
}

const todayKey = (now = new Date()) => now.toISOString().slice(0, 10);

/** Renders one collected expression to inline HTML, degrading any failure to an error chip. */
function renderExpression(ex: ExprSource, ctx: EvalContext): string {
	try {
		const parsed = parseExpr(ex.source);
		const value = evaluateNode(parsed.node, ctx);
		return renderValue(value);
	} catch (e) {
		const message = e instanceof Error ? e.message : 'could not evaluate';
		return exprErrorChip(message, ex.source);
	}
}

function conflict(cur: { data: Buffer } | null): MdwikiError {
	return new MdwikiError(409, 'conflict', 'The page changed since you read it', {
		current: cur ? { content: cur.data.toString('utf8'), hash: hashOf(cur.data) } : null
	});
}

function summary(p: PageRec, layer: Layer) {
	return { path: p.path, title: p.title, layer, mtime: new Date(p.mtimeMs).toISOString(), size: p.size, tags: p.tags };
}

/** A revision by id, hash prefix, or the newest revision at or before an ISO/date value. */
function pickRevision(revisions: Revision[], since?: unknown): Revision | null {
	if (!revisions.length) return null;
	if (since === undefined || since === null || since === '') return revisions[0];
	if (typeof since !== 'string') return null;
	const needle = since.trim();
	for (const revision of revisions) {
		if (revision.id === needle || revision.hash === needle || revision.id.startsWith(needle) || revision.hash.startsWith(needle)) return revision;
	}
	const at = parseDateValue(needle);
	if (!at) return null;
	return revisions.find((revision) => new Date(revision.at).getTime() <= at.getTime()) ?? null;
}

function clamp(n: number, lo: number, hi: number): number {
	const v = Number.isFinite(n) ? Math.trunc(n) : lo;
	return Math.min(hi, Math.max(lo, v));
}

// ---- process-wide singleton ------------------------------------------------------------

let instance: Promise<Mdwiki> | null = null;

export function getMdwiki(): Promise<Mdwiki> {
	instance ??= new Mdwiki().start().catch((e) => {
		instance = null;
		throw e;
	});
	return instance;
}
