import { fail, redirect } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { collectionWriteEnabled, collectionWriteRefusal } from '#lib/server/collection-write';
import {
	AGGREGATE_FNS,
	CollectionError,
	MAX_AGGREGATES,
	PROPERTY_TYPES,
	ROLLUP_FNS,
	VIEW_LAYOUTS,
	aggregateAllowed,
	type AggregateFn,
	type Aggregates,
	type BulkTarget,
	type CollectionView,
	type Filter,
	type GroupBy,
	type Property,
	type RowBacklink,
	type RowRecord,
	type Sort,
	type ViewLayout
} from '#lib/server/collections';
import { MdwikiError } from '#lib/server/errors';
import { renderBody } from '#lib/server/markdown';
import { getMdwiki } from '#lib/server/service';
import { EMPTY_GROUP_KEY, groupKeyOf, parseCollapsedParam } from '#lib/group-key';
import type { Actions, PageServerLoad } from './$types';

const OPS = ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'] as const;
const MAX_FORM_BYTES = 1024 * 1024 + 64 * 1024;
const AGG_FN_SET = new Set<string>(AGGREGATE_FNS);
const VIEW_LAYOUT_SET = new Set<string>(VIEW_LAYOUTS);

function parseAggOverrides(properties: Property[], aggParam: string, target: Aggregates): void {
	const byName = new Map(properties.map((p) => [p.name.toLowerCase(), p]));
	for (const item of aggParam.split(',')) {
		const trimmed = item.trim();
		if (!trimmed) continue;
		const colon = trimmed.lastIndexOf(':');
		if (colon <= 0) continue;
		let rawName = trimmed.slice(0, colon);
		try {
			rawName = decodeURIComponent(rawName);
		} catch {
			/* keep raw string if malformed */
		}
		const fn = trimmed.slice(colon + 1).trim();
		const prop = byName.get(rawName.trim().toLowerCase());
		if (!prop) continue;
		if (!fn || fn === 'none') {
			delete target[prop.name];
			continue;
		}
		if (AGG_FN_SET.has(fn) && aggregateAllowed(fn as AggregateFn, prop.type)) {
			// normalize casing if an older key existed with different case
			for (const existingKey of Object.keys(target)) {
				if (existingKey.toLowerCase() === prop.name.toLowerCase()) delete target[existingKey];
			}
			target[prop.name] = fn as AggregateFn;
		}
	}
}

/**
 * Resolve grouping and aggregates for one page load or view save. `groupInput` is the raw
 * `?group=` (or form) value: null means absent, then the view's group_by applies; an empty string
 * forces grouping off; a name overrides the view. Saved-view entries whose property no longer
 * exists, or whose function no longer fits the type, are dropped — never fatal. Active grouping
 * without a saved aggregates config uses the defaults: sum for numbers, count_values otherwise.
 */
function resolveGrouping(
	properties: Property[],
	selected: CollectionView | undefined,
	groupInput: string | null,
	columnNames: string[],
	aggParam: string | null = null
): { group_by: GroupBy | null; aggregates: Aggregates } {
	const byName = new Map(properties.map((p) => [p.name.toLowerCase(), p]));
	let group_by: GroupBy | null = null;
	if (groupInput === null) {
		if (selected?.group_by && byName.has(selected.group_by.property.toLowerCase())) group_by = selected.group_by;
	} else if (groupInput.trim()) {
		const prop = byName.get(groupInput.trim().toLowerCase());
		// an unknown explicit property stays as given: the store answers 400 bad_group, like unknown filters
		group_by = { property: prop ? prop.name : groupInput.trim(), direction: 'asc' };
	}
	const aggregates: Aggregates = {};
	for (const [name, fn] of Object.entries(selected?.aggregates ?? {})) {
		const prop = byName.get(name.toLowerCase());
		if (prop && aggregateAllowed(fn, prop.type)) aggregates[name] = fn;
	}
	if (aggParam !== null) {
		parseAggOverrides(properties, aggParam, aggregates);
	}
	if (group_by && Object.keys(aggregates).length === 0 && aggParam === null) {
		for (const name of columnNames) {
			if (Object.keys(aggregates).length >= MAX_AGGREGATES) break;
			const prop = byName.get(name.toLowerCase());
			if (prop) aggregates[name] = prop.type === 'number' ? 'sum' : 'count_values';
		}
	}
	return { group_by, aggregates };
}

