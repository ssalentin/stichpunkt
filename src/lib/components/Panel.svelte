<script lang="ts">
	import { toast } from '#lib/ui.svelte';
	import { copyText } from '#lib/client/clipboard';
	import { chipHue } from '#lib/chip-hue';
	import LocalGraph from './LocalGraph.svelte';

	interface View {
		path: string;
		headings: { level: number; text: string; slug: string }[];
		backlinks: { path: string; title: string; count: number }[];
		outlinks?: { path: string; title: string }[];
		historyCount?: number;
		wordCount?: number;
		readingTimeMin?: number;
		tags: string[];
		frontmatter?: Record<string, unknown>;
	}
	let { view, onnavigate }: { view: View; onnavigate?: () => void } = $props();

	let activeSlug = $state('');

	const fmEntries = $derived(Object.entries(view.frontmatter ?? {}));
	const fmt = (v: unknown) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v));

	async function copyLink() {
		toast((await copyText(`[[${view.path}]]`)) ? 'Wikilink copied' : 'Copy failed: clipboard is blocked by the browser');
	}

	$effect(() => {
		const headings = view.headings;
		void view.path;
		if (typeof document === 'undefined' || !headings.length) {
			activeSlug = '';
			return;
		}
		const els = headings
			.map((h) => ({ slug: h.slug, el: document.getElementById(h.slug) }))
			.filter((x): x is { slug: string; el: HTMLElement } => !!x.el);
		if (!els.length) {
			activeSlug = '';
			return;
		}

		const updateFromScroll = () => {
			let current = els[0].slug;
			for (const item of els) {
				if (item.el.getBoundingClientRect().top <= 130) current = item.slug;
				else break;
			}
			activeSlug = current;
		};

		let observer: IntersectionObserver | null = null;
		if (typeof IntersectionObserver !== 'undefined') {
			const visible = new Set<string>();
			observer = new IntersectionObserver(
				(entries) => {
					for (const entry of entries) {
						if (entry.isIntersecting) visible.add(entry.target.id);
						else visible.delete(entry.target.id);
					}
					const firstVisible = els.find((x) => visible.has(x.slug));
					if (firstVisible) activeSlug = firstVisible.slug;
					else updateFromScroll();
				},
				{ rootMargin: '-10% 0px -75% 0px', threshold: 0 }
			);
			for (const item of els) observer.observe(item.el);
		}
		window.addEventListener('scroll', updateFromScroll, { passive: true });
		updateFromScroll();
		return () => {
			observer?.disconnect();
			window.removeEventListener('scroll', updateFromScroll);
		};
	});
</script>

<section>
	<h2>Outline</h2>
	{#if view.headings.length}
		<ul class="outline">
			{#each view.headings as h}
				<li style="padding-left: {(h.level - 1) * 0.8}rem">
					<a href="#{h.slug}" class:active={activeSlug === h.slug} onclick={() => onnavigate?.()}>{h.text}</a>
				</li>
			{/each}
		</ul>
	{:else}<p class="muted">No headings</p>{/if}
</section>

<LocalGraph path={view.path} backlinks={view.backlinks} outlinks={view.outlinks ?? []} {onnavigate} />

<section>
	<h2>Backlinks <span class="muted">{view.backlinks.length}</span></h2>
	{#if view.backlinks.length}
		<ul>
			{#each view.backlinks as b}
				<li><a href="/{encodeURI(b.path)}" title={b.path} onclick={() => onnavigate?.()}>{b.title}</a></li>
			{/each}
		</ul>
	{:else}<p class="muted">Nothing links here</p>{/if}
</section>
<section>
	<h2>Tags</h2>
	<p class="taglist">
		{#each view.tags as t}<a class="tag chip hue-{chipHue(t)}" href="/tag/{encodeURI(t)}" onclick={() => onnavigate?.()}>#{t}</a>{:else}<span class="muted">No tags</span>{/each}
	</p>
</section>
{#if fmEntries.length}
	<section class="props-panel">
		<h2>Properties</h2>
		<dl>
			{#each fmEntries as [k, v]}
				<dt>{k}</dt>
				<dd>{fmt(v)}</dd>
			{/each}
		</dl>
	</section>
{/if}
<section class="actions">
	<h2>Page</h2>
	<button class="btn" onclick={copyLink}>Copy [[link]]</button>
	<a class="btn" href="/history/{encodeURI(view.path)}" onclick={() => onnavigate?.()}>History ({view.historyCount ?? 0})</a>
</section>
