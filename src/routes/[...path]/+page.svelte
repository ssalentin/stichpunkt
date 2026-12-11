<script lang="ts">
	import { BRAND, BRAND_TAGLINE } from '#lib/brand';
	import Logo from '#lib/components/Logo.svelte';
	import { afterNavigate } from '$app/navigation';
	import { copyText } from '#lib/client/clipboard';
	import { enhance, preload } from '#lib/client/diagrams';
	import { markChanges } from '#lib/client/live';
	import { enhanceArticle } from '#lib/client/reader';
	import { toggleFocusMode, toast, ui } from '#lib/ui.svelte';
	import { tick } from 'svelte';

	let { data } = $props();
	let article: HTMLElement | undefined = $state();
	let progress = $state(0);

	// the knowledge base's start page wears the brand mark, like the landing page
	const isHome = $derived(data.kind === 'page' && data.name === 'index');

	// what this component showed last, to flash what a live reload changed (never reactive)
	let shown: { name: string; html: string | null } | null = null;
	let clearTimer: ReturnType<typeof setTimeout>;

	const dateFmt = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
	function formatUpdated(ms: number): string {
		if (!ms) return '';
		return dateFmt.format(new Date(ms));
	}

	async function copyPageLink() {
		if (data.kind !== 'page' || !data.view) return;
		toast((await copyText(`[[${data.view.path}]]`)) ? 'Wikilink copied' : 'Copy failed: clipboard is blocked');
	}

	$effect(() => {
		const name = data.name;
		const html = data.view?.html ?? null;
		let stopReader: (() => void) | undefined;
		if (article) {
			enhance(article);
			stopReader = enhanceArticle(article, (item) => (ui.lightbox = item));
		}
		const prev = shown;
		shown = { name, html };
		// only a reload of the page that is already open counts as a live change, not a navigation
		if (prev && prev.name === name && prev.html !== html) {
			void tick().then(() => announce(prev.html, html));
		}
		return () => {
			stopReader?.();
		};
	});

	$effect(() => {
		if (typeof window === 'undefined' || data.kind !== 'page') {
			progress = 0;
			return;
		}
		const update = () => {
			const el = document.documentElement;
			const max = el.scrollHeight - window.innerHeight;
			progress = max > 40 ? Math.min(100, Math.max(0, Math.round((window.scrollY / max) * 100))) : 0;
		};
		window.addEventListener('scroll', update, { passive: true });
		window.addEventListener('resize', update, { passive: true });
		update();
		return () => {
			window.removeEventListener('scroll', update);
			window.removeEventListener('resize', update);
		};
	});

	function announce(oldHtml: string | null, newHtml: string | null) {
		if (oldHtml === null) return toast('This page was just created');
		if (newHtml === null) return toast('This page was deleted');
		const root = article?.querySelector<HTMLElement>('.md');
		const first = root ? markChanges(root, oldHtml, newHtml, 'live-changed') : null;
		clearTimeout(clearTimer);
		clearTimer = setTimeout(() => root?.querySelectorAll('.live-changed').forEach((el) => el.classList.remove('live-changed')), 3500);
		const offscreen = first && (first.getBoundingClientRect().bottom < 0 || first.getBoundingClientRect().top > innerHeight);
		toast('Page updated', offscreen ? { label: 'Show change', run: () => first.scrollIntoView({ block: 'center', behavior: 'smooth' }) } : null);
	}
	afterNavigate(({ to }) => {
		const hash = to?.url.hash;
		if (hash) document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView();
	});

	// start fetching the diagram libraries as soon as the page data is known, so the
	// rendered figure replaces the placeholder without ever showing the source first
	$effect.pre(() => preload(data.view?.usedClient ?? []));
</script>

<svelte:head><title>{data.name} · {BRAND}</title></svelte:head>

{#if data.kind === 'page' && data.view}
	{#if progress > 0}
		<div class="read-progress" style="width: {progress}%" aria-hidden="true"></div>
	{/if}
	<article class="page" bind:this={article}>
		{#if isHome}
			<div class="page-brand">
				<Logo size={40} />
				<span class="page-brand-name">{BRAND}<span class="dot">.</span></span>
				<span class="page-brand-tag">{BRAND_TAGLINE}</span>
			</div>
		{/if}
		{#if data.view.layer === 'working'}
			<p class="layer-badge" role="note" aria-label="{data.layers.working} draft, not curated">{data.layers.working} draft, not curated</p>
		{/if}
		<div class="page-meta" aria-label="Page metadata">
			<span class="meta-stat">{data.view.readingTimeMin} min read</span>
			<span class="meta-sep" aria-hidden="true">·</span>
			<span class="meta-stat">{data.view.wordCount} {data.view.wordCount === 1 ? 'word' : 'words'}</span>
			{#if data.view.mtimeMs}
				<span class="meta-sep" aria-hidden="true">·</span>
				<span class="meta-stat">Updated {formatUpdated(data.view.mtimeMs)}</span>
			{/if}
			<span class="meta-spacer"></span>
			<a class="meta-link" href="/history/{encodeURI(data.view.path)}">History ({data.view.historyCount})</a>
			<button class="meta-btn" type="button" aria-pressed={ui.focusMode} onclick={() => toggleFocusMode()} title="Toggle Focus mode (f)">
				{ui.focusMode ? 'Exit focus' : 'Focus'}
			</button>
			<button class="meta-btn" type="button" onclick={copyPageLink} title="Copy [[wikilink]]">Copy [[link]]</button>
		</div>
		<div class="md">{@html data.view.html}</div>
		{#each data.view.tagLists as list (list.tag)}
			<section class="tagged">
				<h2>Pages tagged <a class="tag" href="/tag/{encodeURI(list.tag)}">#{list.tag}</a></h2>
				{#if list.pages.length}
					<ul>{#each list.pages as p}<li><a href="/{encodeURI(p.path)}" title={p.path}>{p.title ?? p.path}</a></li>{/each}</ul>
				{:else}<p class="muted">No other pages.</p>{/if}
			</section>
		{/each}
	</article>
{:else}
	<article class="page">
		<h1>{data.name}</h1>
		<p class="muted">This page does not exist. Pages are written by agents through the MCP server.</p>
		{#if data.namespace.length}
			<h2>In {data.name}/</h2>
			<ul>{#each data.namespace as p}<li><a href="/{encodeURI(p.path)}" title={p.path}>{p.title ?? p.path}</a></li>{/each}</ul>
		{/if}
	</article>
{/if}
