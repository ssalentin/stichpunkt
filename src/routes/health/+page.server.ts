import fs from 'node:fs';
import { collectionsIfOpen, getCollections } from '#lib/server/collection-service';
import { collectionsFile } from '#lib/server/collections';
import { getMdwiki } from '#lib/server/service';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	const mdwiki = await getMdwiki();
	const [links, manifest] = await Promise.all([mdwiki.checkLinks(undefined, false), mdwiki.checkManifest()]);
	const store = collectionsIfOpen() ?? (fs.existsSync(collectionsFile(mdwiki.config.spaceDir)) ? getCollections() : null);
	const collectionsCount = store ? store.list().length : 0;
	return { links, manifest, collectionsCount };
};
