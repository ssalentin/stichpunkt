import { json } from '@sveltejs/kit';
import { getMdwiki } from '#lib/server/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request }) => {
	const mdwiki = await getMdwiki();
	const etag = `"tags-${mdwiki.index.version}"`;
	const headers = { 'cache-control': 'private, no-cache', etag };
	if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
	return json(mdwiki.listTags(), { headers });
};
