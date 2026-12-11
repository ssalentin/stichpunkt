<script lang="ts">
	import Icon from './Icon.svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		buildCommands,
		loadDatabases,
		loadTags,
		loadTitles,
		type DatabaseSummary,
		type TagSummary,
		type TitledItem
	} from '#lib/client/commands';
	import { fuzzyScore, highlightSegments, rank } from '#lib/fuzzy';
	import { layerInView } from '#lib/layers';
	import type { SearchHit } from '#lib/server/search';
	import { recentPages, ui } from '#lib/ui.svelte';
	import { tick } from 'svelte';

	let {
		toggleTree,
		togglePanel
	}: {
		toggleTree?: () => void;
		togglePanel?: () => void;
	} = $props();

	let q = $state('');
	let titles = $state<TitledItem[]>([]);
	let tags = $state<TagSummary[]>([]);
	let databases = $state<DatabaseSummary[]>([]);
	let snippetHits = $state<SearchHit[]>([]);
	let searching = $state(false);
	let sel = $state(0);
	let input: HTMLInputElement | undefined = $state();
	const mode = $derived(ui.switcher);

	const trimmed = $derived(q.trim());
	const prefixMode = $derived(
		trimmed.startsWith('>') ? 'command' : trimmed.startsWith('#') ? 'tag' : trimmed.startsWith('@') ? 'heading' : 'all'
	);
	const needle = $derived(prefixMode === 'all' ? trimmed : trimmed.slice(1).trim());

	$effect(() => {
		if (!mode) return;
		q = '';
		sel = 0;
		snippetHits = [];
		void Promise.all([loadTitles(), loadTags(), loadDatabases()]).then(([t, tg, dbs]) => {
			titles = t;
			tags = tg;
			databases = dbs;
		});
		void tick().then(() => input?.focus());
	});

	// Debounced live full-text hits for queries >= 2 chars in default mode
	$effect(() => {
		if (!mode || prefixMode !== 'all' || needle.length < 2) {
			snippetHits = [];
			searching = false;
			return;
		}
		const query = needle;
		const controller = new AbortController();
		const timer = setTimeout(async () => {
			searching = true;
			try {
				const inc = ui.layerView === 'reading' ? '0' : '1';
				const res = await fetch(`/_ui/search?q=${encodeURIComponent(query)}&limit=6&include_working=${inc}`, {
					signal: controller.signal
				});
				if (!res.ok) return;
				const data = (await res.json()) as { results?: SearchHit[] };
				snippetHits = (data.results ?? []).slice(0, 5);
			} catch {
				/* aborted or network issue */
			} finally {
				searching = false;
			}
		}, 130);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	});

	const visibleItems = $derived(titles.filter((item) => layerInView(item.layer ?? 'reading', ui.layerView)));
	const currentHeadings = $derived<{ level: number; text: string; slug: string }[]>(
		page.data.kind === 'page' && page.data.view?.headings ? page.data.view.headings : []
	);
	const currentPagePath = $derived<string | undefined>(page.data.kind === 'page' && page.data.view?.path ? page.data.view.path : undefined);

	type RowIcon = 'file' | 'database' | 'command' | 'hash' | 'text' | 'search';
	interface Row {
		id: string;
		label: string;
		hint?: string;
		snippet?: string;
		icon: RowIcon;
		hl?: string;
		go: () => void;
	}

	function execCommand(fn: () => void) {
		ui.switcher = null;
		fn();
	}

	function open(href: string) {
		ui.switcher = null;
		void goto(href);
	}

	const rows = $derived.by<Row[]>(() => {
		const out: Row[] = [];
		if (!mode) return out;

		if (prefixMode === 'command') {
			const cmds = buildCommands({ currentPagePath, toggleTree, togglePanel });
			const ranked = cmds
				.map((c) => ({
					c,
					s: needle ? Math.max(fuzzyScore(needle, c.label), fuzzyScore(needle, c.keywords)) : 0
				}))
				.filter((x) => x.s >= 0)
				.sort((a, b) => b.s - a.s);
			for (const { c } of ranked) {
				out.push({
					id: `cmd:${c.id}`,
					label: c.label,
					hint: c.hint,
					icon: 'command',
					hl: needle,
					go: () => execCommand(c.run)
				});
			}
			return out;
		}

		if (prefixMode === 'tag') {
			const ranked = tags
				.map((t) => ({ t, s: needle ? fuzzyScore(needle, t.name) : t.count }))
				.filter((x) => x.s >= 0)
				.sort((a, b) => b.s - a.s)
				.slice(0, 14);
			for (const { t } of ranked) {
				out.push({
					id: `tag:${t.name}`,
					label: `#${t.name}`,
					hint: `${t.count} ${t.count === 1 ? 'page' : 'pages'}`,
					icon: 'hash',
					hl: needle,
					go: () => open(`/tag/${encodeURI(t.name)}`)
				});
			}
			return out;
		}

		if (prefixMode === 'heading') {
			const ranked = currentHeadings
				.map((h) => ({ h, s: needle ? fuzzyScore(needle, h.text) : 0 }))
				.filter((x) => x.s >= 0);
			for (const { h } of ranked.slice(0, 14)) {
				out.push({
					id: `hd:${h.slug}`,
					label: h.text,
					hint: `h${h.level}`,
					icon: 'text',
					hl: needle,
					go: () => {
						ui.switcher = null;
						const el = document.getElementById(h.slug);
						if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
					}
				});
			}
			return out;
		}

		// Default mode: pages + matching databases + instant full-text hits + full-search action
		const matches = rank(visibleItems, needle, recentPages(), needle ? 7 : 10);
		const seenPaths = new Set<string>();
		for (const m of matches) {
			seenPaths.add(m.path);
			out.push({
				id: `p:${m.path}`,
				label: m.title,
				hint: m.path !== m.title ? m.path : undefined,
				icon: 'file',
				hl: needle,
				go: () => open(`/${encodeURI(m.path)}`)
			});
		}

		if (needle && databases.length) {
			const matchedDbs = databases
				.map((d) => ({ d, s: fuzzyScore(needle, d.name) }))
				.filter((x) => x.s >= 0)
				.sort((a, b) => b.s - a.s)
				.slice(0, 3);
			for (const { d } of matchedDbs) {
				out.push({
					id: `db:${d.id}`,
					label: d.name,
					hint: `database · ${d.row_count} ${d.row_count === 1 ? 'row' : 'rows'}`,
					icon: 'database',
					hl: needle,
					go: () => open(`/databases/${encodeURIComponent(d.id)}`)
				});
			}
		}

		for (const hit of snippetHits) {
			if (hit.row) {
				out.push({
					id: `srow:${hit.row.rowId}`,
					label: hit.title,
					hint: `${hit.row.collectionName}${hit.row.property ? ` · ${hit.row.property}` : ''}`,
					snippet: hit.snippet,
					icon: 'database',
					hl: needle,
					go: () => open(hit.row!.href)
				});
			} else if (!seenPaths.has(hit.path) || hit.section.heading) {
				out.push({
					id: `shit:${hit.path}:${hit.section.slug}`,
					label: hit.title,
					hint: hit.section.heading ? `${hit.path} › ${hit.section.heading}` : hit.path,
					snippet: hit.snippet,
					icon: 'text',
					hl: needle,
					go: () => open(hit.section.slug ? `/${encodeURI(hit.path)}#${encodeURI(hit.section.slug)}` : `/${encodeURI(hit.path)}`)
				});
			}
		}

		if (needle) {
			out.push({
				id: 'full-search',
				label: `Search full text for “${needle}”`,
				hint: searching ? 'searching…' : 'all pages & rows',
				icon: 'search',
				go: () => open(`/search?q=${encodeURIComponent(needle)}`)
			});
		}
		return out;
	});

	$effect(() => {
		if (sel >= rows.length) sel = Math.max(0, rows.length - 1);
	});

	function key(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			ui.switcher = null;
		} else if (e.key === 'ArrowDown') {
			e.preventDefault();
			sel = rows.length ? Math.min(sel + 1, rows.length - 1) : 0;
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			sel = Math.max(sel - 1, 0);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			rows[sel]?.go();
		}
	}

	function setPrefix(p: string) {
		q = p;
		sel = 0;
		void tick().then(() => input?.focus());
	}
