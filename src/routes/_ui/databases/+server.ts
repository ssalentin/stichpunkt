import fs from 'node:fs';
import { json } from '@sveltejs/kit';
import { collectionsIfOpen, getCollections } from '#lib/server/collection-service';
import { collectionsFile } from '#lib/server/collections';
import { getMdwiki } from '#lib/server/service';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
	const mdwiki = await getMdwiki();
	const store = collectionsIfOpen() ?? (fs.existsSync(collectionsFile(mdwiki.config.spaceDir)) ? getCollections() : null);
	if (!store) return json([], { headers: { 'cache-control': 'no-store' } });
	const list = store.list().map((c) => ({ id: c.id, name: c.name, icon: c.icon, row_count: c.row_count }));
	return json(list, { headers: { 'cache-control': 'private, no-cache', etag: `"dbs-${store.version}"` } });
};
