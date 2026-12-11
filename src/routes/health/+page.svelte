<script lang="ts">
	import { BRAND } from '#lib/brand';

	let { data } = $props();
	type Tab = 'dead' | 'anchors' | 'ambiguous' | 'orphans' | 'manifest';
	let tab = $state<Tab>('dead');

	const counts = $derived(data.links.counts);
	const totalIssues = $derived(counts.dead + counts.anchors + data.manifest.issues.length);

	$effect(() => {
		if (counts.dead > 0) tab = 'dead';
		else if (counts.anchors > 0) tab = 'anchors';
		else if (counts.ambiguous > 0) tab = 'ambiguous';
		else if (counts.orphans > 0) tab = 'orphans';
		else if (data.manifest.issues.length > 0) tab = 'manifest';
	});
</script>

<svelte:head><title>Link Health · {BRAND}</title></svelte:head>

<article class="page health">
	<header class="health-head">
		<div>
			<p class="eyebrow">System · {counts.pages} pages · {counts.links} links · {data.collectionsCount} databases</p>
			<h1>Link Health &amp; Audit</h1>
		</div>
		<span class="status-pill" class:clean={totalIssues === 0}>
			{totalIssues === 0 ? 'All links valid' : `${totalIssues} ${totalIssues === 1 ? 'issue' : 'issues'}`}
		</span>
	</header>

	<div class="kpi-grid">
		<button type="button" class="kpi" class:active={tab === 'dead'} onclick={() => (tab = 'dead')}>
			<span class="kpi-val" class:bad={counts.dead > 0}>{counts.dead}</span>
			<span class="kpi-lbl">Dead links</span>
		</button>
		<button type="button" class="kpi" class:active={tab === 'anchors'} onclick={() => (tab = 'anchors')}>
			<span class="kpi-val" class:warn={counts.anchors > 0}>{counts.anchors}</span>
			<span class="kpi-lbl">Broken anchors</span>
		</button>
		<button type="button" class="kpi" class:active={tab === 'orphans'} onclick={() => (tab = 'orphans')}>
			<span class="kpi-val">{counts.orphans}</span>
			<span class="kpi-lbl">Orphan pages</span>
		</button>
		<button type="button" class="kpi" class:active={tab === 'manifest'} onclick={() => (tab = 'manifest')}>
			<span class="kpi-val" class:bad={data.manifest.issues.length > 0}>{data.manifest.issues.length}</span>
			<span class="kpi-lbl">Manifest issues</span>
		</button>
	</div>

	<div class="htabs" role="tablist" aria-label="Audit categories">
		<button type="button" class="htab" class:active={tab === 'dead'} onclick={() => (tab = 'dead')}>Dead links ({counts.dead})</button>
		<button type="button" class="htab" class:active={tab === 'anchors'} onclick={() => (tab = 'anchors')}>Broken anchors ({counts.anchors})</button>
		<button type="button" class="htab" class:active={tab === 'ambiguous'} onclick={() => (tab = 'ambiguous')}>Ambiguous ({counts.ambiguous})</button>
		<button type="button" class="htab" class:active={tab === 'orphans'} onclick={() => (tab = 'orphans')}>Orphans ({counts.orphans})</button>
		<button type="button" class="htab" class:active={tab === 'manifest'} onclick={() => (tab = 'manifest')}>Manifest ({data.manifest.issues.length})</button>
	</div>

	<div class="hpanel">
		{#if tab === 'dead'}
			{#if data.links.dead.length}
				<table>
					<thead><tr><th>Source page</th><th>Line</th><th>Missing target</th></tr></thead>
					<tbody>
						{#each data.links.dead as d (`${d.path}:${d.line}:${d.target}`)}
							<tr>
								<td><a href="/{encodeURI(d.path)}">{d.path}</a></td>
								<td class="num">{d.line}</td>
								<td><code>{d.target}</code></td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<p class="empty-ok">No dead wikilinks found.</p>
			{/if}
		{:else if tab === 'anchors'}
			{#if data.links.anchors.length}
				<table>
					<thead><tr><th>Source page</th><th>Target page</th><th>Missing heading</th></tr></thead>
					<tbody>
						{#each data.links.anchors as a (`${a.path}:${a.target}:${a.heading}`)}
							<tr>
								<td><a href="/{encodeURI(a.path)}">{a.path}</a></td>
								<td><code>{a.target}</code></td>
								<td><code>#{a.heading}</code></td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<p class="empty-ok">No broken section anchors found.</p>
			{/if}
		{:else if tab === 'ambiguous'}
			{#if data.links.ambiguous.length}
				<table>
					<thead><tr><th>Source page</th><th>Target</th><th>Candidates</th></tr></thead>
					<tbody>
						{#each data.links.ambiguous as a (`${a.path}:${a.target}`)}
							<tr>
								<td><a href="/{encodeURI(a.path)}">{a.path}</a></td>
								<td><code>{a.target}</code></td>
								<td>{a.candidates.join(', ')}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<p class="empty-ok">No ambiguous shorthand links.</p>
			{/if}
		{:else if tab === 'orphans'}
			{#if data.links.orphans.length}
				<table>
					<thead><tr><th>Page with no incoming links</th><th>Location</th></tr></thead>
					<tbody>
						{#each data.links.orphans as o (o.path)}
							<tr>
								<td><a href="/{encodeURI(o.path)}">{o.path}</a></td>
								<td class="muted">{o.root ? 'root page' : 'nested'}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<p class="empty-ok">Every visible page has at least one incoming link.</p>
			{/if}
		{:else}
			{#if data.manifest.issues.length}
				<table>
					<thead><tr><th>Path</th><th>Issue</th></tr></thead>
					<tbody>
						{#each data.manifest.issues as issue, idx (`${idx}-${issue.path}`)}
							<tr>
								<td><code>{issue.path}</code></td>
								<td>{issue.message}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<p class="empty-ok">Manifest validation passed with zero issues.</p>
			{/if}
		{/if}
	</div>
</article>

<style>
	.health { max-width: 88ch; }
	.health-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: 1rem; }
	.eyebrow { margin: 0; font: 700 0.72rem var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
	.health-head h1 { margin: 0.15rem 0 0; }
	.status-pill { padding: 0.25rem 0.7rem; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border)); color: var(--accent); font: 700 0.78rem var(--mono); background: var(--panel); }
	.status-pill.clean { border-color: color-mix(in srgb, var(--hl-string) 50%, var(--border)); color: var(--hl-string); }

	.kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.65rem; margin-bottom: 1rem; }
	.kpi { display: flex; flex-direction: column; align-items: flex-start; gap: 0.15rem; padding: 0.75rem 0.9rem; border: 1px solid var(--border); border-radius: 10px; background: var(--panel); color: var(--fg); cursor: pointer; text-align: left; }
	.kpi:hover, .kpi.active { border-color: var(--accent); }
	.kpi-val { font: 700 1.6rem var(--mono); font-variant-numeric: tabular-nums; }
	.kpi-val.bad { color: var(--danger); }
	.kpi-val.warn { color: var(--accent); }
	.kpi-lbl { font: 0.76rem var(--mono); color: var(--muted); }

	.htabs { display: flex; flex-wrap: wrap; gap: 0.3rem; border-bottom: 1px solid var(--border); padding-bottom: 0.45rem; margin-bottom: 0.8rem; }
	.htab { padding: 0.25rem 0.65rem; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--muted); font: 0.78rem var(--mono); cursor: pointer; }
	.htab.active { background: var(--panel); color: var(--fg); border-color: var(--border); font-weight: 700; }

	.hpanel { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); overflow-x: auto; }
	table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
	th, td { padding: 0.45rem 0.75rem; text-align: left; border-bottom: 1px solid var(--border); }
	thead th { background: var(--bg); font: 700 0.72rem var(--mono); text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
	tbody tr:last-child td { border-bottom: 0; }
	td.num { font-family: var(--mono); width: 4rem; }
	.empty-ok { margin: 0; padding: 1.1rem; color: var(--muted); }

	@media (max-width: 639px) {
		.kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
	}
</style>
