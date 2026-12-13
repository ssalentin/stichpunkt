import { describe, expect, it } from 'vitest';
import { layerOfPage, parseManifest, rulesForLayer } from '../src/lib/server/agent-manifest';
import { makeMdwiki } from './helpers';

const MANIFEST = `---
manifest: 1
summary: layers test
pages:
  allowed_tags: [reading-tag]
folders:
  Notes: {}
  Draft: { layer: working }
  Settings: { layer: config }
layers:
  working:
    label: Workshop
    pages:
      allowed_tags: [draft-tag]
    checks: [links]
---
`;

async function space() {
	const { mdwiki } = await makeMdwiki();
	await mdwiki.writePage('MANIFEST', MANIFEST);
	await mdwiki.writePage('Notes/Reading', 'ordinary public note about a quokka\n');
	await mdwiki.writePage('Settings/Rules', 'config page about a quokka\n');
	return mdwiki;
}

describe('layer resolution', () => {
	it('defaults to reading and inherits the folder layer', () => {
		const parsed = parseManifest('---\nmanifest: 1\nsummary: s\nfolders:\n  Draft: { layer: working }\n---\n');
		if (!parsed.ok) throw new Error('manifest');
		expect(layerOfPage(parsed.value.rules, 'Draft/Anything/Deep')).toBe('working');
		expect(layerOfPage(parsed.value.rules, 'Notes/Page')).toBe('reading');
		expect(layerOfPage(parsed.value.rules, 'Root')).toBe('reading');
		expect(layerOfPage(null, 'Draft/Page')).toBe('reading');
	});

	it('merges a layer block per key and replaces checks when set', () => {
		const parsed = parseManifest(MANIFEST);
		if (!parsed.ok) throw new Error('manifest');
		const rules = parsed.value.rules;
		const working = rulesForLayer(rules, 'working');
		expect(working.pages?.allowed_tags).toEqual(['draft-tag']);
		expect(working.checks).toEqual(['links']);
		// an unset key inherits the global rule
		expect(working.pages?.required_frontmatter).toBeUndefined();
		expect(rulesForLayer(rules, 'reading')).toBe(rules);
	});
});

describe('layer visibility in the tools', () => {
	it('accepts empty legacy declarations and rejects writes that would activate them', async () => {
		const mdwiki = await space();
		expect(mdwiki.needsUpgrade()).toBe(false);
		const error = { code: 'upgrade_required' };
		expect(() => mdwiki.validatePage('Draft/Internal', 'text')).toThrow('offline review');
		await expect(mdwiki.writePage('Draft/Internal', 'text')).rejects.toMatchObject(error);
		await expect(mdwiki.appendToPage('Draft/New', 'text')).rejects.toMatchObject(error);
		await expect(mdwiki.movePage('Notes/Reading', 'Draft/Moved')).rejects.toMatchObject(error);
		await expect(mdwiki.writePages([
			{ path: 'MANIFEST', content: MANIFEST.replace('Draft:', 'Other:') },
			{ path: 'Other/Page', content: 'text' }
		])).rejects.toMatchObject(error);
		await expect(mdwiki.writePage('MANIFEST', MANIFEST.replace('Notes: {}', 'Notes: { layer: working }'))).rejects.toMatchObject(error);
		expect(mdwiki.index.get('Other/Page')).toBeUndefined();
		expect(mdwiki.search('quokka').results.map((h) => h.path).sort()).toEqual(['Notes/Reading', 'Settings/Rules']);
	});

	it('adds layer to search hits and per-page counts', async () => {
		const mdwiki = await space();
		const result = mdwiki.search('quokka');
		expect(result.per_page.length).toBeGreaterThan(0);
		expect(result.per_page[0]).toMatchObject({ path: expect.any(String), count: expect.any(Number), layer: expect.any(String) });
	});

	it('pages paging reports total and truncated', async () => {
		const mdwiki = await space();
		const first = mdwiki.listPagesResult('', { limit: 2 });
		expect(first.pages).toHaveLength(2);
		expect(first.total).toBeGreaterThan(2);
		expect(first.truncated).toBe(true);
		const second = mdwiki.listPagesResult('', { limit: 2, offset: 2 });
		expect(second.pages[0].path).not.toBe(first.pages[0].path);
		const rest = mdwiki.listPagesResult('', { limit: 1000 });
		expect(rest.truncated).toBe(false);
	});

	it('keeps the existing behavior without any layer declaration', async () => {
		const { mdwiki } = await makeMdwiki();
		expect(mdwiki.layerOf('Server/Alpha')).toBe('reading');
		expect(mdwiki.search('zebrafish-needle').results.map((h) => h.path)).toContain('Server/Beta');
		expect(mdwiki.listPagesResult('Server').pages.map((p) => p.path)).toEqual(expect.arrayContaining(['Server', 'Server/Alpha', 'Server/Beta']));
	});
});

