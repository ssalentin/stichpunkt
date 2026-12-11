<script lang="ts">
	import { BRAND } from '#lib/brand';
	let { data, form } = $props();

	let showCreate = $state(false);
	let extraProps = $state<{ name: string; type: string; options: string; target: string }[]>([
		{ name: 'Status', type: 'select', options: 'Planned, Active, Done', target: '' }
	]);

	function addPropRow() {
		extraProps = [...extraProps, { name: '', type: 'text', options: '', target: data.databases[0]?.id ?? '' }];
	}

	function removePropRow(index: number) {
		extraProps = extraProps.filter((_, i) => i !== index);
	}
</script>

<svelte:head><title>Databases · {BRAND}</title></svelte:head>

<article class="page databases">
	<header class="db-head">
		<div>
			<p class="eyebrow">System</p>
			<h1>Databases</h1>
		</div>
		{#if data.canEdit}
			<button class="btn small primary" type="button" onclick={() => (showCreate = !showCreate)}>
				{showCreate ? 'Close' : '+ New database'}
			</button>
		{/if}
	</header>
	<p class="muted intro">Structured collections stored in SQLite next to the space. Typed properties, relations, rollups, multiple views, and Markdown notes per row.</p>

	{#if form?.error}
		<p class="notice bad" role="alert">{form.error}</p>
	{/if}

	{#if data.canEdit && showCreate}
		<section class="create-box" aria-label="Create database">
			<h2>New database</h2>
			<form method="post" action="?/create">
				<div class="create-top">
					<label class="field">
						<span>Name</span>
						<input name="name" required maxlength="120" placeholder="e.g. Roadmap" />
					</label>
					<label class="field icon-field">
						<span>Icon</span>
						<input name="icon" maxlength="8" placeholder="▦" value="▦" />
					</label>
					<label class="field">
						<span>Title column</span>
						<input name="title_name" required maxlength="80" value="Title" />
					</label>
				</div>

				<div class="extra-props">
					<div class="extra-head">
						<span>Properties</span>
						<button class="btn small" type="button" onclick={addPropRow}>+ Add property</button>
					</div>
					{#each extraProps as prop, i (i)}
						<div class="extra-row">
							<input name="prop_name" bind:value={prop.name} placeholder="Property name" aria-label="Property name {i + 1}" />
							<select name="prop_type" bind:value={prop.type} aria-label="Property type {i + 1}">
								{#each data.propertyTypes as pt (pt)}
									<option value={pt}>{pt.replace('_', ' ')}</option>
								{/each}
							</select>
							{#if prop.type === 'select' || prop.type === 'multi_select'}
								<input name="prop_options" bind:value={prop.options} placeholder="Comma-separated options" aria-label="Options {i + 1}" />
								<input type="hidden" name="prop_target" value="" />
							{:else if prop.type === 'relation'}
								<input type="hidden" name="prop_options" value="" />
								<select name="prop_target" bind:value={prop.target} aria-label="Target database {i + 1}">
									{#each data.databases as db (db.id)}
										<option value={db.id}>{db.name}</option>
									{/each}
								</select>
							{:else}
								<input type="hidden" name="prop_options" value="" />
								<input type="hidden" name="prop_target" value="" />
							{/if}
							<button class="btn small danger" type="button" onclick={() => removePropRow(i)} aria-label="Remove property">×</button>
						</div>
					{/each}
				</div>

				<div class="create-actions">
					<button class="btn small primary" type="submit">Create database</button>
					<button class="btn small" type="button" onclick={() => (showCreate = false)}>Cancel</button>
				</div>
			</form>
		</section>
	{/if}

	{#if data.databases.length}
		<ul class="db-list">
			{#each data.databases as db (db.id)}
				<li class="db-card">
					<a class="db-main" href="/databases/{db.id}">
						<span class="db-icon" aria-hidden="true">{db.icon ?? '▦'}</span>
						<span class="db-body">
							<span class="db-name">{db.name}</span>
							<span class="db-meta">{db.row_count} {db.row_count === 1 ? 'row' : 'rows'} · {db.properties.length} properties · {db.view_count} {db.view_count === 1 ? 'view' : 'views'}</span>
							<span class="db-props">
								{#each db.properties as p (p.id)}
									<span class="prop-pill" class:rel={p.type === 'relation' || p.type === 'rollup'}>{p.name}<small>{p.type}</small></span>
								{/each}
							</span>
						</span>
					</a>
					<div class="db-links">
						<a class="btn small" href="/databases/{db.id}/export?format=csv" title="Download CSV">CSV</a>
						<a class="btn small" href="/databases/{db.id}/export?format=json" title="Download JSON">JSON</a>
					</div>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="notice">No databases yet. {#if data.canEdit}Create one above or through{:else}Agents create them through{/if} <code>POST /api/v1/databases</code>.</p>
	{/if}
</article>

<style>
	.databases { max-width: 82ch; }
	.db-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
	.eyebrow { margin: 0; font: 700 0.72rem var(--mono); letter-spacing: 0.12em; text-transform: uppercase; color: var(--muted); }
	.db-head h1 { margin: 0.15rem 0 0.6rem; }
	.intro { margin: 0 0 1.4rem; }
	.notice { padding: 0.6rem 0.8rem; border-left: 3px solid var(--accent); background: var(--panel); margin-bottom: 1rem; }
	.notice.bad { border-left-color: var(--danger); }
	.create-box { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); padding: 0.9rem 1rem; margin: 0 0 1.2rem; }
	.create-box h2 { margin: 0 0 0.7rem; font-size: 0.78rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
	.create-top { display: grid; grid-template-columns: 1.4fr 5rem 1fr; gap: 0.6rem; margin-bottom: 0.8rem; }
	.field { display: flex; flex-direction: column; gap: 0.2rem; min-width: 0; }
	.field > span, .extra-head > span { font: 700 0.7rem var(--mono); text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
	.create-box input, .create-box select { min-height: 34px; padding: 0.3rem 0.5rem; color: var(--fg); background: var(--bg); border: 1px solid var(--border); border-radius: 6px; font: inherit; min-width: 0; }
	.extra-props { display: grid; gap: 0.45rem; margin-bottom: 0.8rem; }
	.extra-head { display: flex; align-items: center; justify-content: space-between; }
	.extra-row { display: grid; grid-template-columns: 1fr 0.8fr 1.2fr auto; gap: 0.4rem; align-items: center; }
	.create-actions { display: flex; gap: 0.5rem; }
	.db-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.65rem; }
	.db-card { display: flex; gap: 0.8rem; align-items: center; justify-content: space-between; padding: 0.75rem 0.9rem; border: 1px solid var(--border); border-radius: 10px; background: var(--panel); transition: border-color 120ms ease-out; }
	.db-card:hover { border-color: var(--accent); }
	.db-main { display: flex; gap: 0.8rem; align-items: flex-start; flex: 1; min-width: 0; color: var(--fg); text-decoration: none; }
	.db-main:hover { text-decoration: none; }
	.db-icon { font-size: 1.35rem; width: 2.1rem; height: 2.1rem; display: grid; place-items: center; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); flex: none; }
	.db-body { display: flex; flex-direction: column; gap: 0.25rem; min-width: 0; }
	.db-name { font-weight: 700; font-size: 1.02rem; }
	.db-meta { color: var(--muted); font: 0.78rem var(--mono); }
	.db-props { display: flex; flex-wrap: wrap; gap: 0.3rem; margin-top: 0.15rem; }
	.prop-pill { display: inline-flex; align-items: center; gap: 0.3rem; padding: 0 0.45rem; border: 1px solid var(--border); border-radius: 999px; font: 0.72rem var(--mono); color: var(--muted); }
	.prop-pill small { opacity: 0.75; font-size: 0.65rem; }
	.prop-pill.rel { border-color: color-mix(in srgb, var(--link) 45%, var(--border)); color: var(--link); }
	.db-links { display: flex; gap: 0.35rem; flex: none; }
	@media (max-width: 639px) {
		.create-top, .extra-row { grid-template-columns: minmax(0, 1fr); }
		.db-card { flex-direction: column; align-items: stretch; }
		.db-links { justify-content: flex-end; }
	}
</style>
