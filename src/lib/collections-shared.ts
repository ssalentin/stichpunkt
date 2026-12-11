import type { AggregateFn, PropertyType } from '#lib/server/collections';

export const CLIENT_AGGREGATE_FNS: readonly AggregateFn[] = ['count', 'count_values', 'sum', 'average', 'min', 'max'];

/** Client/server shared check matching CollectionStore.aggregateAllowed. */
export function aggregateAllowedFor(fn: AggregateFn, type: PropertyType): boolean {
	if (fn === 'count' || fn === 'count_values') return true;
	if (fn === 'sum' || fn === 'average') return type === 'number' || type === 'rollup';
	return type === 'number' || type === 'date' || type === 'text' || type === 'title' || type === 'url' || type === 'email' || type === 'rollup';
}

export function formatCellPreview(value: unknown, type: PropertyType): string {
	if (value === undefined || value === null || value === '') return '';
	if (type === 'checkbox') return value ? '✓' : '—';
	if (Array.isArray(value)) return value.join(', ');
	if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
	return String(value);
}
