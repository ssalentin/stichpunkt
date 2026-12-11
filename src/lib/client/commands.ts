import { goto } from '$app/navigation';
import { copyText } from '#lib/client/clipboard';
import { effectiveTheme, setTheme } from '#lib/client/theme';
import type { Titled } from '#lib/fuzzy';
import { toggleFocusMode, toast, ui } from '#lib/ui.svelte';

export interface TitledItem extends Titled {
	layer?: string;
}

export interface TagSummary {
	name: string;
	count: number;
}

export interface DatabaseSummary {
	id: string;
	name: string;
	icon: string | null;
	row_count: number;
}

export interface PaletteCommand {
	id: string;
	label: string;
	hint: string;
	keywords: string;
	run: () => void;
}

let cachedTitles: { version: number; data: TitledItem[] } | null = null;
let cachedTags: { version: number; data: TagSummary[] } | null = null;
let cachedDbs: { version: number; data: DatabaseSummary[] } | null = null;

export async function loadTitles(): Promise<TitledItem[]> {
	if (cachedTitles && cachedTitles.version === ui.dataVersion) return cachedTitles.data;
	try {
		const res = await fetch('/_ui/titles');
		if (!res.ok) return cachedTitles?.data ?? [];
		const data = (await res.json()) as TitledItem[];
		cachedTitles = { version: ui.dataVersion, data };
		return data;
	} catch {
		return cachedTitles?.data ?? [];
	}
}

export async function loadTags(): Promise<TagSummary[]> {
	if (cachedTags && cachedTags.version === ui.dataVersion) return cachedTags.data;
	try {
		const res = await fetch('/_ui/tags');
		if (!res.ok) return cachedTags?.data ?? [];
		const data = (await res.json()) as TagSummary[];
		cachedTags = { version: ui.dataVersion, data };
		return data;
	} catch {
		return cachedTags?.data ?? [];
	}
}

export async function loadDatabases(): Promise<DatabaseSummary[]> {
	if (cachedDbs && cachedDbs.version === ui.dataVersion) return cachedDbs.data;
	try {
		const res = await fetch('/_ui/databases');
		if (!res.ok) return cachedDbs?.data ?? [];
		const data = (await res.json()) as DatabaseSummary[];
		cachedDbs = { version: ui.dataVersion, data };
		return data;
	} catch {
		return cachedDbs?.data ?? [];
	}
}

export function buildCommands(ctx: {
	currentPagePath?: string;
	toggleTree?: () => void;
	togglePanel?: () => void;
}): PaletteCommand[] {
	const list: PaletteCommand[] = [
		{
			id: 'theme',
			label: 'Toggle color theme',
			hint: 'light / dark',
			keywords: 'theme dark light appearance',
			run: () => {
				const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
				setTheme(next);
				toast(`Theme: ${next}`);
			}
		},
		{
			id: 'focus',
			label: ui.focusMode ? 'Exit focus mode' : 'Enter focus mode',
			hint: 'shortcut f',
			keywords: 'focus distraction free zen read',
			run: () => {
				const on = toggleFocusMode();
				toast(on ? 'Focus mode on' : 'Focus mode off');
			}
		},
		{
			id: 'graph',
			label: 'Open Knowledge Graph',
			hint: 'shortcut g g',
			keywords: 'graph network links visualization',
			run: () => void goto('/graph')
		},
		{
			id: 'health',
			label: 'Open Link Health & Audit',
			hint: 'shortcut g l',
			keywords: 'health audit dead links orphans manifest',
			run: () => void goto('/health')
		},
		{
			id: 'databases',
			label: 'Open Databases',
			hint: 'shortcut g d',
			keywords: 'databases collections tables boards',
			run: () => void goto('/databases')
		},
		{
			id: 'activity',
			label: 'Open Activity feed',
			hint: 'shortcut g a',
			keywords: 'activity revisions changelog history',
			run: () => void goto('/activity')
		},
		{
			id: 'manifest',
			label: 'Open Manifest',
			hint: 'shortcut g m',
			keywords: 'manifest rules schema',
			run: () => void goto('/manifest')
		},
		{
			id: 'search',
			label: 'Open Full-Text Search',
			hint: 'shortcut g s',
			keywords: 'search fulltext find query',
			run: () => void goto('/search')
		},
		{
			id: 'shortcuts',
			label: 'Show Keyboard Shortcuts',
			hint: 'shortcut ?',
			keywords: 'shortcuts help hotkeys keys',
			run: () => {
				ui.shortcutsOpen = true;
			}
		}
	];

	if (ctx.toggleTree) {
		list.push({
			id: 'toggle-tree',
			label: 'Toggle left navigation sidebar',
			hint: 'shortcut [',
			keywords: 'sidebar tree navigation left toggle',
			run: ctx.toggleTree
		});
	}
	if (ctx.togglePanel) {
		list.push({
			id: 'toggle-panel',
			label: 'Toggle right details panel',
			hint: 'shortcut ]',
			keywords: 'panel outline backlinks right toggle',
			run: ctx.togglePanel
		});
	}
	if (ctx.currentPagePath) {
		const pagePath = ctx.currentPagePath;
		list.unshift(
			{
				id: 'copy-wikilink',
				label: `Copy [[${pagePath}]]`,
				hint: 'wikilink',
				keywords: 'copy wikilink link path',
				run: async () => {
					toast((await copyText(`[[${pagePath}]]`)) ? 'Wikilink copied' : 'Copy failed: clipboard blocked');
				}
			},
			{
				id: 'page-history',
				label: 'View page revision history',
				hint: pagePath,
				keywords: 'history revisions diff versions',
				run: () => void goto(`/history/${encodeURI(pagePath)}`)
			}
		);
	}
	return list;
}
