<script lang="ts">
	import { BRAND } from '#lib/brand';
	import Icon from '#lib/components/Icon.svelte';
	import { goto, replaceState } from '$app/navigation';
	import { rank, type Titled } from '#lib/fuzzy';
	import { layerInView } from '#lib/layers';
	import type { SearchResult } from '#lib/server/search';
	import { ui } from '#lib/ui.svelte';
	import { onMount } from 'svelte';

	let { data } = $props();
	// svelte-ignore state_referenced_locally -- q and sort seed from data, then sync on navigation
	let q = $state(data.q);
	// svelte-ignore state_referenced_locally
	let sort = $state<'relevance' | 'recent'>(data.sort === 'recent' ? 'recent' : 'relevance');
	// svelte-ignore state_referenced_locally
	let serverResult = $state<SearchResult | null>(data.result);

	let filterTab = $state<'all' | 'pages' | 'rows'>('all');
	let selIdx = $state(-1);
	let loading = $state(false);
	let mounted = false;

	$effect(() => {
		q = data.q;
		sort = data.sort === 'recent' ? 'recent' : 'relevance';
		serverResult = data.result;
		selIdx = -1;
	});

	let input = $state<HTMLInputElement>();
	let searches = $state<string[]>([]);
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	let activeFetch: AbortController | null = null;

	/** Filter the server's all-layer result by sidebar view + type tab; no roundtrip. */
	const result = $derived.by(() => {
		const raw = serverResult;
		if (!raw) return null;
		const layerHits = raw.results.filter((hit) => layerInView(hit.layer, ui.layerView));
		const pageHits = layerHits.filter((hit) => !hit.row);
		const rowHits = layerHits.filter((hit) => !!hit.row);
		const visibleHits = filterTab === 'pages' ? pageHits : filterTab === 'rows' ? rowHits : layerHits;
		const perPage = raw.per_page.filter((entry) => layerInView(entry.layer, ui.layerView));
		const folders = new Map<string, number>();
		const tags = new Map<string, number>();
		for (const hit of pageHits) {
			const folder = hit.path.includes('/') ? hit.path.slice(0, hit.path.indexOf('/')) : '';
			if (folder) folders.set(folder, (folders.get(folder) ?? 0) + 1);
			for (const tag of hit.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
		}
		const top = (map: Map<string, number>, limit: number) =>
			[...map.entries()]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, limit)
				.map(([name, count]) => ({ name, count }));
		return {
			...raw,
			results: visibleHits.slice(0, 60),
			pageCount: Math.max(0, perPage.length - rowHits.length),
			rowCount: rowHits.length,
			total: perPage.length,
			per_page: perPage,
			facets: { folders: top(folders, 8), tags: top(tags, 10) }
		};
	});

	const terms = $derived(result?.terms ?? []);
	const recent = $derived(data.recent.filter((entry: { layer?: string }) => layerInView(entry.layer ?? 'reading', ui.layerView)));
	const jumps = $derived(
		q.trim() ? rank(data.jumpTitles.filter((j: { layer?: string }) => layerInView(j.layer ?? 'reading', ui.layerView)), q, [], 4) : []
	);
	const tagHits = $derived.by(() => {
		const needle = q.trim().replace(/^#/, '').toLowerCase();
		if (!q.trim()) return data.tagNames.slice(0, 12);
		return data.tagNames.filter((t) => t.toLowerCase().includes(needle) && needle.length > 1).slice(0, 8);
	});

	onMount(() => {
		mounted = true;
		try {
			const raw = JSON.parse(localStorage.getItem('stichpunkt.searches') ?? '[]');
			if (Array.isArray(raw)) searches = raw.filter((s): s is string => typeof s === 'string').slice(0, 8);
		} catch {
			/* private mode: no history */
		}
		input?.focus();
		return () => {
			clearTimeout(debounceTimer);
			activeFetch?.abort();
		};
	});

	function rememberSearch(value: string) {
		const v = value.trim();
		if (!v) return;
		searches = [v, ...searches.filter((s) => s !== v)].slice(0, 8);
		try {
			localStorage.setItem('stichpunkt.searches', JSON.stringify(searches));
		} catch {
			/* private mode */
		}
	}

	function scheduleLiveSearch(nextQ: string, nextSort: 'relevance' | 'recent') {
		clearTimeout(debounceTimer);
		activeFetch?.abort();
		if (!mounted) return;
		const trimmed = nextQ.trim();
		const params = new URLSearchParams();
		if (trimmed) params.set('q', nextQ);
		if (nextSort === 'recent') params.set('sort', 'recent');
		const qs = params.toString();
		const targetUrl = qs ? `/search?${qs}` : '/search';

		if (!trimmed) {
			serverResult = null;
			loading = false;
			selIdx = -1;
			void replaceState(targetUrl, {});
			return;
		}

		debounceTimer = setTimeout(async () => {
			activeFetch = new AbortController();
			loading = true;
			try {
				const res = await fetch(
					`/_ui/search?q=${encodeURIComponent(nextQ)}&limit=200&include_working=1&sort=${nextSort}`,
					{ signal: activeFetch.signal }
				);
				if (!res.ok) return;
				serverResult = (await res.json()) as SearchResult;
				selIdx = -1;
				void replaceState(targetUrl, {});
			} catch {
				/* aborted or network error */
			} finally {
				loading = false;
			}
		}, 140);
	}

	function onSearchInput() {
		scheduleLiveSearch(q, sort);
	}

	function setSort(next: 'relevance' | 'recent') {
		sort = next;
		if (q.trim()) scheduleLiveSearch(q, next);
	}

	function esc(s: string) {
		return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	}

	/** splits text into plain/matching segments so no HTML is ever injected */
	function segments(text: string, list: string[]): { t: string; m: boolean }[] {
		const parts = list.filter((t) => t.length > 1).map(esc);
		if (!parts.length) return [{ t: text, m: false }];
		return text
			.split(new RegExp(`(${parts.join('|')})`, 'gi'))
			.filter(Boolean)
			.map((t) => ({ t, m: parts.some((x) => new RegExp(`^${x}$`, 'i').test(t)) }));
	}

	function folderOf(p: string) {
		return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
	}

	function submit() {
		rememberSearch(q);
		const params = new URLSearchParams();
		if (q) params.set('q', q);
		if (sort === 'recent') params.set('sort', 'recent');
		void goto(params.toString() ? `/search?${params.toString()}` : '/search', { reset: false });
	}

	function jumpTo(item: Titled) {
		rememberSearch(q);
		void goto(`/${encodeURI(item.path)}`);
	}

	function run(value: string) {
		q = value;
		rememberSearch(value);
		scheduleLiveSearch(value, sort);
	}

	/** refine the current query with a facet without losing the rest */
	function refine(kind: 'tag' | 'folder', value: string) {
		const token = kind === 'tag' ? `#${value}` : `in:${value}`;
		const next = q.includes(token) ? q : `${token} ${q}`.trim();
		run(next);
	}

	function insertOperator(snippet: string) {
		const next = q.trim() ? `${q.trim()} ${snippet}` : snippet;
		q = next;
		input?.focus();
		if (!snippet.endsWith(':')) scheduleLiveSearch(q, sort);
	}

	function removeToken(token: string) {
		const next = q
			.split(/\s+/)
			.filter((w) => w !== token)
			.join(' ');
		run(next);
	}

	function clear() {
		q = '';
		filterTab = 'all';
		scheduleLiveSearch('', sort);
		input?.focus();
	}

	function onSearchKeyDown(e: KeyboardEvent) {
		const list = result?.results ?? [];
		if (!list.length) return;
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			selIdx = Math.min(selIdx + 1, list.length - 1);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			selIdx = Math.max(selIdx - 1, -1);
		} else if (e.key === 'Enter' && selIdx >= 0) {
			e.preventDefault();
			const hit = list[selIdx];
			if (hit.row) void goto(hit.row.href);
			else void goto(hit.section.slug ? `/${encodeURI(hit.path)}#${encodeURI(hit.section.slug)}` : `/${encodeURI(hit.path)}`);
		}
	}
