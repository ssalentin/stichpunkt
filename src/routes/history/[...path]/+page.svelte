<script lang="ts">
	import { BRAND } from '#lib/brand';

	let { data } = $props();
	let mode = $state<'unified' | 'split' | 'snapshot'>('unified');

	const timeFmt = new Intl.DateTimeFormat('en-GB', {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit'
	});

	function formatTime(iso: string): string {
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? iso : timeFmt.format(d);
	}
</script>

<svelte:head><title>History · {data.title} · {BRAND}</title></svelte:head>

<article class="page history-page">
	<header class="hist-head">
		<div>
			<p class="eyebrow"><a href="/activity">Activity</a> · Revision History</p>
			<h1>{data.title}</h1>
			<p class="muted path-line">
				<code>{data.path}</code>
				<span>· {data.total} {data.total === 1 ? 'stored revision' : 'stored revisions'}</span>
			</p>
		</div>
		<div class="hist-head-actions">
			{#if data.pageExists}
				<a class="btn small primary" href="/{encodeURI(data.path)}">← Open page</a>
			{/if}
			<a class="btn small" href="/activity">Activity feed</a>
		</div>
	</header>

	{#if !data.revisions.length}
		<p class="notice">
			No stored revisions for <code>{data.path}</code> yet. Revisions are recorded automatically whenever an agent updates a page via the MCP or REST write API.
		</p>
	{:else}
		<div class="hist-grid">
			<aside class="rev-sidebar" aria-label="Revisions">
				<h2>Snapshots</h2>
				<ul class="rev-items">
					{#each data.revisions as rev (rev.id)}
						<li>
							<a class="rev-card" class:active={rev.id === data.selectedId} href="/history/{encodeURI(data.path)}?rev={encodeURIComponent(rev.id)}">
								<div class="rev-top">
									<span class="rev-ver">v{rev.version}</span>
									<span class="rev-tool">{rev.tool.replaceAll('_', ' ')}</span>
									<span class="rev-hash">{rev.hash}</span>
								</div>
								<div class="rev-meta">
									<strong class="rev-actor">{rev.actor_name}</strong>
									<time datetime={rev.at}>{formatTime(rev.at)}</time>
								</div>
								<div class="rev-stats">
									<span class="stat-add">+{rev.bytes_added} B</span>
									<span class="stat-del">−{rev.bytes_removed} B</span>
								</div>
								{#if rev.note}<p class="rev-note">{rev.note}</p>{/if}
							</a>
						</li>
					{/each}
				</ul>
			</aside>

			<section class="diff-pane" aria-label="Revision comparison">
				{#if data.selected}
					<div class="diff-bar">
						<div class="diff-summary">
							<strong>v{data.selected.revision.version}</strong>
							<span class="muted">→ {data.selected.currentExists ? 'Current' : 'Deleted'}</span>
							<span class="stat-add">+{data.selected.added} {data.selected.added === 1 ? 'line' : 'lines'}</span>
							<span class="stat-del">−{data.selected.removed} {data.selected.removed === 1 ? 'line' : 'lines'}</span>
							{#if data.selected.truncated}<span class="muted">(size-guarded diff)</span>{/if}
						</div>
						<div class="diff-tabs" role="tablist" aria-label="View mode">
							<button type="button" class="dtab" class:active={mode === 'unified'} onclick={() => (mode = 'unified')}>Unified</button>
							<button type="button" class="dtab" class:active={mode === 'split'} onclick={() => (mode = 'split')}>Split</button>
							<button type="button" class="dtab" class:active={mode === 'snapshot'} onclick={() => (mode = 'snapshot')}>Snapshot</button>
						</div>
					</div>

					{#if mode === 'snapshot'}
						<pre class="snapshot-pre"><code>{data.selected.snapshot}</code></pre>
					{:else if data.selected.unified.length === 0}
						<p class="notice">No textual differences between v{data.selected.revision.version} and current.</p>
					{:else if mode === 'unified'}
						<div class="diff-scroll">
							<table class="diff-table">
								<tbody>
									{#each data.selected.unified as line, i (`u-${i}`)}
										<tr class="drow {line.kind}">
											<td class="lnum">{line.oldNum ?? ''}</td>
											<td class="lnum">{line.newNum ?? ''}</td>
											<td class="lsig">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}</td>
											<td class="ltxt"><code>{line.text}</code></td>
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else}
						<div class="diff-scroll">
							<table class="split-table">
								<thead>
									<tr>
										<th colspan="2">v{data.selected.revision.version} ({formatTime(data.selected.revision.at)})</th>
										<th colspan="2">Current</th>
									</tr>
								</thead>
								<tbody>
									{#each data.selected.split as row, i (`s-${i}`)}
										{#if row.kind === 'hunk'}
											<tr class="drow hunk"><td colspan="4" class="ltxt"><code>{row.header}</code></td></tr>
										{:else}
											<tr>
												<td class="lnum {row.oldKind}">{row.oldNum ?? ''}</td>
												<td class="ltxt {row.oldKind}"><code>{row.oldText}</code></td>
												<td class="lnum {row.newKind}">{row.newNum ?? ''}</td>
												<td class="ltxt {row.newKind}"><code>{row.newText}</code></td>
											</tr>
										{/if}
									{/each}
								</tbody>
							</table>
						</div>
					{/if}
				{:else}
					<p class="notice">Select a revision to inspect changes.</p>
				{/if}
			</section>
		</div>
	{/if}
</article>

<style>
	.history-page { max-width: 100%; }
	.hist-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: 1rem; }
	.eyebrow { margin: 0; font: 700 0.72rem var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
	.hist-head h1 { margin: 0.2rem 0 0.2rem; }
	.path-line { margin: 0; font: 0.8rem var(--mono); }
	.hist-head-actions { display: flex; gap: 0.4rem; }
	.notice { padding: 0.65rem 0.85rem; border-left: 3px solid var(--accent); background: var(--panel); }

	.hist-grid { display: grid; grid-template-columns: minmax(15rem, 19rem) minmax(0, 1fr); gap: 1rem; align-items: start; }
	.rev-sidebar h2 { margin: 0 0 0.5rem; font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
	.rev-items { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.45rem; }
	.rev-card { display: flex; flex-direction: column; gap: 0.22rem; padding: 0.55rem 0.7rem; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); color: var(--fg); text-decoration: none; font-size: 0.82rem; }
	.rev-card:hover { border-color: var(--accent); text-decoration: none; }
	.rev-card.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--panel)); }
	.rev-top { display: flex; align-items: center; gap: 0.35rem; font: 0.72rem var(--mono); }
	.rev-ver { font-weight: 700; color: var(--accent); }
	.rev-tool { color: var(--muted); }
	.rev-hash { margin-left: auto; color: var(--muted); }
	.rev-meta { display: flex; justify-content: space-between; gap: 0.4rem; font-size: 0.76rem; color: var(--muted); }
	.rev-actor { color: var(--fg); }
	.rev-stats { display: flex; gap: 0.5rem; font: 0.72rem var(--mono); }
	.rev-note { margin: 0.2rem 0 0; font-size: 0.78rem; color: var(--muted); }
	.stat-add { color: var(--hl-string); font: 700 0.74rem var(--mono); }
	.stat-del { color: var(--danger); font: 700 0.74rem var(--mono); }

	.diff-pane { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); overflow: hidden; min-width: 0; }
	.diff-bar { display: flex; align-items: center; justify-content: space-between; gap: 0.8rem; flex-wrap: wrap; padding: 0.55rem 0.8rem; background: var(--bg); border-bottom: 1px solid var(--border); }
	.diff-summary { display: flex; align-items: center; gap: 0.55rem; font: 0.82rem var(--mono); flex-wrap: wrap; }
	.diff-tabs { display: inline-flex; gap: 2px; background: var(--panel); border: 1px solid var(--border); border-radius: 7px; padding: 2px; }
	.dtab { padding: 0.2rem 0.55rem; border: 0; border-radius: 5px; background: transparent; color: var(--muted); font: 0.74rem var(--mono); cursor: pointer; }
	.dtab.active { background: var(--fg); color: var(--bg); font-weight: 700; }

	.diff-scroll { overflow-x: auto; }
	.diff-table, .split-table { width: 100%; border-collapse: collapse; font: 0.8rem/1.45 var(--mono); }
	.split-table th { text-align: left; padding: 0.35rem 0.6rem; background: var(--bg); border-bottom: 1px solid var(--border); font-size: 0.72rem; color: var(--muted); }
	.lnum { width: 2.6rem; padding: 0.05rem 0.45rem; text-align: right; color: var(--muted); user-select: none; font-size: 0.72rem; border-right: 1px solid color-mix(in srgb, var(--border) 50%, transparent); vertical-align: top; }
	.lsig { width: 1.2rem; text-align: center; user-select: none; color: var(--muted); vertical-align: top; }
	.ltxt { padding: 0.05rem 0.55rem; white-space: pre-wrap; word-break: break-word; vertical-align: top; }
	.ltxt code { font: inherit; background: none; padding: 0; }
	.drow.meta { color: var(--muted); background: var(--bg); }
	.drow.hunk, tr.hunk td { background: color-mix(in srgb, var(--link) 10%, var(--bg)); color: var(--link); }
	.drow.add, td.add { background: color-mix(in srgb, var(--hl-string) 14%, transparent); }
	.drow.del, td.del { background: color-mix(in srgb, var(--danger) 14%, transparent); }
	td.empty { background: color-mix(in srgb, var(--border) 25%, transparent); }
	.snapshot-pre { margin: 0; padding: 0.9rem 1rem; overflow-x: auto; font: 0.84rem/1.5 var(--mono); background: var(--panel); }

	@media (max-width: 899px) {
		.hist-grid { grid-template-columns: minmax(0, 1fr); }
	}
</style>
