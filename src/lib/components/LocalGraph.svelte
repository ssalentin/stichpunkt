<script lang="ts">
	interface Neighbor {
		path: string;
		title: string;
		kind: 'in' | 'out' | 'both';
	}

	let {
		path,
		backlinks,
		outlinks,
		onnavigate
	}: {
		path: string;
		backlinks: { path: string; title: string; count: number }[];
		outlinks: { path: string; title: string }[];
		onnavigate?: () => void;
	} = $props();

	let hovered = $state<string | null>(null);

	const neighbors = $derived.by((): Neighbor[] => {
		const map = new Map<string, Neighbor>();
		for (const b of backlinks) {
			map.set(b.path, { path: b.path, title: b.title, kind: 'in' });
		}
		for (const o of outlinks) {
			const existing = map.get(o.path);
			if (existing) existing.kind = 'both';
			else map.set(o.path, { path: o.path, title: o.title, kind: 'out' });
		}
		return [...map.values()];
	});

	const displayed = $derived(neighbors.slice(0, 12));

	const positioned = $derived.by(() => {
		const cx = 130;
		const cy = 94;
		const n = displayed.length;
		return displayed.map((item, i) => {
			const angle = (i / Math.max(n, 1)) * Math.PI * 2 - Math.PI / 2;
			const rx = 90;
			const ry = 66;
			const x = cx + Math.cos(angle) * rx;
			const y = cy + Math.sin(angle) * ry;
			const anchor: 'start' | 'end' | 'middle' = Math.cos(angle) > 0.28 ? 'start' : Math.cos(angle) < -0.28 ? 'end' : 'middle';
			const dy = Math.sin(angle) > 0.55 ? 15 : Math.sin(angle) < -0.55 ? -9 : 4;
			const short = item.title.length > 13 ? item.title.slice(0, 12) + '…' : item.title;
			return { ...item, x, y, anchor, dy, short };
		});
	});
</script>

{#if neighbors.length}
	<section class="local-graph-sec">
		<div class="lg-head">
			<h2>Local graph <span class="muted">{neighbors.length}</span></h2>
			<a class="lg-full" href="/graph?focus={encodeURIComponent(path)}" onclick={() => onnavigate?.()}>Full graph →</a>
		</div>
		<svg class="lg-svg" viewBox="0 0 260 188" role="img" aria-label="Local link graph for {path}">
			{#each positioned as node (node.path)}
				<line
					x1="130"
					y1="94"
					x2={node.x}
					y2={node.y}
					class="lg-edge {node.kind}"
					class:active={hovered === node.path}
				/>
			{/each}

			<circle cx="130" cy="94" r="7" class="lg-center">
				<title>{path}</title>
			</circle>

			{#each positioned as node (node.path)}
				<a
					href="/{encodeURI(node.path)}"
					onclick={() => onnavigate?.()}
					onmouseenter={() => (hovered = node.path)}
					onmouseleave={() => (hovered = null)}
					aria-label="{node.title} ({node.kind})"
				>
					<title>{node.title} — {node.path} ({node.kind === 'in' ? 'backlink' : node.kind === 'out' ? 'outgoing' : 'bidirectional'})</title>
					<circle cx={node.x} cy={node.y} r={hovered === node.path ? 5.5 : 4.2} class="lg-node {node.kind}" />
					<text x={node.x + (node.anchor === 'start' ? 7 : node.anchor === 'end' ? -7 : 0)} y={node.y + node.dy} text-anchor={node.anchor} class="lg-lbl" class:active={hovered === node.path}>
						{node.short}
					</text>
				</a>
			{/each}
		</svg>
		{#if neighbors.length > displayed.length}
			<p class="muted lg-more">+{neighbors.length - displayed.length} more in <a href="/graph?focus={encodeURIComponent(path)}">full graph</a></p>
		{/if}
	</section>
{/if}

<style>
	.lg-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.4rem; }
	.lg-full { font: 0.72rem var(--mono); color: var(--link); }
	.lg-svg { width: 100%; height: auto; display: block; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); }
	.lg-edge { stroke: var(--border); stroke-width: 1.2; transition: stroke 120ms ease-out; }
	.lg-edge.out { stroke: color-mix(in srgb, var(--link) 45%, var(--border)); }
	.lg-edge.in { stroke: color-mix(in srgb, var(--accent) 45%, var(--border)); }
	.lg-edge.active { stroke: var(--accent); stroke-width: 2; }
	.lg-center { fill: var(--accent); stroke: var(--bg); stroke-width: 2; }
	.lg-node { fill: var(--link); stroke: var(--bg); stroke-width: 1.5; transition: r 120ms ease-out; }
	.lg-node.in { fill: var(--accent); }
	.lg-node.both { fill: var(--hl-string); }
	.lg-lbl { font: 8.5px var(--mono); fill: var(--muted); }
	.lg-lbl.active, a:hover .lg-lbl { fill: var(--fg); font-weight: 700; }
	.lg-more { margin: 0.3rem 0 0; font-size: 0.72rem; }
</style>