/** Filters and sorts from the repeated `p{i}/o{i}/v{i}` and `sort=prop:dir` fields, load and form alike. */
function formQuery(get: (key: string) => string | undefined): { filters: Filter[]; sorts: Sort[] } {
	const filters: Filter[] = [];
	for (let i = 0; i < 5; i++) {
		const property = get(`p${i}`)?.trim();
		if (!property) continue;
		const op = get(`o${i}`) ?? 'contains';
		const value = get(`v${i}`) ?? '';
		filters.push({ property, op: op as Filter['op'], value: op === 'is_empty' || op === 'is_not_empty' ? undefined : value });
	}
	const sorts: Sort[] = [];
	const sortParam = get('sort') ?? '';
	if (sortParam.includes(':')) {
		const splitAt = sortParam.lastIndexOf(':');
		const property = sortParam.slice(0, splitAt);
		const direction = sortParam.slice(splitAt + 1);
		if (property) sorts.push({ property, direction: direction === 'desc' ? 'desc' : 'asc' });
	}
	return { filters, sorts };
}

function resolveColumns(properties: Property[], selected: CollectionView | undefined, colsParam: string | null): string[] {
	const titleProp = properties.find((p) => p.type === 'title');
	const byName = new Map(properties.map((p) => [p.name.toLowerCase(), p.name]));
	if (colsParam !== null) {
		const picked: string[] = [];
		const seen = new Set<string>();
		for (const raw of colsParam.split(',')) {
			let decoded = raw.trim();
			try {
				decoded = decodeURIComponent(decoded);
			} catch {
				/* keep raw */
			}
			const canonical = byName.get(decoded.toLowerCase());
			if (canonical && !seen.has(canonical)) {
				seen.add(canonical);
				picked.push(canonical);
			}
		}
		if (titleProp && !seen.has(titleProp.name)) picked.unshift(titleProp.name);
		if (picked.length) return picked;
	}
	if (selected?.columns?.length) {
		const kept = selected.columns.map((c) => byName.get(c.toLowerCase())).filter((c): c is string => !!c);
		if (titleProp && !kept.includes(titleProp.name)) kept.unshift(titleProp.name);
		if (kept.length) return kept;
	}
	return properties.map((p) => p.name);
}

function rowMatchesQuickSearch(row: RowRecord, needle: string): boolean {
	for (const value of Object.values(row.values)) {
		if (value === null || value === undefined) continue;
		if (Array.isArray(value)) {
			if (value.some((v) => String(v).toLowerCase().includes(needle))) return true;
		} else if (String(value).toLowerCase().includes(needle)) {
			return true;
		}
	}
	for (const rels of Object.values(row.resolved_relations ?? {})) {
		if (rels.some((r) => r.title.toLowerCase().includes(needle))) return true;
	}
	return false;
}