describe('check_manifest layers', () => {
	it('accepts empty legacy reservations while still checking ordinary folders and blocking legacy writes', async () => {
		const { mdwiki } = await makeMdwiki();
		await mdwiki.writePage('MANIFEST', '---\nmanifest: 1\nsummary: Shared wiki\nfolders:\n  Archive: { layer: working }\n  Empty: {}\nlayers:\n  working: { label: Legacy }\n---\n');
		expect((await mdwiki.checkManifest()).issues.map((issue) => issue.path)).toEqual(['folders.Empty']);
		await mdwiki.writePage('Empty/Page', 'Shared note');
		expect(await mdwiki.checkManifest()).toEqual({ ok: true, issues: [] });
		await expect(mdwiki.writePage('Archive/Page', 'text')).rejects.toMatchObject({ code: 'upgrade_required' });
	});

	it('reports unknown layer blocks, unused layers and tags without tag.define', async () => {
		const { mdwiki } = await makeMdwiki();
		await mdwiki.writePage('MANIFEST', `---
manifest: 1
summary: s
folders:
  Notes: {}
layers:
  working:
    label: Intern
    pages:
      allowed_tags: [nowhere]
  nonsense: {}
---
`);
		const res = await mdwiki.checkManifest();
		expect(res.ok).toBe(false);
		expect(res.issues).toEqual(
			expect.arrayContaining([
				{ path: 'layers.nonsense', message: expect.stringContaining('Unknown layer') },
				{ path: 'layers.working', message: expect.stringContaining('no folder') },
				{ path: 'layers.working.pages.allowed_tags', message: expect.stringContaining('nowhere') }
			])
		);
	});
});

describe('page-level layers', () => {
	const PAGES_MANIFEST = `---
manifest: 1
summary: page layers
folders:
  Work: { layer: working }
layers:
  pages:
    MANIFEST: config
    CONFIG: config
    Work/Mapped: config
  config:
    label: Rules
viewLabels:
  all: Alles
---
`;

	it('resolves layers.pages first, then frontmatter, then folder', async () => {
		const { mdwiki } = await makeMdwiki();
		await mdwiki.writePage('MANIFEST', PAGES_MANIFEST);
		await mdwiki.writePage('Work/Explicit', '---\nlayer: reading\n---\npublic now\n');
		await mdwiki.writePage('Work/Mapped', '---\nlayer: working\n---\nmapped\n');

		expect(mdwiki.layerOf('MANIFEST')).toBe('config');
		expect(mdwiki.layerOf('CONFIG')).toBe('config');
		expect(mdwiki.layerOf('Work/Explicit')).toBe('reading');
		// layers.pages wins even over a contradictory frontmatter value
		expect(mdwiki.layerOf('Work/Mapped')).toBe('config');

		const mapped = mdwiki.listPagesResult();
		expect(mapped.pages.find((p) => p.path === 'MANIFEST')?.layer).toBe('config');
		expect(mapped.pages.find((p) => p.path === 'CONFIG')?.layer).toBe('config');
		const list = mdwiki.listPagesResult('Work');
		expect(list.pages.map((p) => [p.path, p.layer])).toEqual([
			['Work/Explicit', 'reading'],
			['Work/Mapped', 'config']
		]);
		const search = mdwiki.search('public now');
		expect(search.results.find((h) => h.path === 'Work/Explicit')?.layer).toBe('reading');
		expect(mdwiki.search('mapped').results.map((h) => h.path)).toEqual(['Work/Mapped']);
	});

	it('check_manifest rejects bad page paths, unknown layers and invalid frontmatter layers', async () => {
		const { mdwiki } = await makeMdwiki();
		await mdwiki.writePage('MANIFEST', `---
manifest: 1
summary: s
layers:
  pages:
    /Leading: config
    "With.md": working
---
`);
		const paths = await mdwiki.checkManifest();
		expect(paths.ok).toBe(false);
		expect(paths.issues).toEqual(
			expect.arrayContaining([
				{ path: 'layers.pages./Leading', message: expect.stringContaining('leading slash') },
				{ path: 'layers.pages.With.md', message: expect.stringContaining('".md"') }
			])
		);

		await mdwiki.writePage('Broken/Page', '---\nlayer: secret\n---\ntext\n');
		const frontmatter = await mdwiki.checkManifest();
		expect(frontmatter.issues).toEqual(
			expect.arrayContaining([{ path: 'Broken/Page', message: expect.stringContaining('Frontmatter layer "secret"') }])
		);
	});

	it('rejects an unknown value inside layers.pages through the schema', async () => {
		const { mdwiki } = await makeMdwiki();
		await expect(
			mdwiki.writePage('MANIFEST', `---
manifest: 1
summary: s
layers:
  pages:
    Notes/Page: secret
---
`)
		).rejects.toMatchObject({ code: 'manifest_invalid' });
	});
});
