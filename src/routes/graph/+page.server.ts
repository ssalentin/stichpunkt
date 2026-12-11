import { getMdwiki } from '#lib/server/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => {
	const mdwiki = await getMdwiki();
	const includeWorking = url.searchParams.get('include_working') === '1' || url.searchParams.get('include_working') === 'true';
	const focus = url.searchParams.get('focus') ?? '';
	return {
		graph: mdwiki.graphData({ includeWorking }),
		includeWorking,
		focus
	};
};