export const load: PageServerLoad = async ({ params, url }) => {
	const store = getCollections();
	const collection = store.get(params.id);
	const views = store.views(params.id);
	const view = url.searchParams.get('view') ?? '';
	const { filters, sorts } = formQuery((key) => url.searchParams.get(key) ?? undefined);
	const selected = views.find((v) => v.id === view);
	const effectiveFilters = filters.length ? filters : (selected?.filters ?? []);
	const effectiveSorts = sorts.length ? sorts : (selected?.sorts ?? []);
	const columns = resolveColumns(collection.properties, selected, url.searchParams.get('cols'));
	const layoutRaw = url.searchParams.get('layout');
	const layout: ViewLayout = layoutRaw && VIEW_LAYOUT_SET.has(layoutRaw) ? (layoutRaw as ViewLayout) : (selected?.layout ?? 'table');

	const boardByParam = url.searchParams.get('board_by');
	const pickProp = (name: string | null | undefined) =>
		name ? collection.properties.find((p) => p.name.toLowerCase() === name.trim().toLowerCase())?.name : undefined;
	const boardBy =
		pickProp(boardByParam) ??
		pickProp(selected?.board_by) ??
		collection.properties.find((p) => p.type === 'select')?.name ??
		collection.properties.find((p) => p.type === 'checkbox')?.name ??
		'';

	const aggParam = url.searchParams.get('agg');
	const grouping = resolveGrouping(collection.properties, selected, url.searchParams.get('group'), columns, aggParam);
	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
	const defaultLimit = layout === 'board' ? 200 : 100;
	const limit = q ? 500 : Math.min(Math.max(Number(url.searchParams.get('limit')) || defaultLimit, 1), 500);
	const offset = q ? 0 : Math.max(Number(url.searchParams.get('offset')) || 0, 0);

	const result = store.query(params.id, {
		filters: effectiveFilters,
		sorts: effectiveSorts,
		limit,
		offset,
		group_by: grouping.group_by,
		aggregates: grouping.aggregates
	});

	// Collapsed groups: member rows are hidden server-side; headers and counts come from `groups`,
	// which covers the whole filtered set, so a collapsed group still shows its true count.
	const collapsed = parseCollapsedParam(url.searchParams.get('collapsed'));
	const groupProp = grouping.group_by
		? collection.properties.find((p) => p.name.toLowerCase() === grouping.group_by!.property.toLowerCase())
		: undefined;
	const collapsedSet = new Set(collapsed);
	let rows = groupProp
		? result.rows.filter((row) => !collapsedSet.has(groupKeyOf(groupProp, row.values[groupProp.name]) ?? EMPTY_GROUP_KEY))
		: result.rows;

	if (q) {
		const needle = q.toLowerCase();
		rows = rows.filter((row) => rowMatchesQuickSearch(row, needle));
	}

	const peekId = url.searchParams.get('row') ?? url.searchParams.get('edit') ?? '';
	const creating = url.searchParams.get('new') === '1';
	let peekRow: RowRecord | null = null;
	if (peekId) {
		try {
			peekRow = store.getRow(params.id, peekId);
		} catch {
			peekRow = null;
		}
	}

	let peek: {
		row: RowRecord;
		renderedContent: string;
		backlinks: RowBacklink[];
		revisions: Record<string, unknown>[];
	} | null = null;
	if (peekRow) {
		let renderedContent = '';
		if (peekRow.content && peekRow.content.trim()) {
			const mdwiki = await getMdwiki();
			renderedContent = renderBody(peekRow.content, {
				dir: '',
				resolve: (t) => mdwiki.index.resolve(t, ''),
				label: (p) => mdwiki.index.displayName(p)
			}).html;
		}
		peek = {
			row: peekRow,
			renderedContent,
			backlinks: store.rowBacklinks(params.id, peekRow.id),
			revisions: store.history(params.id, peekRow.id, 15)
		};
	}

	const canEdit = collectionWriteEnabled();
	const relationTargets: Record<string, { id: string; title: string }[]> = {};
	if (canEdit && (peekRow || creating)) {
		for (const prop of collection.properties) {
			if (prop.type !== 'relation' || !prop.config || !('target_collection_id' in prop.config)) continue;
			const targetId = prop.config.target_collection_id;
			if (relationTargets[targetId]) continue;
			try {
				relationTargets[targetId] = store.relationTargets(targetId, 300);
			} catch {
				relationTargets[targetId] = [];
			}
		}
	}

	const allCollections = store.list().map((c) => ({
		id: c.id,
		name: c.name,
		icon: c.icon,
		properties: c.properties.map((p) => ({ name: p.name, type: p.type }))
	}));

	return {
		collection,
		views,
		view,
		columns,
		colsExplicit: url.searchParams.has('cols'),
		layout,
		boardBy,
		q,
		filters: effectiveFilters,
		sorts: effectiveSorts,
		ops: OPS,
		limit,
		offset,
		rows,
		total: q ? rows.length : result.total,
		groups: result.groups,
		aggregates: result.aggregates,
		activeAggregates: grouping.aggregates,
		aggParam,
		group: grouping.group_by?.property ?? '',
		groupParam: url.searchParams.get('group'),
		collapsed,
		canEdit,
		editing: peekRow,
		peek,
		creating,
		presetProp: url.searchParams.get('preset_prop') ?? '',
		presetVal: url.searchParams.get('preset_val') ?? '',
		relationTargets,
		allCollections,
		propertyTypes: PROPERTY_TYPES.filter((t) => t !== 'title'),
		rollupFns: ROLLUP_FNS,
		aggregateFns: AGGREGATE_FNS,
		saved: url.searchParams.get('saved') === '1',
		bulk: url.searchParams.get('bulk') === '1',
		batch: url.searchParams.get('batch') ?? '',
		batches: canEdit ? store.batches(params.id, 10) : []
	};
};

function valuesFromForm(form: FormData, properties: Property[]): Record<string, unknown> {
	const values: Record<string, unknown> = {};
	for (const prop of properties) {
		if (prop.type === 'rollup') continue;
		const raw = form.getAll(`p:${prop.name}`).map((v) => String(v));
		if (prop.type === 'checkbox') values[prop.name] = raw.includes('1');
		else if (prop.type === 'multi_select' || prop.type === 'relation') values[prop.name] = raw.filter((v) => v !== '');
		else values[prop.name] = raw.length ? raw[raw.length - 1] : '';
	}
	return values;
}

