import { error } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { exportCollection, exportCollectionCsv, exportFilename } from '#lib/server/collections-export';
import { MdwikiError } from '#lib/server/errors';
import type { RequestHandler } from './$types';

/** Read-only browser export route (behind UI SSO, no bearer token required). */
export const GET: RequestHandler = async ({ params, url }) => {
	const format = url.searchParams.get('format') ?? 'csv';
	if (format !== 'csv' && format !== 'json') {
		error(400, 'format must be "csv" or "json"');
	}
	try {
		const store = getCollections();
		const collection = store.get(params.id);
		const { ascii, encoded } = exportFilename(collection.name, format);
		const body = format === 'json' ? JSON.stringify(exportCollection(store, params.id), null, 2) : exportCollectionCsv(store, params.id);
		const type = format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8';
		return new Response(body, {
			headers: {
				'content-type': type,
				'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
				'cache-control': 'no-store'
			}
		});
	} catch (e) {
		if (e instanceof MdwikiError) error(e.status, e.message);
		throw e;
	}
};
