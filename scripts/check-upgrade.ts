import path from 'node:path';
import { layerOfPage, parseManifest } from '../src/lib/server/agent-manifest';
import { parseFrontmatter } from '../src/lib/server/markdown';
import { fileToPage } from '../src/lib/server/paths';
import { Store } from '../src/lib/server/store';

// Require an explicit restore directory. Never resolve a fallback space or open SQLite.
async function check(root: string) {
	const store = new Store(path.resolve(root), { maxWriteBytes: 0, maxUploadBytes: 0 });
	const file = await store.read('MANIFEST.md');
	if (!file) throw new Error('Missing root MANIFEST.md');
	const parsed = parseManifest(file.data.toString('utf8'));
	if (!parsed.ok) throw new Error('Invalid root MANIFEST.md');
	const files = await store.scan({ strict: true });
	let blocked = 0;
	for (const { rel } of files) {
		const page = await store.read(rel);
		if (!page) throw new Error('Restore changed during check');
		const fm = parseFrontmatter(page.data.toString('utf8'));
		if (fm.error || layerOfPage(parsed.value.rules, fileToPage(rel), fm.data) === 'working') blocked++;
	}
	console.log(`Scanned ${files.length} Markdown files. Files requiring offline review: ${blocked}.`);
	if (blocked) process.exitCode = 1;
}

if (process.argv.length !== 3) {
	console.error('Usage: npm run check:upgrade -- /path/to/isolated-restore');
	process.exitCode = 2;
} else {
	await check(process.argv[2]).catch(() => {
		console.error('Upgrade blocked. Check the directory, permissions and root MANIFEST.md.');
		process.exitCode = 1;
	});
}
