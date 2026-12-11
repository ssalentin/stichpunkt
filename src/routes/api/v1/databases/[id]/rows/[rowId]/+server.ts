import { json } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { agentOf, fail, readJson } from '#lib/server/http';
import type { RequestHandler } from './$types';

/** Read one row with Markdown content, resolved relations, backlinks and recent revisions. */
export const GET: RequestHandler = async ({ params }) => {
	try {
		const store = getCollections();
		const row = store.getRow(params.id, params.rowId);
		const backlinks = store.rowBacklinks(params.id, params.rowId);
		const revisions = store.history(params.id, params.rowId, 50);
		return json({ ...row, backlinks, revisions });
	} catch (e) {
		return fail(e);
	}
};

/** Update a row. Body: { values?: {...}, content?, actor?, base_updated_at? } */
export const PATCH: RequestHandler = async ({ params, request }) => {
	try {
		const body = await readJson(request, 1024 * 1024 + 64 * 1024);
		const actor = typeof body.actor === 'string' ? body.actor : (agentOf(request) ?? 'api');
		const base = typeof body.base_updated_at === 'string' ? body.base_updated_at : undefined;
		const content = Object.prototype.hasOwnProperty.call(body, 'content') ? (body.content as never) : undefined;
		return json(getCollections().updateRow(params.id, params.rowId, body.values ?? {}, actor, base, content));
	} catch (e) {
		return fail(e);
	}
};

export const DELETE: RequestHandler = async ({ params, request }) => {
	try {
		getCollections().deleteRow(params.id, params.rowId, agentOf(request) ?? 'api');
		return json({ id: params.rowId, deleted: true });
	} catch (e) {
		return fail(e);
	}
};
