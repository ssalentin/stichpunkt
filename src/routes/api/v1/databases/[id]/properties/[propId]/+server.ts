import { json } from '@sveltejs/kit';
import { getCollections } from '#lib/server/collection-service';
import { fail, readJson } from '#lib/server/http';
import type { RequestHandler } from './$types';

/** Rename or update options/config of a property. */
export const PATCH: RequestHandler = async ({ params, request }) => {
	try {
		const body = await readJson(request, 32 * 1024);
		return json(
			getCollections().updateProperty(params.id, params.propId, {
				name: body.name,
				options: body.options,
				config: body.config
			})
		);
	} catch (e) {
		return fail(e);
	}
};

export const DELETE: RequestHandler = async ({ params }) => {
	try {
		getCollections().deleteProperty(params.id, params.propId);
		return json({ id: params.propId, deleted: true });
	} catch (e) {
		return fail(e);
	}
};
