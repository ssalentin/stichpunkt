import { json } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { fail, readJson } from '#lib/server/http';
import type { RequestHandler } from './$types';

/** Add a property to a collection. Body: { name, type, options?, config? } */
export const POST: RequestHandler = async ({ params, request }) => {
	try {
		const body = await readJson(request, 32 * 1024);
		return json(getCollections().addProperty(params.id, body), { status: 201 });
	} catch (e) {
		return fail(e);
	}
};
