import { error, json } from '@sveltejs/kit';
import { MdwikiError } from '#lib/server/errors';
import { normalizeRel } from '#lib/server/paths';
import { getMdwiki } from '#lib/server/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, request }) => {
	const mdwiki = await getMdwiki();
	let name: string;
	try {
		name = normalizeRel(params.path.replace(/\/+$/, '').replace(/\.md$/i, ''));
	} catch (e) {
		error(400, e instanceof MdwikiError ? e.message : 'Invalid page name');
	}
	const preview = mdwiki.pagePreview(name);
	if (!preview) error(404, 'Not found');
	const etag = `"prev-${mdwiki.index.version}-${preview.mtime}"`;
	const headers = { 'cache-control': 'private, no-cache', etag };
	if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
	return json(preview, { headers });
};
