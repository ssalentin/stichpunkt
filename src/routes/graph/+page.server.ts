import { getMdwiki } from '#lib/server/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => {
	const mdwiki = await getMdwiki();
	const focus = url.searchParams.get('focus') ?? '';
	return {
		graph: mdwiki.graphData(),
		focus
	};
};
