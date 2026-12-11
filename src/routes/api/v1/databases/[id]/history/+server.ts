import { json } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { fail } from '#lib/server/http';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url }) => {
	try {
		const store = getCollections();
		store.get(params.id);
		const rowId = url.searchParams.get('row_id')?.trim() || undefined;
		const batchId = url.searchParams.get('batch_id')?.trim() || undefined;
		const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
		const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 50;
		return json({ history: store.history(params.id, rowId, limit, batchId) });
	} catch (e) {
		return fail(e);
	}
};
