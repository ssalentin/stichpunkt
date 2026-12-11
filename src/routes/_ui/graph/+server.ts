import { json } from '@sveltejs/kit';
import { getMdwiki } from '#lib/server/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, request }) => {
	const mdwiki = await getMdwiki();
	const includeWorking = url.searchParams.get('include_working') === '1' || url.searchParams.get('include_working') === 'true';
	const etag = `"graph-${mdwiki.navKey()}-${includeWorking ? '1' : '0'}"`;
	const headers = { 'cache-control': 'private, no-cache', etag };
	if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
	return json(mdwiki.graphData({ includeWorking }), { headers });
};
