import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { makeMdwiki } from './helpers';

const header = '---\nmanifest: 1\nsummary: Shared notes\n';
const legacy = header + 'folders:\n  Archive: { layer: working }\nviewLabels: { all: Everything }\n---\n';

describe('offline restore safety', () => {
	it.each([
		[legacy, 'Archive/One', 'text'],
		[header + 'layers:\n  pages: { One: working }\n---\n', 'One', 'text'],
		[header + '---\n', 'One', '---\nlayer: working\n---\ntext'],
		['---\nmanifest: 1\n---\n', 'One', 'text']
	])('blocks an incompatible restore until reviewed (%#)', async (manifest, name, content) => {
		const { mdwiki, dir } = await makeMdwiki();
		expect(mdwiki.needsUpgrade()).toBe(false);
		const file = path.join(dir, name + '.md');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		fs.writeFileSync(path.join(dir, 'MANIFEST.md'), manifest);
		await mdwiki.index.refresh();
		expect(mdwiki.needsUpgrade()).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(content);
		expect(fs.readFileSync(path.join(dir, 'MANIFEST.md'), 'utf8')).toBe(manifest);
	});

	it('checks an explicit copy without writing files or printing page names or content', async () => {
		const { dir } = await makeMdwiki();
		const check = () => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/check-upgrade.ts', dir], { encoding: 'utf8' });
		expect(check().status).toBe(1);
		fs.writeFileSync(path.join(dir, 'MANIFEST.md'), legacy);
		expect(check().status).toBe(0);
		fs.mkdirSync(path.join(dir, 'Archive'));
		const file = path.join(dir, 'Archive', 'MarkerTitle.md');
		fs.writeFileSync(file, 'MarkerBody');
		const before = fs.readdirSync(dir, { recursive: true });
		const result = check();
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('review: 1');
		expect(result.stdout + result.stderr).not.toContain('Marker');
		expect(fs.readFileSync(file, 'utf8')).toBe('MarkerBody');
		expect(fs.readdirSync(dir, { recursive: true })).toEqual(before);
	});
});

it('stops existing event streams and gates every new request after a legacy restore', async () => {
	const { dir } = await makeMdwiki();
	process.env.SPACE_DIR = dir;
	process.env.MDWIKI_API_TOKEN = 'synthetic-test-token-for-upgrade-guard';
	const { handle } = await import('../src/hooks.server');
	const { getMdwiki } = await import('../src/lib/server/service');
	const { GET } = await import('../src/routes/_ui/events/+server');
	const wiki = await getMdwiki();
	const request = new Request('http://localhost/_ui/events');
	const stream = await GET({ request } as never);
	const reader = stream.body!.getReader();
	try {
		await reader.read(); // retry
		await reader.read(); // hello
		fs.writeFileSync(path.join(dir, 'MANIFEST.md'), legacy);
		fs.mkdirSync(path.join(dir, 'Archive'));
		fs.writeFileSync(path.join(dir, 'Archive', 'Old.md'), 'test marker');
		await wiki.index.refresh();
		expect((await reader.read()).done).toBe(true);
		for (const route of ['/', '/Archive/Old', '/_ui/search', '/mcp', '/api/v1/pages?include_working=1']) {
			const url = new URL(route, 'http://localhost');
			const request = new Request(url, { headers: { authorization: 'Bearer ' + process.env.MDWIKI_API_TOKEN } });
			const res = await handle({ event: { url, request } as never, resolve: async () => new Response('unexpected') });
			expect(res.status).toBe(503);
			expect(res.headers.get('x-mdwiki-upgrade')).toBe('required');
			expect(await res.text()).not.toContain('Old');
		}
	} finally {
		await reader.cancel();
		wiki.stop();
	}
});
