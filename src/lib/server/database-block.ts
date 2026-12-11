import * as yaml from 'js-yaml';
import { escapeHtml } from './markdown';
import type { CollectionStore, Property, RowRecord, Sort } from './collections';

/**
 * Renders a ```` ```database ```` block on a page.
 *
 * The page is a pointer, the collection is canonical: the block names a collection and optional
 * `view`, `limit` or `sort` display settings. The table is read-only and always current, because
 * it is rendered from the store on every request. Edits happen at `/databases/<id>`; rows link there.
 */
export const DATABASE_BLOCK_LIMIT = 200;

export interface DatabaseBlockOptions {
	collection: string;
	view?: string;
	limit?: number;
	sort?: Sort[];
}

/** Parses `collection: Books` (plus optional `view`, `limit`, `sort`) or a bare `Books` line. */
export function parseDatabaseBlockOptions(source: string): DatabaseBlockOptions {
	const lines = source
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l !== '' && !l.startsWith('#'));
	if (!lines.length) throw new Error('The block needs a collection name, e.g. "collection: Books".');
	if (lines.length === 1 && !lines[0].includes(':')) {
		const name = lines[0].replace(/^["']|["']$/g, '').trim();
		if (!name) throw new Error('The block needs a collection name, e.g. "collection: Books".');
		return { collection: name };
	}
	try {
		const parsed = yaml.load(source, { schema: yaml.CORE_SCHEMA });
		if (typeof parsed === 'string' && parsed.trim()) return { collection: parsed.trim() };
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const obj = parsed as Record<string, unknown>;
			const col = typeof obj.collection === 'string' ? obj.collection.trim() : '';
			if (!col) throw new Error('The block needs a collection name, e.g. "collection: Books".');
			const view = typeof obj.view === 'string' && obj.view.trim() ? obj.view.trim() : undefined;
			const limitRaw = typeof obj.limit === 'number' ? obj.limit : undefined;
			const limit = limitRaw && Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), DATABASE_BLOCK_LIMIT) : undefined;
			const sort: Sort[] = [];
			if (typeof obj.sort === 'string' && obj.sort.trim()) {
				const parts = obj.sort.trim().split(/\s+/);
				const property = parts[0];
				const direction = parts[1]?.toLowerCase() === 'desc' ? 'desc' : 'asc';
				if (property) sort.push({ property, direction });
			}
			return { collection: col, view, limit, sort: sort.length ? sort : undefined };
		}
	} catch (e) {
		if (e instanceof Error && e.message.includes('collection name')) throw e;
	}
	const first = lines[0].replace(/^collection\s*:\s*/i, '').trim().replace(/^["']|["']$/g, '').trim();
	if (!first) throw new Error('The block needs a collection name, e.g. "collection: Books".');
	return { collection: first };
}

/** `collection: Bücher` or a bare `Bücher` on the first line. */
export function parseDatabaseBlock(source: string): string {
	return parseDatabaseBlockOptions(source).collection;
}

/**
 * The plain visible text of a cell value, without any HTML: empty for null/undefined/'',
 * arrays joined with ", " (multi_select), everything else through String (checkbox values
 * become their text). One rule for the database block renderer and for the search index.
 */
export function plainCellText(value: unknown): string {
	if (value === null || value === undefined || value === '') return '';
	if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
	return String(value);
}

/**
 * A link target for a cell value, or null. Only http(s) and plain mail addresses become links:
 * a `javascript:` or `data:` value in a database row must never turn into an href.
 */
function linkFor(prop: Property, text: string): string | null {
	if (prop.type === 'url') {
		try {
			const url = new URL(text);
			return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
		} catch {
			return null;
		}
	}
	if (prop.type === 'email') {
		const value = text.trim();
		return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? `mailto:${value}` : null;
	}
	return null;
}

/** The visible label: a URL loses its scheme, everything else stays as stored. */
function labelFor(prop: Property, text: string): string {
	return prop.type === 'url' ? text.replace(/^https?:\/\//i, '') : text;
}

function cell(value: unknown, prop: Property, row: RowRecord, collectionId: string): string {
	if (prop.type === 'title') {
		const label = value === null || value === undefined || value === '' ? 'Untitled' : plainCellText(value);
		return `<a class="db-row-link" href="/databases/${encodeURIComponent(collectionId)}?row=${encodeURIComponent(row.id)}">${escapeHtml(label)}</a>`;
	}
	if (prop.type === 'relation') {
		const rels = row.resolved_relations?.[prop.name] ?? [];
		if (!rels.length) return '<span class="muted">–</span>';
		return rels
			.map(
				(r) =>
					`<a class="chip db-rel" href="/databases/${encodeURIComponent(r.collection_id)}?row=${encodeURIComponent(r.id)}">${escapeHtml(r.title)}</a>`
			)
			.join(' ');
	}
	if (prop.type === 'checkbox') {
		return value === true ? '<span class="db-check on">✓</span>' : '<span class="muted">–</span>';
	}
	if (value === null || value === undefined || value === '') return '<span class="muted">–</span>';
	if (prop.type === 'select') {
		return `<span class="chip">${escapeHtml(plainCellText(value))}</span>`;
	}
	if (prop.type === 'multi_select' && Array.isArray(value)) {
		if (!value.length) return '<span class="muted">–</span>';
		return value.map((v) => `<span class="chip">${escapeHtml(String(v))}</span>`).join(' ');
	}
	const text = plainCellText(value);
	const href = linkFor(prop, text);
	if (href) {
		return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(text)}">${escapeHtml(labelFor(prop, text))}</a>`;
	}
	return escapeHtml(text);
}

export function renderDatabaseBlock(store: CollectionStore, source: string): string {
	const opts = parseDatabaseBlockOptions(source);
	const collection = store.list().find((c) => c.name.toLowerCase() === opts.collection.toLowerCase());
	if (!collection) {
		return `<div class="db-block error"><p><strong>Collection “${escapeHtml(opts.collection)}” not found.</strong></p><pre><code>${escapeHtml(source)}</code></pre></div>`;
	}
	const views = store.views(collection.id);
	const matchedView = opts.view ? views.find((v) => v.id === opts.view || v.name.toLowerCase() === opts.view!.toLowerCase()) : undefined;
	const visibleCols = matchedView?.columns?.length
		? collection.properties.filter((p) => matchedView.columns!.includes(p.name))
		: collection.properties;
	const result = store.query(collection.id, {
		view: matchedView?.id,
		sorts: opts.sort,
		limit: opts.limit ?? DATABASE_BLOCK_LIMIT
	});
	const head = visibleCols.map((p) => `<th>${escapeHtml(p.name)}</th>`).join('');
	const body = result.rows
		.map((row) => {
			const cells = visibleCols.map((p) => {
				const value = (row.values as Record<string, unknown>)[p.name];
				const text =
					p.type === 'relation'
						? (row.resolved_relations?.[p.name]?.map((r) => r.title).join(', ') ?? '')
						: plainCellText(value);
				const title = text ? ` title="${escapeHtml(text)}"` : '';
				return `<td${title}>${cell(value, p, row, collection.id)}</td>`;
			});
			return `<tr>${cells.join('')}</tr>`;
		})
		.join('');
	const more =
		result.total > result.rows.length
			? `<p class="muted">Showing ${result.rows.length} of ${result.total} rows. View all in database.</p>`
			: '';
	const openHref = matchedView
		? `/databases/${encodeURIComponent(collection.id)}?view=${encodeURIComponent(matchedView.id)}`
		: `/databases/${encodeURIComponent(collection.id)}`;
	return [
		'<div class="db-block">',
		`<div class="db-head"><span class="db-name">${escapeHtml(collection.name)}${matchedView ? ` · ${escapeHtml(matchedView.name)}` : ''}</span>`,
		`<a class="db-open" href="${openHref}">Open</a></div>`,
		'<div class="db-scroll"><table>',
		`<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`,
		more,
		'</div>'
	].join('');
}

export function renderDatabaseError(source: string, message: string): string {
	return `<div class="db-block error"><p><strong>${escapeHtml(message)}</strong></p><pre><code>${escapeHtml(source)}</code></pre></div>`;
}
