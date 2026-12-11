import { json } from '@sveltejs/kit';
import { getMdwiki } from '#lib/server/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
	const mdwiki = await getMdwiki();
	const q = (url.searchParams.get('q') ?? '').slice(0, 200);
	const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
	const includeWorking = url.searchParams.get('include_working') === '1' || url.searchParams.get('include_working') === 'true';
	const sort = url.searchParams.get('sort') === 'recent' ? 'recent' : 'relevance';
	return json(mdwiki.search(q, limit, includeWorking, sort), { headers: { 'cache-control': 'no-store' } });
};
