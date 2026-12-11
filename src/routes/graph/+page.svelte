<script lang="ts">
	import { BRAND } from '#lib/brand';
	import { goto } from '$app/navigation';
	import { chipHue } from '#lib/chip-hue';
	import type { GraphData } from '#lib/server/service';
	import { onMount, untrack } from 'svelte';

	let { data } = $props();

	// svelte-ignore state_referenced_locally -- synced in $effect below
	let graph = $state<GraphData>(data.graph);
	// svelte-ignore state_referenced_locally
	let includeWorking = $state(data.includeWorking);
	// svelte-ignore state_referenced_locally
	let selectedId = $state<string>(data.focus || '');

	let folderFilter = $state('');
	let searchQuery = $state('');
	let showOrphans = $state(true);
	let showLabels = $state(true);
	let hoveredId = $state<string | null>(null);

	let canvas = $state<HTMLCanvasElement>();
	let stage = $state<HTMLDivElement>();

	// Camera state
	let camX = 0;
	let camY = 0;
	let zoom = 1;

	interface SimNode {
		id: string;
		title: string;
		folder: string;
		layer: string;
		tags: string[];
		degree: number;
		backlinks: number;
		words: number;
		x: number;
		y: number;
		vx: number;
		vy: number;
	}

	let simNodes: SimNode[] = [];
	let simById = new Map<string, SimNode>();
	let simEdges: { a: SimNode; b: SimNode }[] = [];
	let simNeighbors = new Map<string, Set<string>>();
	let energy = 1;
	let dragNode: SimNode | null = null;
	let panStart: { x: number; y: number; camX: number; camY: number } | null = null;
	let pointerMoved = false;

	$effect(() => {
		const g = data.graph;
		const inc = data.includeWorking;
		const foc = data.focus;
		graph = g;
		includeWorking = inc;
		if (foc) selectedId = foc;
		untrack(() => initSim(g, foc));
	});

	const paletteHex = ['--h0', '--h1', '--h2', '--h3', '--h4', '--h5', '--h6', '--h7'];

	function readPalette(): { bg: string; fg: string; muted: string; border: string; accent: string; hues: string[] } {
		const cs = getComputedStyle(document.documentElement);
		const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
		return {
			bg: v('--bg', '#0e1116'),
			fg: v('--fg', '#e6edf3'),
			muted: v('--muted', '#8b96a3'),
			border: v('--border', '#263041'),
			accent: v('--accent', '#f5b544'),
			hues: paletteHex.map((h) => v(h, '#7cc2ff'))
		};
	}

	function initSim(g: GraphData, focusId = '') {
		const prev = new Map(simNodes.map((n) => [n.id, n]));
		simNodes = g.nodes.map((n, i) => {
			const old = prev.get(n.id);
			if (old) return { ...n, x: old.x, y: old.y, vx: 0, vy: 0 };
			const angle = i * 2.3999632;
			const r = 34 * Math.sqrt(i + 1);
			return { ...n, x: Math.cos(angle) * r, y: Math.sin(angle) * r, vx: 0, vy: 0 };
		});
		simById = new Map(simNodes.map((n) => [n.id, n]));
		simEdges = [];
		simNeighbors = new Map();
		for (const n of simNodes) simNeighbors.set(n.id, new Set());
		for (const e of g.edges) {
			const a = simById.get(e.source);
			const b = simById.get(e.target);
			if (!a || !b) continue;
			simEdges.push({ a, b });
			simNeighbors.get(a.id)?.add(b.id);
			simNeighbors.get(b.id)?.add(a.id);
		}
		energy = 1;
		if (focusId) {
			const target = simById.get(focusId);
			if (target) {
				camX = -target.x * zoom;
				camY = -target.y * zoom;
			}
		}
	}

	function visibleSet(): { nodes: Set<string>; matches: Set<string> | null } {
		const nodes = new Set<string>();
		const q = searchQuery.trim().toLowerCase();
		const matches = q ? new Set<string>() : null;
		for (const n of simNodes) {
			if (!showOrphans && n.degree === 0) continue;
			if (folderFilter && n.folder !== folderFilter) continue;
			nodes.add(n.id);
			if (matches && (n.title.toLowerCase().includes(q) || n.id.toLowerCase().includes(q))) {
				matches.add(n.id);
			}
		}
		return { nodes, matches };
	}

	function stepSim(iterations = 1) {
		const nCount = simNodes.length;
		if (nCount === 0) return;
		const repulse = Math.min(3400, 1400 + nCount * 16);
		for (let iter = 0; iter < iterations; iter++) {
			for (let i = 0; i < nCount; i++) {
				const a = simNodes[i];
				if (dragNode === a) continue;
				// center gravity
				a.vx += -a.x * 0.012;
				a.vy += -a.y * 0.012;
				for (let j = i + 1; j < nCount; j++) {
					const b = simNodes[j];
					const dx = b.x - a.x;
					const dy = b.y - a.y;
					const d2 = Math.max(64, dx * dx + dy * dy);
					if (d2 > 140_000) continue;
					const dist = Math.sqrt(d2);
					const f = (repulse / d2) * Math.min(1, energy + 0.15);
					const fx = (dx / dist) * f;
					const fy = (dy / dist) * f;
					a.vx -= fx;
					a.vy -= fy;
					if (dragNode !== b) {
						b.vx += fx;
						b.vy += fy;
					}
				}
			}
			for (const e of simEdges) {
				const dx = e.b.x - e.a.x;
				const dy = e.b.y - e.a.y;
				const dist = Math.sqrt(dx * dx + dy * dy) || 1;
				const f = (dist - 105) * 0.032;
				const fx = (dx / dist) * f;
				const fy = (dy / dist) * f;
				if (dragNode !== e.a) {
					e.a.vx += fx;
					e.a.vy += fy;
				}
				if (dragNode !== e.b) {
					e.b.vx -= fx;
					e.b.vy -= fy;
				}
			}
			let totalMove = 0;
			for (const n of simNodes) {
				if (dragNode === n) {
					n.vx = 0;
					n.vy = 0;
					continue;
				}
				n.vx *= 0.82;
				n.vy *= 0.82;
				const speed = Math.hypot(n.vx, n.vy);
				if (speed > 24) {
					n.vx = (n.vx / speed) * 24;
					n.vy = (n.vy / speed) * 24;
				}
				n.x += n.vx;
				n.y += n.vy;
				totalMove += Math.abs(n.vx) + Math.abs(n.vy);
			}
			energy = Math.max(0.02, Math.min(1, totalMove / Math.max(1, nCount * 3)));
		}
	}

	function draw() {
		if (!canvas || !stage) return;
		const rect = stage.getBoundingClientRect();
		const width = Math.max(300, Math.floor(rect.width));
		const height = Math.max(320, Math.floor(rect.height));
		const dpr = Math.min(2, window.devicePixelRatio || 1);
		if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
			canvas.width = Math.floor(width * dpr);
			canvas.height = Math.floor(height * dpr);
		}
		const ctx = canvas.getContext('2d');
		if (!ctx) return;

		const pal = readPalette();
		const { nodes: vis, matches } = visibleSet();
		const activeId = hoveredId || selectedId || '';
		const activeNeighbors = activeId ? simNeighbors.get(activeId) : null;

		ctx.save();
		ctx.scale(dpr, dpr);
		ctx.clearRect(0, 0, width, height);
		ctx.translate(width / 2 + camX, height / 2 + camY);
		ctx.scale(zoom, zoom);

		// Edges
		for (const e of simEdges) {
			if (!vis.has(e.a.id) || !vis.has(e.b.id)) continue;
			const lit = activeId && (e.a.id === activeId || e.b.id === activeId);
			ctx.beginPath();
			ctx.moveTo(e.a.x, e.a.y);
			ctx.lineTo(e.b.x, e.b.y);
			if (activeId) {
				ctx.strokeStyle = lit ? pal.accent : pal.border;
				ctx.globalAlpha = lit ? 0.9 : 0.14;
				ctx.lineWidth = lit ? 1.8 / zoom : 0.8 / zoom;
			} else {
				ctx.strokeStyle = pal.border;
				ctx.globalAlpha = 0.65;
				ctx.lineWidth = 1 / zoom;
			}
			ctx.stroke();
		}

		// Nodes
		for (const n of simNodes) {
			if (!vis.has(n.id)) continue;
			const r = 4.2 + Math.min(7, Math.sqrt(n.degree) * 1.9);
			const isSelected = n.id === selectedId || n.id === hoveredId;
			const inSpotlight = !activeId || isSelected || !!activeNeighbors?.has(n.id);
			const searchDim = matches !== null && !matches.has(n.id);
			const alpha = searchDim ? 0.16 : inSpotlight ? 1 : 0.22;

			const color = n.folder ? pal.hues[chipHue(n.folder)] : pal.accent;
			ctx.globalAlpha = alpha;
			ctx.beginPath();
			ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
			ctx.fillStyle = color;
			ctx.fill();
			ctx.lineWidth = isSelected ? 2.4 / zoom : 1.2 / zoom;
			ctx.strokeStyle = isSelected ? pal.accent : pal.bg;
			ctx.stroke();

			const shouldLabel = showLabels && (zoom >= 0.72 || isSelected || n.degree >= 3 || !!matches?.has(n.id));
			if (shouldLabel && alpha > 0.2) {
				ctx.font = `${isSelected ? '700 ' : ''}${Math.max(9.5, 11 / Math.sqrt(zoom))}px ui-monospace, monospace`;
				ctx.textAlign = 'center';
				ctx.textBaseline = 'top';
				ctx.fillStyle = isSelected ? pal.fg : pal.muted;
				const lbl = n.title.length > 22 ? `${n.title.slice(0, 21)}…` : n.title;
				ctx.fillText(lbl, n.x, n.y + r + 3);
			}
		}
		ctx.restore();
	}

	function screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
		if (!canvas) return { x: 0, y: 0 };
		const rect = canvas.getBoundingClientRect();
		const sx = clientX - rect.left - rect.width / 2 - camX;
		const sy = clientY - rect.top - rect.height / 2 - camY;
		return { x: sx / zoom, y: sy / zoom };
	}

	function nodeAt(clientX: number, clientY: number): SimNode | null {
		const pt = screenToWorld(clientX, clientY);
		const { nodes: vis } = visibleSet();
		for (let i = simNodes.length - 1; i >= 0; i--) {
			const n = simNodes[i];
			if (!vis.has(n.id)) continue;
			const r = 6 + Math.min(8, Math.sqrt(n.degree) * 2) + 4 / zoom;
			if ((n.x - pt.x) ** 2 + (n.y - pt.y) ** 2 <= r * r) return n;
		}
		return null;
	}

	async function toggleDrafts(on: boolean) {
		includeWorking = on;
		try {
			const res = await fetch(`/_ui/graph?include_working=${on ? '1' : '0'}`);
			if (res.ok) {
				graph = (await res.json()) as GraphData;
				initSim(graph, untrack(() => selectedId));
			}
		} catch {
			/* fallback to current graph */
		}
	}

	function resetView() {
		camX = 0;
		camY = 0;
		zoom = 1;
	}

	function zoomBy(factor: number) {
		zoom = Math.min(3.5, Math.max(0.28, Number((zoom * factor).toFixed(2))));
	}

	onMount(() => {
		initSim(graph, untrack(() => selectedId));
		const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
		if (reduced) {
			stepSim(140);
		}
		let raf = 0;
		const loop = () => {
			if (!reduced && (energy > 0.04 || dragNode)) {
				stepSim(1);
			}
			draw();
			raf = requestAnimationFrame(loop);
		};
		raf = requestAnimationFrame(loop);

		const ro = typeof ResizeObserver === 'undefined' || !stage ? null : new ResizeObserver(() => draw());
		if (stage) ro?.observe(stage);

		return () => {
			cancelAnimationFrame(raf);
			ro?.disconnect();
		};
	});

	const selectedNode = $derived(graph.nodes.find((n) => n.id === selectedId) ?? null);
	const outgoingList = $derived.by(() => {
		if (!selectedNode) return [];
		const byId = new Map(graph.nodes.map((n) => [n.id, n]));
		return graph.edges
			.filter((e) => e.source === selectedNode.id)
			.map((e) => byId.get(e.target))
			.filter((n): n is NonNullable<typeof n> => !!n);
	});
	const incomingList = $derived.by(() => {
		if (!selectedNode) return [];
		const byId = new Map(graph.nodes.map((n) => [n.id, n]));
		return graph.edges
			.filter((e) => e.target === selectedNode.id)
			.map((e) => byId.get(e.source))
			.filter((n): n is NonNullable<typeof n> => !!n);
	});