function formTooLarge(form: FormData): boolean {
	let total = 0;
	for (const [, value] of form.entries()) {
		total += typeof value === 'string' ? value.length : value.size;
		if (total > MAX_FORM_BYTES) return true;
	}
	return false;
}

export const actions: Actions = {
	save: async ({ request, params, url }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		if (formTooLarge(form)) return fail(413, { error: 'The row is too large.' });
		const store = getCollections();
		const collection = store.get(params.id);
		const rowId = String(form.get('row_id') ?? '');
		const values = valuesFromForm(form, collection.properties);
		const content = form.has('content') ? String(form.get('content')) : undefined;
		try {
			if (rowId) {
				const base = String(form.get('base_updated_at') ?? '');
				if (!base) return fail(400, { error: 'Missing row version. Reload and try again.' });
				store.updateRow(params.id, rowId, values, 'web-ui', base, content);
			} else {
				store.createRow(params.id, values, 'web-ui', content);
			}
		} catch (e) {
			if (e instanceof MdwikiError) {
				return fail(e.status === 409 ? 409 : 400, {
					error: e.status === 409 ? 'This row changed while you were editing. Reload and merge your changes.' : e.message
				});
			}
			throw e;
		}
		throw redirect(303, withFlag(url, 'saved'));
	},
	patchCell: async ({ request, params }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		const rowId = String(form.get('row_id') ?? '');
		const propName = String(form.get('property') ?? '');
		const base = String(form.get('base_updated_at') ?? '');
		if (!rowId || !propName) return fail(400, { error: 'Missing row or property.' });
		const store = getCollections();
		const collection = store.get(params.id);
		const prop = collection.properties.find((p) => p.name === propName);
		if (!prop) return fail(400, { error: `Unknown property "${propName}".` });
		if (prop.type === 'rollup') return fail(400, { error: 'Rollup cells are computed and read-only.' });

		const raw = form.getAll('value').map((v) => String(v));
		let val: unknown;
		if (prop.type === 'checkbox') val = raw.includes('1') || raw.includes('true');
		else if (prop.type === 'multi_select' || prop.type === 'relation') val = raw.filter((v) => v !== '');
		else val = raw.length ? raw[raw.length - 1] : '';

		try {
			const row = store.updateRow(params.id, rowId, { [prop.name]: val }, 'web-ui', base || undefined);
			return { ok: true, row };
		} catch (e) {
			if (e instanceof MdwikiError) return fail(e.status, { error: e.message });
			throw e;
		}
	},
	delete: async ({ request, params, url }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		const rowId = String(form.get('row_id') ?? '');
		if (!rowId) return fail(400, { error: 'Missing row.' });
		try {
			getCollections().deleteRow(params.id, rowId, 'web-ui');
		} catch (e) {
			if (e instanceof CollectionError) return fail(e.status, { error: e.message });
			throw e;
		}
		throw redirect(303, withFlag(url, 'saved'));
	},
	/** Persists the current filters, sorts, visible columns, grouping, aggregates, and layout as a named view. */
	saveView: async ({ request, params }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		if (formTooLarge(form)) return fail(413, { error: 'The form is too large.' });
		const store = getCollections();
		const collection = store.get(params.id);
		const { filters, sorts } = formQuery((key) => (form.has(key) ? String(form.get(key)) : undefined));
		const selected = store.views(params.id).find((v) => v.id === String(form.get('view') ?? ''));
		const colsFromForm = form.getAll('col').map(String).filter(Boolean);
		const colsParam = colsFromForm.length ? colsFromForm.join(',') : form.has('cols') ? String(form.get('cols')) : null;
		const columns = resolveColumns(collection.properties, selected, colsParam);
		const groupInput = form.has('group') ? String(form.get('group')) : null;
		const aggParam = form.has('agg') ? String(form.get('agg')) : null;
		const grouping = resolveGrouping(collection.properties, selected, groupInput, columns, aggParam);
		const layoutRaw = form.has('layout') ? String(form.get('layout')) : (selected?.layout ?? 'table');
		const layout: ViewLayout = VIEW_LAYOUT_SET.has(layoutRaw) ? (layoutRaw as ViewLayout) : 'table';
		const boardBy = form.has('board_by') ? String(form.get('board_by')).trim() || null : (selected?.board_by ?? null);

		let view: CollectionView;
		try {
			view = store.saveView(params.id, {
				name: form.get('view_name'),
				filters,
				sorts,
				columns,
				layout,
				board_by: boardBy,
				...grouping
			});
		} catch (e) {
			if (e instanceof MdwikiError) return fail(e.status, { error: e.message });
			throw e;
		}
		throw redirect(303, `/databases/${params.id}?view=${view.id}&saved=1`);
	},
	deleteView: async ({ request, params }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		const viewId = String(form.get('view_id') ?? '');
		if (!viewId) return fail(400, { error: 'Missing view id.' });
		try {
			getCollections().deleteView(params.id, viewId);
		} catch (e) {
			if (e instanceof CollectionError) return fail(e.status, { error: e.message });
			throw e;
		}
		throw redirect(303, `/databases/${params.id}?saved=1`);
	},
	addProperty: async ({ request, params, url }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		const type = String(form.get('type') ?? 'text').trim();
		const payload: Record<string, unknown> = { name, type };
		if (type === 'select' || type === 'multi_select') {
			const opts = String(form.get('options') ?? '')
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			if (opts.length) payload.options = opts;
		} else if (type === 'relation') {
			payload.config = { target_collection_id: String(form.get('target_collection_id') ?? '').trim() };
		} else if (type === 'rollup') {
			const relProp = String(form.get('relation_property') ?? '').trim();
			const targetProp = String(form.get('target_property') ?? '').trim();
			const fn = String(form.get('fn') ?? 'count').trim();
			payload.config = {
				relation_property: relProp,
				fn,
				...(targetProp ? { target_property: targetProp } : {})
			};
		}
		try {
			getCollections().addProperty(params.id, payload);
		} catch (e) {
			if (e instanceof MdwikiError) return fail(e.status, { error: e.message });
			throw e;
		}
		throw redirect(303, withFlag(url, 'saved'));
	},
	/** Applies one property to every ticked row as one batch; the redirect offers to undo it. */
	bulk: async ({ request, params, url }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		if (formTooLarge(form)) return fail(413, { error: 'Too many rows selected.' });
		const store = getCollections();
		const collection = store.get(params.id);
		const propertyName = String(form.get('property') ?? '');
		const property = collection.properties.find((p) => p.name === propertyName);
		if (!property) return fail(400, { error: 'Choose the property to change.' });
		if (property.type === 'title') return fail(400, { error: 'Bulk edit does not change titles.' });
		if (property.type === 'rollup') return fail(400, { error: 'Bulk edit does not change computed rollup properties.' });
		const ids = [...new Set(form.getAll('row_id').map(String).filter((id) => id))];
		if (ids.length === 0) return fail(400, { error: 'Select at least one row first.' });
		const targets: BulkTarget[] = ids.map((id) => {
			const base = String(form.get(`base:${id}`) ?? '');
			return base ? { row_id: id, base_updated_at: base } : { row_id: id };
		});
		let batchId = '';
		try {
			batchId = store.bulkUpdate(params.id, { rows: targets, values: valuesFromForm(form, [property]), actor: 'web-ui' }).batch_id;
		} catch (e) {
			if (e instanceof MdwikiError) return fail(e.status === 409 ? 409 : 400, { error: e.message });
			throw e;
		}
		throw redirect(303, withFlag(url, 'saved', batchId));
	},
	/** Reverses a bulk batch as a new batch; a row that moved since is named in the error. */
	undo: async ({ request, params, url }) => {
		const refusal = collectionWriteRefusal(request.headers);
		if (refusal) return fail(403, { error: refusal });
		const form = await request.formData();
		const batchId = String(form.get('batch_id') ?? '');
		if (!batchId) return fail(400, { error: 'Missing batch.' });
		let undoId = '';
		try {
			undoId = getCollections().undoBatch(params.id, batchId, 'web-ui').batch_id;
		} catch (e) {
			if (e instanceof CollectionError) return fail(e.status, { error: e.message });
			throw e;
		}
		throw redirect(303, withFlag(url, 'saved', undoId));
	}
};

/** Keep view/filter/sort/layout, drop editor/peek state, add confirmation flag and batch. */
function withFlag(url: URL, flag: string, batch?: string): string {
	const next = new URL(url);
	next.searchParams.delete('edit');
	next.searchParams.delete('row');
	next.searchParams.delete('new');
	next.searchParams.delete('bulk');
	next.searchParams.delete('preset_prop');
	next.searchParams.delete('preset_val');
	next.searchParams.set(flag, '1');
	if (batch) next.searchParams.set('batch', batch);
	else next.searchParams.delete('batch');
	return next.pathname + next.search;
}