</script>

{#if mode}
	<div class="overlay" role="presentation" onclick={() => (ui.switcher = null)}>
		<div class="switcher" role="dialog" aria-label="Quick switcher" tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={key}>
			<div class="sw-input">
				<Icon name={prefixMode === 'command' ? 'command' : prefixMode === 'tag' ? 'hash' : 'search'} size={18} />
				<input
					bind:this={input}
					bind:value={q}
					oninput={() => (sel = 0)}
					placeholder="Jump to page, > command, #tag, @heading…"
					aria-label="Command palette and quick switcher"
					autocapitalize="off"
					autocomplete="off"
					spellcheck="false"
					enterkeyhint="go"
				/>
				<kbd>esc</kbd>
			</div>
			<div class="sw-modes">
				<button type="button" class="sw-mode" class:active={prefixMode === 'all'} onclick={() => setPrefix('')}>All</button>
				<button type="button" class="sw-mode" class:active={prefixMode === 'command'} onclick={() => setPrefix('>')}>&gt; Commands</button>
				<button type="button" class="sw-mode" class:active={prefixMode === 'tag'} onclick={() => setPrefix('#')}># Tags</button>
				{#if currentHeadings.length}
					<button type="button" class="sw-mode" class:active={prefixMode === 'heading'} onclick={() => setPrefix('@')}>@ Headings</button>
				{/if}
			</div>
			<ul>
				{#each rows as r, i (r.id)}
					<li>
						<button type="button" class:sel={i === sel} class:text={r.id === 'full-search'} onmouseenter={() => (sel = i)} onclick={r.go}>
							<Icon name={r.icon} size={15} />
							<span class="sw-main">
								<span class="sw-label">
									{#if r.hl}
										{#each highlightSegments(r.label, r.hl) as seg}
											{#if seg.hit}<mark>{seg.text}</mark>{:else}{seg.text}{/if}
										{/each}
									{:else}
										{r.label}
									{/if}
								</span>
								{#if r.snippet}
									<span class="sw-snip">{r.snippet}</span>
								{/if}
							</span>
							{#if r.hint}<span class="sw-hint">{r.hint}</span>{/if}
							{#if i === sel}<span class="sw-enter"><Icon name="enter" size={13} /></span>{/if}
						</button>
					</li>
				{:else}
					<li class="muted pad">
						{prefixMode === 'heading' ? 'No headings on this page' : 'No matching items'}
					</li>
				{/each}
			</ul>
			<div class="sw-foot muted">
				<span><kbd>&gt;</kbd> commands</span>
				<span><kbd>#</kbd> tags</span>
				<span><kbd>@</kbd> headings</span>
				<span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
				<span><kbd>↵</kbd> open</span>
			</div>
		</div>
	</div>
{/if}

<style>
	.sw-modes { display: flex; gap: 0.3rem; padding: 0.35rem 0.75rem; border-bottom: 1px solid var(--border); background: color-mix(in srgb, var(--panel) 60%, var(--bg)); flex-wrap: wrap; }
	.sw-mode { border: 1px solid var(--border); background: var(--bg); color: var(--muted); border-radius: 999px; padding: 0.08rem 0.55rem; font: 0.72rem var(--mono); cursor: pointer; }
	.sw-mode:hover { color: var(--fg); border-color: var(--accent); }
	.sw-mode.active { background: var(--fg); color: var(--bg); border-color: var(--fg); font-weight: 700; }
	.sw-main { display: flex; flex-direction: column; min-width: 0; flex: 1; text-align: left; }
	.sw-snip { font-size: 0.76rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