</script>

<svelte:head><title>Graph · {BRAND}</title></svelte:head>

<article class="graph-page">
	<header class="graph-head">
		<div>
			<p class="eyebrow">System · {graph.nodes.length} nodes · {graph.edges.length} links</p>
			<h1>Knowledge Graph</h1>
		</div>
		<div class="graph-controls">
			<input type="search" bind:value={searchQuery} placeholder="Find node…" aria-label="Filter graph nodes" />
			<select bind:value={folderFilter} aria-label="Filter by folder">
				<option value="">All folders</option>
				{#each graph.folders as f (f)}
					<option value={f}>{f}/</option>
				{/each}
			</select>
			<label class="gchk"><input type="checkbox" bind:checked={showOrphans} /><span>Orphans</span></label>
			<label class="gchk"><input type="checkbox" bind:checked={showLabels} /><span>Labels</span></label>
			<label class="gchk"><input type="checkbox" checked={includeWorking} onchange={(e) => void toggleDrafts((e.currentTarget as HTMLInputElement).checked)} /><span>Drafts</span></label>
			<div class="gzoom">
				<button type="button" class="btn small" onclick={() => zoomBy(0.8)} aria-label="Zoom out">−</button>
				<button type="button" class="btn small" onclick={resetView}>Reset</button>
				<button type="button" class="btn small" onclick={() => zoomBy(1.25)} aria-label="Zoom in">+</button>
			</div>
		</div>
	</header>

	<div class="graph-workspace">
		<div class="graph-stage" bind:this={stage}>
			<canvas
				bind:this={canvas}
				class="graph-canvas"
				onpointerdown={(e) => {
					pointerMoved = false;
					const hit = nodeAt(e.clientX, e.clientY);
					if (hit) {
						dragNode = hit;
						selectedId = hit.id;
					} else {
						panStart = { x: e.clientX, y: e.clientY, camX, camY };
					}
					(e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
				}}
				onpointermove={(e) => {
					if (dragNode) {
						pointerMoved = true;
						const pt = screenToWorld(e.clientX, e.clientY);
						dragNode.x = pt.x;
						dragNode.y = pt.y;
						energy = 0.6;
					} else if (panStart) {
						const dx = e.clientX - panStart.x;
						const dy = e.clientY - panStart.y;
						if (Math.hypot(dx, dy) > 3) pointerMoved = true;
						camX = panStart.camX + dx;
						camY = panStart.camY + dy;
					} else {
						hoveredId = nodeAt(e.clientX, e.clientY)?.id ?? null;
					}
				}}
				onpointerup={(e) => {
					if (!pointerMoved && !dragNode && panStart) {
						const hit = nodeAt(e.clientX, e.clientY);
						if (!hit) selectedId = '';
					}
					dragNode = null;
					panStart = null;
					if ((e.currentTarget as HTMLCanvasElement).hasPointerCapture(e.pointerId)) {
						(e.currentTarget as HTMLCanvasElement).releasePointerCapture(e.pointerId);
					}
				}}
				ondblclick={(e) => {
					const hit = nodeAt(e.clientX, e.clientY);
					if (hit) void goto(`/${encodeURI(hit.id)}`);
				}}
				onwheel={(e) => {
					e.preventDefault();
					zoomBy(e.deltaY < 0 ? 1.12 : 0.89);
				}}
			></canvas>
		</div>

		{#if selectedNode}
			<aside class="graph-inspector" aria-label="Selected node details">
				<div class="gi-head">
					<h2>{selectedNode.title}</h2>
					<button type="button" class="btn small" onclick={() => (selectedId = '')}>×</button>
				</div>
				<p class="muted gi-path"><code>{selectedNode.id}</code></p>
				<p class="gi-stats">{selectedNode.words} words · {incomingList.length} incoming · {outgoingList.length} outgoing</p>
				{#if selectedNode.tags.length}
					<div class="gi-tags">
						{#each selectedNode.tags as t}<a class="chip hue-{chipHue(t)}" href="/tag/{encodeURI(t)}">#{t}</a>{/each}
					</div>
				{/if}
				<div class="gi-actions">
					<a class="btn small primary" href="/{encodeURI(selectedNode.id)}">Open page →</a>
					<a class="btn small" href="/history/{encodeURI(selectedNode.id)}">History</a>
				</div>
				{#if incomingList.length}
					<h3>Backlinks ({incomingList.length})</h3>
					<ul class="gi-links">
						{#each incomingList as inc (inc.id)}
							<li><a href="/{encodeURI(inc.id)}">{inc.title}</a></li>
						{/each}
					</ul>
				{/if}
				{#if outgoingList.length}
					<h3>Outgoing ({outgoingList.length})</h3>
					<ul class="gi-links">
						{#each outgoingList as out (out.id)}
							<li><a href="/{encodeURI(out.id)}">{out.title}</a></li>
						{/each}
					</ul>
				{/if}
			</aside>
		{/if}
	</div>

	<details class="graph-index">
		<summary>Accessible page index ({graph.nodes.length} nodes)</summary>
		<ul>
			{#each graph.nodes as n (n.id)}
				<li>
					<a href="/{encodeURI(n.id)}">{n.title}</a>
					<span class="muted">({n.degree} links)</span>
				</li>
			{/each}
		</ul>
	</details>
</article>

<style>
	.graph-page { max-width: 100%; display: flex; flex-direction: column; gap: 0.75rem; }
	.graph-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 0.8rem; }
	.eyebrow { margin: 0; font: 700 0.72rem var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
	.graph-head h1 { margin: 0.15rem 0 0; }
	.graph-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; }
	.graph-controls input[type='search'], .graph-controls select { min-height: 32px; padding: 0.2rem 0.55rem; border: 1px solid var(--border); border-radius: 7px; background: var(--panel); color: var(--fg); font: 0.82rem var(--sans); }
	.gchk { display: inline-flex; align-items: center; gap: 0.3rem; font: 0.78rem var(--mono); color: var(--muted); cursor: pointer; }
	.gzoom { display: inline-flex; gap: 0.25rem; }

	.graph-workspace { display: flex; gap: 0.85rem; align-items: stretch; min-height: 62vh; }
	.graph-stage { flex: 1; min-width: 0; min-height: 460px; height: 64vh; border: 1px solid var(--border); border-radius: 12px; background: var(--panel); overflow: hidden; position: relative; }
	.graph-canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }
	.graph-canvas:active { cursor: grabbing; }

	.graph-inspector { flex: 0 0 18.5rem; border: 1px solid var(--border); border-radius: 12px; background: var(--panel); padding: 0.85rem 1rem; overflow-y: auto; max-height: 64vh; display: flex; flex-direction: column; gap: 0.5rem; }
	.gi-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.5rem; }
	.gi-head h2 { margin: 0; font-size: 1.05rem; }
	.gi-path { margin: 0; font-size: 0.76rem; }
	.gi-stats { margin: 0; font: 0.76rem var(--mono); color: var(--muted); }
	.gi-tags { display: flex; flex-wrap: wrap; gap: 0.3rem; }
	.gi-actions { display: flex; gap: 0.4rem; margin: 0.2rem 0; }
	.graph-inspector h3 { margin: 0.45rem 0 0.2rem; font: 700 0.72rem var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
	.gi-links { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.25rem; font-size: 0.85rem; }

	.graph-index { border: 1px solid var(--border); border-radius: 8px; background: var(--panel); padding: 0.5rem 0.8rem; font-size: 0.84rem; }
	.graph-index summary { font: 700 0.76rem var(--mono); color: var(--muted); cursor: pointer; }
	.graph-index ul { margin: 0.5rem 0 0; columns: 2 14rem; list-style: none; padding: 0; }
	.graph-index li { margin-bottom: 0.25rem; }

	@media (max-width: 899px) {
		.graph-workspace { flex-direction: column; }
		.graph-stage { height: 52vh; min-height: 340px; }
		.graph-inspector { flex: none; max-height: none; }
	}
</style>