</script>

<svelte:head><title>Search · {BRAND}</title></svelte:head>

<div class="searchwrap">
	<form class="searchbar" onsubmit={(e) => (e.preventDefault(), submit())}>
		<span class="mag"><Icon name="search" size={18} /></span>
		<input
			class="searchbox"
			type="search"
			bind:this={input}
			bind:value={q}
			oninput={onSearchInput}
			onkeydown={onSearchKeyDown}
			placeholder="Search pages & rows… (#tag, -#exclude, in:folder, type:row, db:name)"
			enterkeyhint="search"
			autocapitalize="off"
			autocomplete="off"
			spellcheck="false"
			aria-label="Search all pages and database rows"
		/>
		{#if q}<button type="button" class="search-clear" aria-label="Clear search" onclick={clear}><span aria-hidden="true">×</span></button>{/if}
	</form>

	<div class="syntax-bar" aria-label="Query operators">
		<span class="syntax-label">Operators:</span>
		<button type="button" class="op-chip" onclick={() => insertOperator('#')}>#tag</button>
		<button type="button" class="op-chip" onclick={() => insertOperator('-#')}>−#exclude</button>
		<button type="button" class="op-chip" onclick={() => insertOperator('in:')}>in:folder</button>
		<button type="button" class="op-chip" onclick={() => insertOperator('-in:')}>−in:folder</button>
		<button type="button" class="op-chip" onclick={() => insertOperator('type:row')}>type:row</button>
		<button type="button" class="op-chip" onclick={() => insertOperator('db:')}>db:name</button>
	</div>

	{#if result}
		{#if result.filters.tags.length || result.filters.folders.length}
			<div class="activefilters">
				{#each result.filters.tags as t}<button type="button" class="chipchip" onclick={() => removeToken(`#${t}`)}>#{t} <span aria-hidden="true">×</span></button>{/each}
				{#each result.filters.folders as f}<button type="button" class="chipchip" onclick={() => removeToken(`in:${f}`)}>in:{f} <span aria-hidden="true">×</span></button>{/each}
			</div>
		{/if}

		{#if jumps.length}
			<div class="search-suggest">
				<span class="suggest-key">Jump to</span>
				{#each jumps as j (j.path)}
					<button type="button" class="suggest" onclick={() => jumpTo(j)} title={j.path}>{j.title}</button>
				{/each}
			</div>
		{/if}

		<div class="search-controls">
			<div class="type-tabs" role="tablist" aria-label="Result type">
				<button type="button" class="ttab" class:active={filterTab === 'all'} onclick={() => (filterTab = 'all')}>
					All <span class="n">{result.pageCount + result.rowCount}</span>
				</button>
				<button type="button" class="ttab" class:active={filterTab === 'pages'} onclick={() => (filterTab = 'pages')}>
					Pages <span class="n">{result.pageCount}</span>
				</button>
				<button type="button" class="ttab" class:active={filterTab === 'rows'} onclick={() => (filterTab = 'rows')}>
					Database rows <span class="n">{result.rowCount}</span>
				</button>
			</div>

			<div class="sort-toggle" role="group" aria-label="Sort results">
				<button type="button" class="stab" class:active={sort === 'relevance'} onclick={() => setSort('relevance')}>Relevance</button>
				<button type="button" class="stab" class:active={sort === 'recent'} onclick={() => setSort('recent')}>Most recent</button>
			</div>
		</div>

		<p class="count" aria-live="polite">
			{result.pageCount} {result.pageCount === 1 ? 'page' : 'pages'}
			{#if result.rowCount}<span class="count-note">· {result.rowCount} {result.rowCount === 1 ? 'row' : 'rows'}</span>{/if}
			{#if loading}<span class="count-note">· updating…</span>{/if}
			{#if result.mode === 'or'}<span class="count-note">· some words do not occur, showing partial matches</span>{/if}
			{#if result.mode === 'fuzzy'}<span class="count-note">· no exact match, nearest pages</span>{/if}
		</p>

		{#if result.results.length}
			{#if result.facets.folders.length > 1 || result.facets.tags.length}
				<div class="facets">
					{#if result.facets.folders.length > 1}
						<div class="facet-row">
							<span class="facet-key">Folders</span>
							{#each result.facets.folders as f}
								<button type="button" class="facet" onclick={() => refine('folder', f.name)}>{f.name}<span class="n">{f.count}</span></button>
							{/each}
						</div>
					{/if}
					{#if result.facets.tags.length}
						<div class="facet-row">
							<span class="facet-key">Tags</span>
							{#each result.facets.tags as t}
								<button type="button" class="facet" onclick={() => refine('tag', t.name)}>#{t.name}<span class="n">{t.count}</span></button>
							{/each}
						</div>
					{/if}
				</div>
			{/if}

			<ul class="hits">
				{#each result.results as r, i (r.row ? 'row:' + r.row.rowId : r.path + '#' + r.section.slug + ':' + i)}
					<li class="hit" class:selected={i === selIdx}>
						{#if r.row}
							<a class="hit-title" href={r.row.href} onclick={() => rememberSearch(q)}>
								<span class="hit-name">{r.title}</span>
								<span class="hit-folder">{r.row.collectionName}{r.row.property ? ` · ${r.row.property}` : ''}</span>
							</a>
							{#if r.snippet}
								<p class="hit-snippet">{#each segments(r.snippet, terms) as s}{#if s.m}<mark>{s.t}</mark>{:else}{s.t}{/if}{/each}</p>
							{/if}
						{:else}
							<a class="hit-title" href="/{encodeURI(r.path)}" onclick={() => rememberSearch(q)}>
								<span class="hit-name">{r.title}</span>
								{#if folderOf(r.path)}<span class="hit-folder">{folderOf(r.path)}/</span>{/if}
							</a>
							{#if r.section.heading}
								<a class="hit-section" href="/{encodeURI(r.path)}#{encodeURI(r.section.slug)}" onclick={() => rememberSearch(q)}>
									<span aria-hidden="true">↳</span> {r.section.heading}
								</a>
							{/if}
							{#if r.snippet}
								<p class="hit-snippet">{#each segments(r.snippet, terms) as s}{#if s.m}<mark>{s.t}</mark>{:else}{s.t}{/if}{/each}</p>
							{/if}
							{#if r.tags.length}
								<div class="hit-tags">{#each r.tags as t}<a class="tag" href="/tag/{encodeURI(t)}">#{t}</a>{/each}</div>
							{/if}
						{/if}
					</li>
				{/each}
			</ul>
		{:else}
			<div class="empty">
				<p>No matches for <strong>{q}</strong>{filterTab !== 'all' ? ` in ${filterTab}` : ''}.</p>
				<p class="muted">Try another tab, drop a filter, or search for a broader keyword.</p>
			</div>
		{/if}
	{:else}
		{#if searches.length}
			<section class="search-history">
				<h2>Recent searches</h2>
				<div class="chiprow">
					{#each searches as s (s)}<button type="button" class="facet" onclick={() => run(s)}>{s}</button>{/each}
				</div>
			</section>
		{/if}

		{@render tagChips('Tags')}

		<section class="recent-block">
			<h2>Recently changed</h2>
			<ul class="hits">
				{#each recent as r (r.path)}
					<li class="hit">
						<a class="hit-title" href="/{encodeURI(r.path)}"><span class="hit-name">{r.title}</span>{#if folderOf(r.path)}<span class="hit-folder">{folderOf(r.path)}/</span>{/if}</a>
					</li>
				{/each}
			</ul>
		</section>
	{/if}
</div>

{#snippet tagChips(label: string)}
	{#if tagHits.length}
		<section class="search-tags">
			<h2>{label}</h2>
			<div class="chiprow">{#each tagHits as t (t)}<button type="button" class="facet" onclick={() => run(`#${t}`)}>#{t}</button>{/each}</div>
		</section>
	{/if}
{/snippet}

<style>
	.syntax-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; margin: -0.35rem 0 0.85rem; }
	.syntax-label { font: 700 0.7rem var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
	.op-chip { border: 1px solid var(--border); background: var(--panel); color: var(--muted); border-radius: 6px; padding: 0.1rem 0.45rem; font: 0.74rem var(--mono); cursor: pointer; }
	.op-chip:hover { color: var(--accent); border-color: var(--accent); }

	.search-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.6rem; margin-bottom: 0.55rem; }
	.type-tabs { display: inline-flex; gap: 0.25rem; border: 1px solid var(--border); background: var(--panel); padding: 2px; border-radius: 8px; }
	.ttab { display: inline-flex; align-items: center; gap: 0.35rem; padding: 0.22rem 0.65rem; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font: 0.78rem var(--mono); cursor: pointer; }
	.ttab.active { background: var(--fg); color: var(--bg); font-weight: 700; }
	.ttab .n { opacity: 0.75; font-size: 0.72rem; }

	.sort-toggle { display: inline-flex; gap: 2px; border: 1px solid var(--border); background: var(--panel); padding: 2px; border-radius: 8px; }
	.stab { padding: 0.2rem 0.55rem; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font: 0.76rem var(--mono); cursor: pointer; }
	.stab.active { background: color-mix(in srgb, var(--accent) 18%, var(--bg)); color: var(--accent); font-weight: 700; }

	.hit.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
</style>
