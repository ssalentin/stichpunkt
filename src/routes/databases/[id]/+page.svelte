<script lang="ts">
	import { BRAND } from '#lib/brand';
	import { deserialize } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { chipHue } from '#lib/chip-hue';
	import { aggregateAllowedFor, formatCellPreview } from '#lib/collections-shared';
	import { EMPTY_GROUP_KEY, groupKeyOf } from '#lib/group-key';
	import type { AggregateFn, GroupInfo, Property, ResolvedRelation, RowRecord } from '#lib/server/collections';
	import { toast } from '#lib/ui.svelte';

	let { data, form } = $props();

	let showFilter = $state(false);
	let showColumns = $state(false);
	let showSaveView = $state(false);
	let showAddProp = $state(false);
	let newPropType = $state<string>('text');
	let newPropRel = $state<string>('');

	// Quick filter search synced with ?q=
	// svelte-ignore state_referenced_locally -- seeded from data.q, then kept synced via $effect
	let quickQ = $state(data.q);
	$effect(() => {
		quickQ = data.q;
	});
	let quickTimer: ReturnType<typeof setTimeout> | undefined;

	// Inline table cell edit state
	let inlineCell = $state<{ rowId: string; propName: string; baseUpdatedAt: string; value: string; saving: boolean } | null>(null);

	// Kanban drag state
	let draggingRowId = $state<string | null>(null);
	let dropLaneKey = $state<string | null>(null);

	// Peek drawer Markdown note state
	let noteDraft = $state('');
	let noteTab = $state<'write' | 'preview'>('write');
	let lastPeekKey = $state<string | null>(null);
	$effect(() => {
		const nextKey = data.peek?.row.id ?? (data.creating ? '__new__' : null);
		if (nextKey !== lastPeekKey) {
			lastPeekKey = nextKey;
			noteDraft = data.peek?.row.content ?? '';
			noteTab = data.canEdit ? 'write' : 'preview';
		}
	});

	// Bulk selection state
	let selected = $state<Record<string, boolean>>({});
	let bulkProp = $state('');

	const visibleProps = $derived(
		data.columns.map((c) => data.collection.properties.find((p) => p.name === c)).filter((p): p is Property => !!p)
	);
	const propMap = $derived(new Map(data.collection.properties.map((p) => [p.name, p])));
	const colTitle = (id: string): string => data.allCollections.find((c) => c.id === id)?.name ?? id;
	const rowById = $derived(new Map(data.rows.map((r) => [r.id, r])));
	const selectedView = $derived(data.views.find((v) => v.id === data.view));
	const titleProp = $derived(data.collection.properties.find((p) => p.type === 'title') ?? data.collection.properties[0]);
	const relationProps = $derived(data.collection.properties.filter((p) => p.type === 'relation'));
	const boardableProps = $derived(data.collection.properties.filter((p) => p.type === 'select' || p.type === 'checkbox'));

	const rowTitle = (row: RowRecord): string => {
		const t = titleProp ? row.values[titleProp.name] : '';
		return typeof t === 'string' && t ? t : '(Untitled)';
	};

	const bulkProperty = $derived(
		data.collection.properties.find((p) => p.name === bulkProp) ??
			data.collection.properties.find((p) => p.type !== 'title' && p.type !== 'rollup')
	);
	const pickedIds = $derived(data.rows.map((r) => r.id).filter((id) => selected[id]));
	const pickedCount = $derived(pickedIds.length);
	const allPicked = $derived(data.rows.length > 0 && pickedCount === data.rows.length);

	const toggleAll = (on: boolean) => {
		selected = on ? Object.fromEntries(data.rows.map((r) => [r.id, true])) : {};
	};
	const toggleOne = (id: string, on: boolean) => {
		selected = { ...selected, [id]: on };
	};
	const undoTitle = $derived.by(() => {
		const b = data.batches.find((x) => x.batch_id === data.batch);
		return b && !b.undone ? `${b.row_count} ${b.row_count === 1 ? 'row' : 'rows'}` : '';
	});

	const groupProp = $derived(
		data.group ? data.collection.properties.find((p) => p.name.toLowerCase() === data.group.toLowerCase()) : undefined
	);
	const collapsedSet = $derived(new Set(data.collapsed));

	const formatNumber = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));
	const formatAgg = (a: { fn: AggregateFn; value: number | string | null }): string => {
		if (a.value === null) return '—';
		const v = typeof a.value === 'number' ? formatNumber(a.value) : a.value;
		const labels: Record<AggregateFn, string> = {
			count: 'count',
			count_values: 'filled',
			sum: 'sum',
			min: 'min',
			max: 'max',
			average: 'avg'
		};
		return `${labels[a.fn]} ${v}`;
	};
	const aggSummaries = $derived(
		data.aggregates
			? Object.entries(data.aggregates)
					.filter(([, a]) => a.value !== null)
					.map(([prop, a]) => `${prop}: ${formatAgg(a)}`)
			: []
	);

	interface Section {
		key: string;
		label: string;
		count: number;
		collapsed: boolean;
		rows: RowRecord[];
	}
	const sections = $derived.by((): Section[] => {
		if (!data.groups || !groupProp) return [{ key: '', label: '', count: data.rows.length, collapsed: false, rows: data.rows }];
		const byKey = new Map<string, RowRecord[]>();
		for (const r of data.rows) {
			const k = groupKeyOf(groupProp, r.values[groupProp.name]) ?? EMPTY_GROUP_KEY;
			const list = byKey.get(k);
			if (list) list.push(r);
			else byKey.set(k, [r]);
		}
		return data.groups.map((g: GroupInfo) => {
			const k = g.key ?? EMPTY_GROUP_KEY;
			const label =
				g.key === null
					? '(Empty)'
					: groupProp.type === 'checkbox'
						? g.key === 'true'
							? 'Checked'
							: 'Unchecked'
						: g.key;
			return { key: k, label, count: g.count, collapsed: collapsedSet.has(k), rows: byKey.get(k) ?? [] };
		});
	});

	// Board lanes
	const boardProp = $derived(propMap.get(data.boardBy));
	const boardSumProp = $derived(data.collection.properties.find((p) => p.type === 'number'));
	interface BoardLane {
		key: string;
		label: string;
		rawValue: string;
		rows: RowRecord[];
		sum: number | null;
	}
	const boardLanes = $derived.by((): BoardLane[] => {
		if (!boardProp) return [];
		const lanes: { key: string; label: string; rawValue: string }[] = [];
		const seen = new Set<string>();
		if (boardProp.type === 'select') {
			for (const opt of boardProp.options ?? []) {
				lanes.push({ key: opt, label: opt, rawValue: opt });
				seen.add(opt);
			}
			for (const r of data.rows) {
				const k = groupKeyOf(boardProp, r.values[boardProp.name]) ?? EMPTY_GROUP_KEY;
				if (k !== EMPTY_GROUP_KEY && !seen.has(k)) {
					seen.add(k);
					lanes.push({ key: k, label: k, rawValue: k });
				}
			}
			lanes.push({ key: EMPTY_GROUP_KEY, label: 'No value', rawValue: '' });
		} else if (boardProp.type === 'checkbox') {
			lanes.push({ key: 'false', label: 'Unchecked', rawValue: '' });
			lanes.push({ key: 'true', label: 'Checked', rawValue: '1' });
		}
		const buckets = new Map<string, RowRecord[]>(lanes.map((l) => [l.key, []]));
		for (const r of data.rows) {
			const k = groupKeyOf(boardProp, r.values[boardProp.name]) ?? EMPTY_GROUP_KEY;
			const list = buckets.get(k);
			if (list) list.push(r);
			else buckets.get(EMPTY_GROUP_KEY)?.push(r);
		}
		return lanes.map((l) => {
			const rows = buckets.get(l.key) ?? [];
			let sum: number | null = null;
			if (boardSumProp && rows.length) {
				let total = 0;
				let count = 0;
				for (const row of rows) {
					const v = row.values[boardSumProp.name];
					if (typeof v === 'number' && !Number.isNaN(v)) {
						total += v;
						count++;
					}
				}
				if (count > 0) sum = total;
			}
			return { ...l, rows, sum };
		});
	});

	// Rollup add-property helper options
	const selectedRollupRelProp = $derived(
		relationProps.find((p) => p.name === newPropRel) ?? relationProps[0]
	);
	const rollupTargetProps = $derived.by(() => {
		const cfg = selectedRollupRelProp?.config;
		if (!cfg || !('target_collection_id' in cfg)) return [];
		const targetCol = data.allCollections.find((c) => c.id === cfg.target_collection_id);
		return targetCol?.properties ?? [];
	});

	function urlWith(updates: Record<string, string | null>): string {
		const next = new URL(page.url.href);
		for (const [k, v] of Object.entries(updates)) {
			if (v === null) next.searchParams.delete(k);
			else next.searchParams.set(k, v);
		}
		return next.pathname + next.search;
	}

	function filterUrlWithout(index: number): string {
		const next = new URL(page.url.href);
		for (let i = 0; i < 5; i++) {
			next.searchParams.delete(`p${i}`);
			next.searchParams.delete(`o${i}`);
			next.searchParams.delete(`v${i}`);
		}
		const kept = data.filters.filter((_, idx) => idx !== index);
		kept.forEach((f, i) => {
			next.searchParams.set(`p${i}`, f.property);
			next.searchParams.set(`o${i}`, f.op);
			if (f.value !== undefined) next.searchParams.set(`v${i}`, String(f.value));
		});
		return next.pathname + next.search;
	}

	function collapseHref(key: string): string {
		const next = new Set(collapsedSet);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		return urlWith({ collapsed: next.size ? [...next].join(',') : null });
	}

	function sortHref(prop: string): string {
		const cur = data.sorts[0];
		const dir = cur?.property === prop && cur.direction === 'asc' ? 'desc' : 'asc';
		return urlWith({ sort: `${prop}:${dir}`, offset: null });
	}

	function toggleColumn(colName: string) {
		const exists = data.columns.includes(colName);
		const nextCols = exists
			? data.columns.filter((c) => c !== colName)
			: data.collection.properties.map((p) => p.name).filter((name) => data.columns.includes(name) || name === colName);
		void goto(urlWith({ cols: nextCols.join(',') }), { reset: false });
	}

	function setAggregate(propName: string, fn: string) {
		const next: Record<string, string> = { ...data.activeAggregates };
		if (!fn || fn === 'none') delete next[propName];
		else next[propName] = fn;
		const encoded = Object.entries(next)
			.map(([k, v]) => `${encodeURIComponent(k)}:${v}`)
			.join(',');
		void goto(urlWith({ agg: encoded }), { reset: false });
	}

	function aggSerial(): string {
		return Object.entries(data.activeAggregates)
			.map(([k, v]) => `${encodeURIComponent(k)}:${v}`)
			.join(',');
	}

	function onQuickInput() {
		clearTimeout(quickTimer);
		quickTimer = setTimeout(() => {
			const trimmed = quickQ.trim();
			void goto(urlWith({ q: trimmed || null, offset: null }), { reset: false, replaceState: true });
		}, 160);
	}

	function peekHref(rowId: string): string {
		return urlWith({ row: rowId, edit: null, new: null, preset_prop: null, preset_val: null });
	}

	function closePeekHref(): string {
		return urlWith({ row: null, edit: null, new: null, preset_prop: null, preset_val: null });
	}

	async function patchCellValue(row: RowRecord, propName: string, val: unknown): Promise<void> {
		const body = new FormData();
		body.set('row_id', row.id);
		body.set('property', propName);
		body.set('base_updated_at', row.updated_at);
		if (Array.isArray(val)) {
			for (const item of val) body.append('value', String(item));
		} else if (typeof val === 'boolean') {
			body.set('value', val ? '1' : '');
		} else {
			body.set('value', val === undefined || val === null ? '' : String(val));
		}
		const res = await fetch(`${page.url.pathname}?/patchCell`, {
			method: 'POST',
			body,
			headers: {
				accept: 'application/json',
				'x-sveltekit-action': 'true'
			}
		});
		const text = await res.text().catch(() => '');
		let msg = '';
		if (!res.ok) {
			try {
				const parsed = JSON.parse(text) as { message?: string };
				msg = parsed?.message ?? '';
			} catch {
				/* non-json error response */
			}
			toast(msg || 'Could not save cell');
			return;
		}
		if (text) {
			try {
				const result = deserialize(text);
				if (result.type === 'failure') {
					toast(String((result.data as { error?: string } | undefined)?.error ?? 'Could not save cell'));
					return;
				}
				if (result.type === 'error') {
					toast(result.error?.message ?? 'Could not save cell');
					return;
				}
			} catch {
				/* fallback reload */
			}
		}
		await invalidateAll();
	}

	function startInlineEdit(row: RowRecord, prop: Property) {
		if (!data.canEdit || data.bulk) return;
		if (['title', 'checkbox', 'select', 'multi_select', 'relation', 'rollup'].includes(prop.type)) return;
		const v = row.values[prop.name];
		inlineCell = {
			rowId: row.id,
			propName: prop.name,
			baseUpdatedAt: row.updated_at,
			value: v === null || v === undefined ? '' : String(v),
			saving: false
		};
	}

	async function commitInlineEdit() {
		if (!inlineCell || inlineCell.saving) return;
		const target = inlineCell;
		const row = rowById.get(target.rowId);
		const orig = row?.values[target.propName];
		const origStr = orig === null || orig === undefined ? '' : String(orig);
		if (!row || target.value === origStr) {
			inlineCell = null;
			return;
		}
		inlineCell = { ...target, saving: true };
		await patchCellValue(row, target.propName, target.value);
		inlineCell = null;
	}

	function onCardDragStart(e: DragEvent, rowId: string) {
		draggingRowId = rowId;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', rowId);
		}
	}

	async function onLaneDrop(e: DragEvent, lane: BoardLane) {
		e.preventDefault();
		const id = draggingRowId || e.dataTransfer?.getData('text/plain') || '';
		draggingRowId = null;
		dropLaneKey = null;
		if (!id || !boardProp || !data.canEdit) return;
		const row = rowById.get(id);
		if (!row) return;
		const currentKey = groupKeyOf(boardProp, row.values[boardProp.name]) ?? EMPTY_GROUP_KEY;
		if (currentKey === lane.key) return;
		await patchCellValue(row, boardProp.name, lane.rawValue);
	}

	function peekDefaultVal(prop: Property): unknown {
		if (data.peek) return data.peek.row.values[prop.name];
		if (data.creating && data.presetProp === prop.name) return data.presetVal;
		return '';
	}

	function galleryAccentHue(row: RowRecord): number | null {
		const firstSelect = data.collection.properties.find((p) => p.type === 'select');
		const val = firstSelect ? row.values[firstSelect.name] : null;
		return typeof val === 'string' && val ? chipHue(val) : null;
	}

	const filterCount = $derived(data.filters.length);
	const peekOpen = $derived(!!data.peek || (data.creating && data.canEdit));
</script>

<svelte:head><title>{data.collection.name} · {BRAND}</title></svelte:head>
<svelte:window
	onkeydown={(e) => {
		if (e.key === 'Escape' && peekOpen) void goto(closePeekHref());
	}}
/>

<article class="page database">
	<header class="db-header">
		<div class="db-title-block">
			<p class="eyebrow"><a href="/databases">Databases</a> · <span class="count-pill">{data.total} {data.total === 1 ? 'row' : 'rows'}</span></p>
			<h1>
				{#if data.collection.icon}<span class="db-ico" aria-hidden="true">{data.collection.icon}</span>{/if}
				{data.collection.name}
			</h1>
		</div>
		<div class="db-head-actions">
			{#if data.canEdit}
				<a class="btn small primary" href={urlWith({ new: '1', row: null, edit: null, bulk: null })}>+ New row</a>
				{#if data.layout === 'table'}
					<a class="btn small" class:active={data.bulk} href={urlWith({ bulk: data.bulk ? null : '1', edit: null, row: null, new: null })}>
						{data.bulk ? 'Done' : 'Bulk'}
					</a>
				{/if}
			{/if}
			<a class="btn small" href="/databases/{data.collection.id}/export?format=csv" title="Download CSV">CSV</a>
			<a class="btn small" href="/databases/{data.collection.id}/export?format=json" title="Download JSON">JSON</a>
		</div>
	</header>

	{#if form?.error}
		<p class="notice bad" role="alert">{form.error}</p>
	{/if}
	{#if data.saved}
		<div class="notice" role="status">
			{#if undoTitle}
				<span>Updated: {undoTitle}.</span>
				<form method="post" action="?/undo" class="inline-form">
					<input type="hidden" name="batch_id" value={data.batch} />
					<button class="btn small" type="submit">Undo</button>
				</form>
			{:else}
				<span>Saved.</span>
			{/if}
		</div>
	{/if}

	<!-- View Tabs -->
	<div class="views-bar" role="tablist" aria-label="Database views">
		<a class="tab" class:active={!data.view} href="/databases/{data.collection.id}?layout={data.layout}">All rows</a>
		{#each data.views as v (v.id)}
			<a class="tab" class:active={data.view === v.id} href="/databases/{data.collection.id}?view={v.id}">
				<span class="tab-glyph" aria-hidden="true">{v.layout === 'board' ? '▤' : v.layout === 'gallery' ? '⊞' : '▦'}</span>
				{v.name}
			</a>
		{/each}
		{#if data.canEdit}
			<button class="tab-action" type="button" onclick={() => (showSaveView = !showSaveView)}>+ Save view</button>
			{#if selectedView}
				<form method="post" action="?/deleteView" class="inline-form">
					<input type="hidden" name="view_id" value={selectedView.id} />
					<button class="tab-action danger" type="submit" title="Delete active view">Delete view</button>
				</form>
			{/if}
		{/if}
	</div>

	{#if data.canEdit && showSaveView}
		<form class="popover-panel" method="post" action="?/saveView">
			{#if data.view}<input type="hidden" name="view" value={data.view} />{/if}
			<input type="hidden" name="layout" value={data.layout} />
			{#if data.boardBy}<input type="hidden" name="board_by" value={data.boardBy} />{/if}
			{#if data.groupParam !== null}<input type="hidden" name="group" value={data.groupParam} />{/if}
			{#each data.columns as c}<input type="hidden" name="col" value={c} />{/each}
			{#if aggSerial()}<input type="hidden" name="agg" value={aggSerial()} />{/if}
			{#each data.filters as f, i}
				<input type="hidden" name="p{i}" value={f.property} />
				<input type="hidden" name="o{i}" value={f.op} />
				{#if f.value !== undefined}<input type="hidden" name="v{i}" value={String(f.value)} />{/if}
			{/each}
			{#if data.sorts[0]}<input type="hidden" name="sort" value="{data.sorts[0].property}:{data.sorts[0].direction}" />{/if}
			<input name="view_name" required maxlength="80" placeholder="View name…" value={selectedView?.name ?? ''} />
			<button class="btn small primary" type="submit">Save current view</button>
			<button class="btn small" type="button" onclick={() => (showSaveView = false)}>Cancel</button>
		</form>
	{/if}

	<!-- Notion-style single-row Toolbar -->
	<div class="toolbar">
		<div class="layout-switch" role="group" aria-label="View layout">
			<a class="seg" class:active={data.layout === 'table'} href={urlWith({ layout: 'table', offset: null })}>Table</a>
			<a class="seg" class:active={data.layout === 'board'} href={urlWith({ layout: 'board', bulk: null, offset: null })}>Board</a>
			<a class="seg" class:active={data.layout === 'gallery'} href={urlWith({ layout: 'gallery', bulk: null, offset: null })}>Gallery</a>
		</div>

		<div class="quick-search">
			<input
				type="search"
				bind:value={quickQ}
				oninput={onQuickInput}
				placeholder="Quick search rows…"
				aria-label="Quick search rows"
			/>
		</div>

		<div class="tool-buttons">
			<button class="btn small" class:active={showFilter || filterCount > 0} type="button" onclick={() => (showFilter = !showFilter)}>
				Filter{#if filterCount > 0} <span class="badge-n">{filterCount}</span>{/if}
			</button>

			{#if data.layout === 'board'}
				<label class="inline-select-wrap">
					<span class="sr-only">Board by</span>
					<select
						aria-label="Board lanes property"
						value={data.boardBy}
						onchange={(e) => goto(urlWith({ board_by: (e.currentTarget as HTMLSelectElement).value || null }))}
					>
						{#each boardableProps as bp (bp.name)}
							<option value={bp.name}>By {bp.name}</option>
						{/each}
						{#if !boardableProps.length}<option value="">No select property</option>{/if}
					</select>
				</label>
			{:else if data.layout === 'table'}
				<label class="inline-select-wrap">
					<span class="sr-only">Group by</span>
					<select
						aria-label="Group rows by"
						value={data.group}
						onchange={(e) => goto(urlWith({ group: (e.currentTarget as HTMLSelectElement).value, collapsed: null }))}
					>
						<option value="">Group: None</option>
						{#each data.collection.properties.filter((p) => p.type !== 'rollup') as gp (gp.name)}
							<option value={gp.name}>Group: {gp.name}</option>
						{/each}
					</select>
				</label>
			{/if}

			<div class="popover-anchor">
				<button class="btn small" class:active={showColumns} type="button" onclick={() => (showColumns = !showColumns)}>
					Columns <span class="badge-n">{visibleProps.length}</span>
				</button>
				{#if showColumns}
					<div class="cols-popover" role="region" aria-label="Visible columns">
						{#each data.collection.properties as prop (prop.id)}
							<label class="col-opt">
								<input
									type="checkbox"
									checked={data.columns.includes(prop.name)}
									disabled={prop.type === 'title'}
									onchange={() => toggleColumn(prop.name)}
								/>
								<span>{prop.name}</span>
								<small class="muted">{prop.type}</small>
							</label>
						{/each}
						{#if data.colsExplicit}
							<a class="btn small" href={urlWith({ cols: null })}>Reset</a>
						{/if}
					</div>
				{/if}
			</div>

			{#if data.canEdit}
				<button class="btn small" class:active={showAddProp} type="button" onclick={() => (showAddProp = !showAddProp)}>+ Property</button>
			{/if}
		</div>
	</div>

	{#if showFilter}
		<form class="filter-panel" method="get">
			{#if data.view}<input type="hidden" name="view" value={data.view} />{/if}
			{#if data.layout !== 'table'}<input type="hidden" name="layout" value={data.layout} />{/if}
			{#if data.sorts[0]}<input type="hidden" name="sort" value="{data.sorts[0].property}:{data.sorts[0].direction}" />{/if}
			{#if data.groupParam !== null}<input type="hidden" name="group" value={data.groupParam} />{/if}
			{#if data.q}<input type="hidden" name="q" value={data.q} />{/if}
			{#each [0, 1, 2, 3, 4] as i}
				{@const f = data.filters[i]}
				<div class="frow">
					<select name="p{i}" aria-label="Filter {i + 1} property">
						<option value="">— field —</option>
						{#each data.collection.properties.filter((p) => p.type !== 'rollup') as p (p.id)}
							<option value={p.name} selected={f?.property === p.name}>{p.name}</option>
						{/each}
					</select>
					<select name="o{i}" aria-label="Filter {i + 1} operator">
						{#each data.ops as op}
							<option value={op} selected={(f?.op ?? 'contains') === op}>{op.replaceAll('_', ' ')}</option>
						{/each}
					</select>
					<input name="v{i}" value={f?.value ?? ''} placeholder="value" aria-label="Filter {i + 1} value" />
				</div>
			{/each}
			<div class="factions">
				<button class="btn small primary" type="submit">Apply filters</button>
				<a class="btn small" href="/databases/{data.collection.id}{data.view ? `?view=${data.view}` : ''}">Reset</a>
				<button class="btn small" type="button" onclick={() => (showFilter = false)}>Close</button>
			</div>
		</form>
	{/if}

	{#if data.canEdit && showAddProp}
		<form class="popover-panel add-prop-panel" method="post" action="?/addProperty">
			<label class="mini-field">
				<span>Name</span>
				<input name="name" required maxlength="80" placeholder="Property name" />
			</label>
			<label class="mini-field">
				<span>Type</span>
				<select name="type" bind:value={newPropType}>
					{#each data.propertyTypes as pt}
						<option value={pt}>{pt.replace('_', ' ')}</option>
					{/each}
				</select>
			</label>
			{#if newPropType === 'select' || newPropType === 'multi_select'}
				<label class="mini-field wide">
					<span>Options</span>
					<input name="options" placeholder="Comma-separated options" />
				</label>
			{:else if newPropType === 'relation'}
				<label class="mini-field wide">
					<span>Target database</span>
					<select name="target_collection_id" required>
						{#each data.allCollections as col (col.id)}
							<option value={col.id}>{col.name}</option>
						{/each}
					</select>
				</label>
			{:else if newPropType === 'rollup'}
				<label class="mini-field">
					<span>Relation</span>
					<select name="relation_property" bind:value={newPropRel} required>
						{#each relationProps as rp (rp.id)}
							<option value={rp.name}>{rp.name}</option>
						{/each}
					</select>
				</label>
				<label class="mini-field">
					<span>Function</span>
					<select name="fn">
						{#each data.rollupFns as fn}
							<option value={fn}>{fn}</option>
						{/each}
					</select>
				</label>
				<label class="mini-field">
					<span>Target property</span>
					<select name="target_property">
						<option value="">(row count)</option>
						{#each rollupTargetProps as tp}
							<option value={tp.name}>{tp.name} ({tp.type})</option>
						{/each}
					</select>
				</label>
			{/if}
			<div class="mini-actions">
				<button class="btn small primary" type="submit">Add property</button>
				<button class="btn small" type="button" onclick={() => (showAddProp = false)}>Cancel</button>
			</div>
		</form>
	{/if}

	{#if data.filters.length}
		<div class="active-chips" aria-label="Active filters">
			{#each data.filters as f, idx (`${idx}-${f.property}-${f.op}`)}
				<a class="chipchip" href={filterUrlWithout(idx)} title="Remove filter">
					{f.property} {f.op.replaceAll('_', ' ')}{#if f.value !== undefined} “{String(f.value)}”{/if} ×
				</a>
			{/each}
		</div>
	{/if}

	{#if data.canEdit && data.bulk && data.layout === 'table'}
		<form id="bulk-form" class="bulk-bar" method="post" action="?/bulk">
			<span class="bulk-count">{pickedCount} selected</span>
			<button class="btn small" type="button" onclick={() => toggleAll(true)}>Select all</button>
			<button class="btn small" type="button" onclick={() => toggleAll(false)}>Clear</button>
			<select name="property" aria-label="Property to change" onchange={(e) => (bulkProp = (e.currentTarget as HTMLSelectElement).value)}>
				{#each data.collection.properties.filter((p) => p.type !== 'title' && p.type !== 'rollup') as p (p.id)}
					<option value={p.name} selected={p.name === bulkProperty?.name}>{p.name}</option>
				{/each}
			</select>
			{#if bulkProperty}
				{#if bulkProperty.type === 'checkbox'}
					<select name="p:{bulkProperty.name}" aria-label={bulkProperty.name}>
						<option value="1">Checked</option>
						<option value="">Unchecked</option>
					</select>
				{:else if bulkProperty.type === 'select'}
					<select name="p:{bulkProperty.name}" aria-label={bulkProperty.name}>
						<option value="">(empty)</option>
						{#each bulkProperty.options ?? [] as opt}<option value={opt}>{opt}</option>{/each}
					</select>
				{:else if bulkProperty.type === 'multi_select'}
					<select name="p:{bulkProperty.name}" multiple size="2" aria-label={bulkProperty.name}>
						{#each bulkProperty.options ?? [] as opt}<option value={opt}>{opt}</option>{/each}
					</select>
				{:else}
					<input
						name="p:{bulkProperty.name}"
						type={bulkProperty.type === 'number' ? 'number' : bulkProperty.type === 'date' ? 'date' : 'text'}
						step={bulkProperty.type === 'number' ? 'any' : undefined}
						placeholder="New value (blank clears)"
						aria-label={bulkProperty.name}
					/>
				{/if}
			{/if}
			{#each pickedIds as id (id)}
				{@const row = rowById.get(id)}
				<input type="hidden" name="row_id" value={id} />
				{#if row}<input type="hidden" name="base:{id}" value={row.updated_at} />{/if}
			{/each}
			<button class="btn small primary" type="submit" disabled={pickedCount === 0}>Apply to {pickedCount}</button>
		</form>
	{/if}

	<!-- MAIN CONTENT BY LAYOUT -->
	{#if data.layout === 'board'}
		{#if !boardProp}
			<p class="notice">Add a <code>select</code> or <code>checkbox</code> property to display rows on a Kanban board.</p>
		{:else}
			<section class="board" aria-label="Kanban board by {boardProp.name}">
				{#each boardLanes.filter((l) => l.key !== EMPTY_GROUP_KEY || l.rows.length > 0 || draggingRowId !== null) as lane (lane.key)}
					<div
						class="lane"
						class:drop-over={dropLaneKey === lane.key}
						ondragover={(e) => {
							if (!data.canEdit) return;
							e.preventDefault();
							dropLaneKey = lane.key;
						}}
						ondragleave={() => {
							if (dropLaneKey === lane.key) dropLaneKey = null;
						}}
						ondrop={(e) => void onLaneDrop(e, lane)}
						role="region"
						aria-label={lane.label}
					>
						<header class="lane-head">
							<div class="lane-title">
								{#if lane.key !== EMPTY_GROUP_KEY}
									<span class="chip hue-{chipHue(lane.label)}">{lane.label}</span>
								{:else}
									<span class="muted">{lane.label}</span>
								{/if}
								<span class="lane-count">{lane.rows.length}</span>
							</div>
							<div class="lane-meta">
								{#if lane.sum !== null && boardSumProp}
									<span class="lane-sum">{boardSumProp.name}: {formatNumber(lane.sum)}</span>
								{/if}
								{#if data.canEdit}
									<a
										class="btn-mini"
										href={urlWith({
											new: '1',
											row: null,
											edit: null,
											preset_prop: boardProp.name,
											preset_val: lane.rawValue
										})}
										title="Add row to {lane.label}"
									>+</a>
								{/if}
							</div>
						</header>

						<div class="lane-cards">
							{#each lane.rows as r (r.id)}
								<article
									class="bcard"
									draggable={data.canEdit}
									ondragstart={(e) => onCardDragStart(e, r.id)}
									ondragend={() => ((draggingRowId = null), (dropLaneKey = null))}
								>
									<a class="bcard-title" href={peekHref(r.id)}>
										{rowTitle(r)}
										{#if r.has_content}<span class="note-dot" title="Has Markdown note" aria-label="Has note">≡</span>{/if}
									</a>
									<div class="bcard-props">
										{#each visibleProps.filter((p) => p.type !== 'title' && p.name !== boardProp.name).slice(0, 3) as p (p.id)}
											{@const val = r.values[p.name]}
											{#if p.type === 'relation' && r.resolved_relations?.[p.name]?.length}
												<div class="bcard-kv">
													<span class="k">{p.name}</span>
													<span class="v rel-list">
														{#each r.resolved_relations[p.name] as rel (rel.id)}
															<a class="rel-pill" href="/databases/{rel.collection_id}?row={rel.id}">{rel.title}</a>
														{/each}
													</span>
												</div>
											{:else if val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0)}
												<div class="bcard-kv">
													<span class="k">{p.name}</span>
													<span class="v">
														{#if p.type === 'select'}
															<span class="chip hue-{chipHue(String(val))}">{String(val)}</span>
														{:else if p.type === 'multi_select' && Array.isArray(val)}
															{#each val as item}<span class="chip hue-{chipHue(String(item))}">{String(item)}</span>{/each}
														{:else if p.type === 'rollup'}
															<span class="rollup-val">∑ {formatCellPreview(val, p.type)}</span>
														{:else}
															{formatCellPreview(val, p.type)}
														{/if}
													</span>
												</div>
											{/if}
										{/each}
									</div>
									{#if data.canEdit && boardLanes.length > 1}
										<div class="bcard-move">
											<select
												aria-label="Move {rowTitle(r)} to lane"
												value={lane.key}
												onchange={(e) => {
													const chosen = boardLanes.find((l) => l.key === (e.currentTarget as HTMLSelectElement).value);
													if (chosen) void patchCellValue(r, boardProp.name, chosen.rawValue);
												}}
											>
												{#each boardLanes as target (target.key)}
													<option value={target.key}>{target.label}</option>
												{/each}
											</select>
										</div>
									{/if}
								</article>
							{/each}
						</div>
					</div>
				{/each}
			</section>
		{/if}
	{:else if data.layout === 'gallery'}
		{#if data.rows.length}
			<section class="gallery" aria-label="Gallery view">
				{#each data.rows as r (r.id)}
					{@const accent = galleryAccentHue(r)}
					<div class="gcard">
						<div class="gcard-band {accent !== null ? `hue-${accent}` : ''}"></div>
						<div class="gcard-body">
							<a class="gcard-title" href={peekHref(r.id)}>
								{rowTitle(r)}
								{#if r.has_content}<span class="note-dot" title="Has Markdown note" aria-label="Has note">≡</span>{/if}
							</a>
							<dl class="gcard-props">
								{#each visibleProps.filter((p) => p.type !== 'title').slice(0, 5) as p (p.id)}
									{@const val = r.values[p.name]}
									{#if p.type === 'relation' && r.resolved_relations?.[p.name]?.length}
										<dt>{p.name}</dt>
										<dd class="rel-list">
											{#each r.resolved_relations[p.name] as rel (rel.id)}
												<a class="rel-pill" href="/databases/{rel.collection_id}?row={rel.id}">{rel.title}</a>
											{/each}
										</dd>
									{:else if val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0)}
										<dt>{p.name}</dt>
										<dd>
											{#if p.type === 'select'}
												<span class="chip hue-{chipHue(String(val))}">{String(val)}</span>
											{:else if p.type === 'multi_select' && Array.isArray(val)}
												<span class="chips">{#each val as item}<span class="chip hue-{chipHue(String(item))}">{String(item)}</span>{/each}</span>
											{:else if p.type === 'rollup'}
												<span class="rollup-val">∑ {formatCellPreview(val, p.type)}</span>
											{:else}
												{formatCellPreview(val, p.type)}
											{/if}
										</dd>
									{/if}
								{/each}
							</dl>
						</div>
					</div>
				{/each}
			</section>
		{:else}
			<p class="notice">No rows match.</p>
		{/if}
	{:else}
		<!-- TABLE VIEW -->
		{#if data.rows.length || (data.groups && data.groups.length)}
			{#if aggSummaries.length}
				<p class="agg-bar muted" role="status">{aggSummaries.join(' · ')}</p>
			{/if}
			<div class="table-wrap">
				<table>
					<thead>
						<tr>
							{#if data.canEdit && data.bulk}
								<th class="pick-col">
									<input type="checkbox" aria-label="Select all visible rows" checked={allPicked} onchange={(e) => toggleAll((e.currentTarget as HTMLInputElement).checked)} />
								</th>
							{/if}
							{#each visibleProps as prop (prop.id)}
								{@const activeSort = data.sorts.find((s) => s.property === prop.name)}
								<th>
									<a href={sortHref(prop.name)} class="th-sort">
										<span>{prop.name}</span>
										{#if prop.type === 'rollup'}<small class="type-tag">∑</small>{/if}
										{#if activeSort}<span class="sort-dir">{activeSort.direction === 'asc' ? '↑' : '↓'}</span>{/if}
									</a>
								</th>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each sections as sec (sec.key)}
							{#if data.groups && groupProp}
								<tr class="group-row">
									<td colspan={visibleProps.length + (data.canEdit && data.bulk ? 1 : 0)}>
										<a class="group-toggle" href={collapseHref(sec.key)} aria-expanded={!sec.collapsed}>
											<span class="caret" aria-hidden="true">{sec.collapsed ? '▸' : '▾'}</span>
											<span class="group-label">{sec.label}</span>
											<span class="group-count">{sec.count}</span>
										</a>
									</td>
								</tr>
							{/if}
							{#each sec.rows as r (r.id)}
								<tr class:picked={!!selected[r.id]}>
									{#if data.canEdit && data.bulk}
										<td class="pick-col">
											<input type="checkbox" aria-label="Select {rowTitle(r)}" checked={!!selected[r.id]} onchange={(e) => toggleOne(r.id, (e.currentTarget as HTMLInputElement).checked)} />
										</td>
									{/if}
									{#each visibleProps as prop (prop.id)}
										{@const val = r.values[prop.name]}
										{@const isInline = inlineCell?.rowId === r.id && inlineCell?.propName === prop.name}
										<td
											class:num={prop.type === 'number' || prop.type === 'rollup'}
											ondblclick={() => startInlineEdit(r, prop)}
										>
											{#if prop.type === 'title'}
												<a class="row-title-link" href={peekHref(r.id)}>
													<span>{rowTitle(r)}</span>
													{#if r.has_content}<span class="note-dot" title="Has Markdown note" aria-label="Has note">≡</span>{/if}
												</a>
											{:else if prop.type === 'checkbox'}
												{#if data.canEdit && !data.bulk}
													<input
														type="checkbox"
														aria-label={prop.name}
														checked={!!val}
														onchange={(e) => void patchCellValue(r, prop.name, (e.currentTarget as HTMLInputElement).checked)}
													/>
												{:else}
													{val ? '✓' : '—'}
												{/if}
											{:else if prop.type === 'select'}
												{#if data.canEdit && !data.bulk}
													<select
														class="inline-select {val ? `hue-${chipHue(String(val))}` : ''}"
														aria-label={prop.name}
														value={typeof val === 'string' ? val : ''}
														onchange={(e) => void patchCellValue(r, prop.name, (e.currentTarget as HTMLSelectElement).value)}
													>
														<option value="">—</option>
														{#each prop.options ?? [] as opt}
															<option value={opt}>{opt}</option>
														{/each}
													</select>
												{:else if val}
													<span class="chip hue-{chipHue(String(val))}">{String(val)}</span>
												{/if}
											{:else if prop.type === 'multi_select' && Array.isArray(val)}
												<span class="chips">
													{#each val as item}<span class="chip hue-{chipHue(String(item))}">{String(item)}</span>{/each}
												</span>
											{:else if prop.type === 'relation'}
												{@const rels = (r.resolved_relations?.[prop.name] ?? []) as ResolvedRelation[]}
												<span class="rel-list">
													{#each rels as rel (rel.id)}
														<a class="rel-pill" href="/databases/{rel.collection_id}?row={rel.id}">{rel.title}</a>
													{/each}
												</span>
											{:else if prop.type === 'rollup'}
												<span class="rollup-val">{formatCellPreview(val, prop.type)}</span>
											{:else if isInline && inlineCell}
												<!-- svelte-ignore a11y_autofocus -- focus stays in the inline cell the user clicked -->
												<input
													class="inline-input"
													autofocus
													type={prop.type === 'number' ? 'number' : prop.type === 'date' ? 'date' : 'text'}
													step={prop.type === 'number' ? 'any' : undefined}
													bind:value={inlineCell.value}
													onblur={() => void commitInlineEdit()}
													onkeydown={(e) => {
														if (e.key === 'Enter') {
															e.preventDefault();
															void commitInlineEdit();
														} else if (e.key === 'Escape') {
															inlineCell = null;
														}
													}}
												/>
											{:else if prop.type === 'url' && typeof val === 'string' && val}
												<span class="cell-wrap">
													<a href={val} target="_blank" rel="noopener noreferrer">{val}</a>
													{#if data.canEdit && !data.bulk}
														<button class="cell-edit-btn" type="button" onclick={() => startInlineEdit(r, prop)} aria-label="Edit {prop.name}">✎</button>
													{/if}
												</span>
											{:else if prop.type === 'email' && typeof val === 'string' && val}
												<span class="cell-wrap">
													<a href="mailto:{val}">{val}</a>
													{#if data.canEdit && !data.bulk}
														<button class="cell-edit-btn" type="button" onclick={() => startInlineEdit(r, prop)} aria-label="Edit {prop.name}">✎</button>
													{/if}
												</span>
											{:else}
												<span class="cell-wrap">
													<span>{formatCellPreview(val, prop.type)}</span>
													{#if data.canEdit && !data.bulk}
														<button class="cell-edit-btn" type="button" onclick={() => startInlineEdit(r, prop)} aria-label="Edit {prop.name}">✎</button>
													{/if}
												</span>
											{/if}
										</td>
									{/each}
								</tr>
							{/each}
						{/each}
					</tbody>
					<tfoot>
						<tr class="agg-footer">
							{#if data.canEdit && data.bulk}<td></td>{/if}
							{#each visibleProps as prop (prop.id)}
								{@const currentFn = data.activeAggregates[prop.name] ?? 'none'}
								{@const computed = data.aggregates?.[prop.name]}
								<td class:num={prop.type === 'number' || prop.type === 'rollup'}>
									<div class="foot-cell">
										{#if computed && computed.value !== null}
											<span class="foot-val">{formatAgg(computed)}</span>
										{/if}
										<select
											class="agg-select"
											aria-label="Aggregate {prop.name}"
											value={currentFn}
											onchange={(e) => setAggregate(prop.name, (e.currentTarget as HTMLSelectElement).value)}
										>
											<option value="none">Calculate…</option>
											{#each data.aggregateFns.filter((fn) => aggregateAllowedFor(fn, prop.type)) as fn}
												<option value={fn}>{fn.replace('_', ' ')}</option>
											{/each}
										</select>
									</div>
								</td>
							{/each}
						</tr>
					</tfoot>
				</table>
			</div>

			<!-- Mobile cards below 640px -->
			<ul class="cards" aria-label="Rows">
				{#each sections as sec (sec.key)}
					{#if data.groups && groupProp}
						<li class="group-card">
							<a class="group-toggle" href={collapseHref(sec.key)} aria-expanded={!sec.collapsed}>
								<span class="caret" aria-hidden="true">{sec.collapsed ? '▸' : '▾'}</span>
								<span class="group-label">{sec.label}</span>
								<span class="group-count">{sec.count}</span>
							</a>
						</li>
					{/if}
					{#each sec.rows as r (r.id)}
						<li class="card" class:picked={!!selected[r.id]}>
							<div class="card-head">
								{#if data.canEdit && data.bulk}
									<input type="checkbox" aria-label="Select {rowTitle(r)}" checked={!!selected[r.id]} onchange={(e) => toggleOne(r.id, (e.currentTarget as HTMLInputElement).checked)} />
								{/if}
								<a class="card-title" href={peekHref(r.id)}>
									{rowTitle(r)}
									{#if r.has_content}<span class="note-dot">≡</span>{/if}
								</a>
							</div>
							<dl>
								{#each visibleProps.filter((p) => p.type !== 'title') as prop (prop.id)}
									{@const val = r.values[prop.name]}
									{#if prop.type === 'relation' && r.resolved_relations?.[prop.name]?.length}
										<dt>{prop.name}</dt>
										<dd class="rel-list">
											{#each r.resolved_relations[prop.name] as rel (rel.id)}
												<a class="rel-pill" href="/databases/{rel.collection_id}?row={rel.id}">{rel.title}</a>
											{/each}
										</dd>
									{:else if val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0)}
										<dt>{prop.name}</dt>
										<dd>
											{#if prop.type === 'select'}
												<span class="chip hue-{chipHue(String(val))}">{String(val)}</span>
											{:else if prop.type === 'multi_select' && Array.isArray(val)}
												<span class="chips">{#each val as item}<span class="chip hue-{chipHue(String(item))}">{String(item)}</span>{/each}</span>
											{:else}
												{formatCellPreview(val, prop.type)}
											{/if}
										</dd>
									{/if}
								{/each}
							</dl>
						</li>
					{/each}
				{/each}
			</ul>

			{#if !data.q && data.total > data.rows.length}
				<p class="pager">
					<span>Showing {data.offset + 1}–{Math.min(data.offset + data.limit, data.total)} of {data.total}</span>
					{#if data.offset > 0}<a class="btn small" href={urlWith({ offset: String(Math.max(0, data.offset - data.limit)) })}>Prev</a>{/if}
					{#if data.offset + data.limit < data.total}<a class="btn small" href={urlWith({ offset: String(data.offset + data.limit) })}>Next</a>{/if}
				</p>
			{/if}
		{:else}
			<p class="notice">No rows match.</p>
		{/if}
	{/if}
</article>

<!-- ROW SIDE-PEEK DRAWER -->
{#if peekOpen}
	<div class="peek-layer" role="presentation" onclick={() => goto(closePeekHref())}>
		<!-- svelte-ignore a11y_click_events_have_key_events -- stops propagation to backdrop -->
		<div
			class="peek"
			role="dialog"
			aria-modal="true"
			aria-label={data.creating ? 'New row' : data.peek ? rowTitle(data.peek.row) : 'Row details'}
			tabindex="-1"
			onclick={(e) => e.stopPropagation()}
		>
			<header class="peek-head">
				<div>
					<p class="eyebrow">{data.collection.name}</p>
					<h2>{data.creating ? 'New row' : data.peek ? rowTitle(data.peek.row) : 'Row'}</h2>
				</div>
				<a class="btn small" href={closePeekHref()}>Close</a>
			</header>

			<div class="peek-body">
				{#if data.canEdit}
					<form method="post" action="?/save" class="peek-form">
						{#if data.peek}
							<input type="hidden" name="row_id" value={data.peek.row.id} />
							<input type="hidden" name="base_updated_at" value={data.peek.row.updated_at} />
						{/if}

						<div class="peek-props">
							{#each data.collection.properties as prop (prop.id)}
								{@const val = peekDefaultVal(prop)}
								<div class="peek-field">
									<label for="f-{prop.name}">{prop.name} <small class="muted">{prop.type.replace('_', ' ')}</small></label>
									{#if prop.type === 'rollup'}
										<div class="rollup-ro">∑ {formatCellPreview(val, prop.type) || '—'}</div>
									{:else if prop.type === 'relation' && prop.config && 'target_collection_id' in prop.config}
										{@const targetId = prop.config.target_collection_id}
										{@const targets = data.relationTargets[targetId] ?? []}
										{@const chosen = Array.isArray(val) ? new Set(val.map(String)) : new Set()}
										<div class="rel-picker" aria-label="{prop.name} relations to {colTitle(targetId)}">
											{#if targets.length}
												{#each targets as tgt (tgt.id)}
													<label class="rel-opt">
														<input type="checkbox" name="p:{prop.name}" value={tgt.id} checked={chosen.has(tgt.id)} />
														<span>{tgt.title}</span>
													</label>
												{/each}
											{:else}
												<span class="muted">No rows in {colTitle(targetId)} yet.</span>
											{/if}
										</div>
									{:else if prop.type === 'checkbox'}
										<label class="check-opt">
											<input id="f-{prop.name}" type="checkbox" name="p:{prop.name}" value="1" checked={Boolean(val)} />
											<span>Checked</span>
										</label>
									{:else if prop.type === 'select'}
										<select id="f-{prop.name}" name="p:{prop.name}">
											<option value="">(empty)</option>
											{#each prop.options ?? [] as opt}
												<option value={opt} selected={val === opt}>{opt}</option>
											{/each}
										</select>
									{:else if prop.type === 'multi_select'}
										<div class="ms-picker">
											{#each prop.options ?? [] as opt}
												<label class="rel-opt">
													<input type="checkbox" name="p:{prop.name}" value={opt} checked={Array.isArray(val) && val.includes(opt)} />
													<span class="chip hue-{chipHue(opt)}">{opt}</span>
												</label>
											{/each}
										</div>
									{:else}
										<input
											id="f-{prop.name}"
											name="p:{prop.name}"
											type={prop.type === 'number' ? 'number' : prop.type === 'date' ? 'date' : prop.type === 'url' ? 'url' : prop.type === 'email' ? 'email' : 'text'}
											step={prop.type === 'number' ? 'any' : undefined}
											value={val === null || val === undefined ? '' : String(val)}
											required={prop.type === 'title'}
										/>
									{/if}
								</div>
							{/each}
						</div>

						<section class="peek-note">
							<div class="note-tabs">
								<span>Row note <small class="muted">(Markdown)</small></span>
								<div class="note-tab-btns">
									<button type="button" class="btn-mini" class:active={noteTab === 'write'} onclick={() => (noteTab = 'write')}>Write</button>
									<button type="button" class="btn-mini" class:active={noteTab === 'preview'} onclick={() => (noteTab = 'preview')}>Preview</button>
								</div>
							</div>
							<textarea
								name="content"
								rows="8"
								hidden={noteTab !== 'write'}
								bind:value={noteDraft}
								placeholder="Rich Markdown notes, [[wikilinks]], lists, code blocks…"
							></textarea>
							{#if noteTab === 'preview'}
								<div class="note-preview md">
									{#if data.peek?.renderedContent && noteDraft === (data.peek.row.content ?? '')}
										{@html data.peek.renderedContent}
									{:else if noteDraft.trim()}
										<pre class="note-raw">{noteDraft}</pre>
										<p class="muted">Save changes to render updated Markdown and [[wikilinks]].</p>
									{:else}
										<p class="muted">No note yet.</p>
									{/if}
								</div>
							{/if}
						</section>

						<div class="peek-actions">
							<button class="btn primary" type="submit">{data.creating ? 'Create row' : 'Save changes'}</button>
							<a class="btn" href={closePeekHref()}>Cancel</a>
						</div>
					</form>
					{#if data.peek}
						<form method="post" action="?/delete" class="peek-delete">
							<input type="hidden" name="row_id" value={data.peek.row.id} />
							<button class="btn danger" type="submit">Delete row</button>
						</form>
					{/if}
				{:else if data.peek}
					<!-- Read-only side peek -->
					<dl class="peek-ro-props">
						{#each data.collection.properties as prop (prop.id)}
							{@const val = data.peek.row.values[prop.name]}
							<dt>{prop.name}</dt>
							<dd>
								{#if prop.type === 'relation' && data.peek.row.resolved_relations?.[prop.name]?.length}
									<span class="rel-list">
										{#each data.peek.row.resolved_relations[prop.name] as rel (rel.id)}
											<a class="rel-pill" href="/databases/{rel.collection_id}?row={rel.id}">{rel.title}</a>
										{/each}
									</span>
								{:else if prop.type === 'select' && val}
									<span class="chip hue-{chipHue(String(val))}">{String(val)}</span>
								{:else if prop.type === 'multi_select' && Array.isArray(val)}
									<span class="chips">{#each val as item}<span class="chip hue-{chipHue(String(item))}">{String(item)}</span>{/each}</span>
								{:else if prop.type === 'rollup'}
									<span class="rollup-val">∑ {formatCellPreview(val, prop.type) || '—'}</span>
								{:else}
									{formatCellPreview(val, prop.type) || '—'}
								{/if}
							</dd>
						{/each}
					</dl>
					{#if data.peek.renderedContent}
						<section class="peek-note-ro">
							<h3>Note</h3>
							<div class="md">{@html data.peek.renderedContent}</div>
						</section>
					{/if}
				{/if}

				{#if data.peek?.backlinks.length}
					<section class="peek-section">
						<h3>Referenced by <span class="muted">{data.peek.backlinks.length}</span></h3>
						<ul class="peek-bl">
							{#each data.peek.backlinks as bl (`${bl.collection_id}-${bl.row_id}-${bl.property_name}`)}
								<li>
									<a href="/databases/{bl.collection_id}?row={bl.row_id}">{bl.title}</a>
									<span class="muted">{bl.collection_name} · {bl.property_name}</span>
								</li>
							{/each}
						</ul>
					</section>
				{/if}

				{#if data.peek?.revisions.length}
					<details class="peek-section peek-history">
						<summary>Revision history ({data.peek.revisions.length})</summary>
						<ul class="rev-list">
							{#each data.peek.revisions as rev (String(rev.id ?? rev.at))}
								<li>
									<span class="rev-time">{String(rev.at ?? '').slice(0, 16).replace('T', ' ')}</span>
									<span class="rev-act">{String(rev.action ?? '')}</span>
									<span class="muted">by {String(rev.actor ?? 'unknown')}</span>
								</li>
							{/each}
						</ul>
					</details>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	.database { max-width: 100%; }
	.db-header { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: 0.75rem; }
	.eyebrow { margin: 0; font: 700 0.72rem var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); display: flex; align-items: center; gap: 0.4rem; }
	.count-pill { font-weight: 400; text-transform: none; }
	.db-header h1 { margin: 0.15rem 0 0; display: flex; align-items: center; gap: 0.45rem; }
	.db-ico { font-size: 0.9em; }
	.db-head-actions { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; }

	.notice { padding: 0.55rem 0.8rem; border-left: 3px solid var(--accent); background: var(--panel); margin-bottom: 0.75rem; display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
	.notice.bad { border-left-color: var(--danger); }
	.inline-form { display: inline-flex; align-items: center; }

	/* Views strip */
	.views-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; border-bottom: 1px solid var(--border); padding-bottom: 0.45rem; margin-bottom: 0.65rem; }
	.tab { display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.28rem 0.65rem; border-radius: 6px; font: 0.8rem var(--mono); color: var(--muted); text-decoration: none; border: 1px solid transparent; }
	.tab:hover { color: var(--fg); background: var(--panel); text-decoration: none; }
	.tab.active { color: var(--fg); background: var(--panel); border-color: var(--border); font-weight: 700; }
	.tab-glyph { font-size: 0.75rem; opacity: 0.8; }
	.tab-action { background: none; border: 0; font: 0.76rem var(--mono); color: var(--muted); cursor: pointer; padding: 0.28rem 0.5rem; border-radius: 6px; }
	.tab-action:hover { color: var(--accent); background: var(--panel); }
	.tab-action.danger:hover { color: var(--danger); }

	/* Single-row toolbar */
	.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin-bottom: 0.65rem; }
	.layout-switch { display: inline-flex; background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 2px; gap: 2px; }
	.seg { padding: 0.2rem 0.55rem; border-radius: 6px; font: 0.76rem var(--mono); color: var(--muted); text-decoration: none; }
	.seg:hover { color: var(--fg); text-decoration: none; }
	.seg.active { background: var(--fg); color: var(--bg); font-weight: 700; }

	.quick-search { flex: 1 1 11rem; max-width: 18rem; min-width: 8rem; }
	.quick-search input { width: 100%; min-height: 32px; padding: 0.25rem 0.6rem; border: 1px solid var(--border); border-radius: 7px; background: var(--panel); color: var(--fg); font: 0.85rem var(--sans); }
	.tool-buttons { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; }
	.inline-select-wrap select { min-height: 32px; padding: 0.2rem 0.5rem; border: 1px solid var(--border); border-radius: 7px; background: var(--panel); color: var(--fg); font: 0.78rem var(--mono); }
	.badge-n { display: inline-grid; place-items: center; min-width: 1.15em; padding: 0 0.3em; border-radius: 999px; background: color-mix(in srgb, var(--accent) 22%, transparent); color: var(--accent); font-size: 0.72rem; }
	.btn.active { border-color: var(--accent); color: var(--accent); }
	.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }

	.popover-anchor { position: relative; }
	.cols-popover { position: absolute; right: 0; top: calc(100% + 4px); z-index: 25; min-width: 13rem; max-height: 20rem; overflow-y: auto; padding: 0.5rem; background: var(--panel); border: 1px solid var(--border); border-radius: 9px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28); display: grid; gap: 0.25rem; }
	.col-opt { display: flex; align-items: center; gap: 0.45rem; font: 0.8rem var(--mono); padding: 0.2rem 0.3rem; border-radius: 5px; cursor: pointer; }
	.col-opt:hover { background: var(--bg); }
	.col-opt small { margin-left: auto; font-size: 0.68rem; }

	.popover-panel, .filter-panel { padding: 0.65rem 0.8rem; border: 1px solid var(--border); border-radius: 9px; background: var(--panel); margin-bottom: 0.75rem; display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: flex-end; }
	.popover-panel input, .filter-panel input, .filter-panel select, .popover-panel select { min-height: 32px; padding: 0.25rem 0.5rem; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--fg); font: inherit; }
	.filter-panel { flex-direction: column; align-items: stretch; }
	.frow { display: grid; grid-template-columns: 1fr 0.8fr 1fr; gap: 0.4rem; }
	.factions { display: flex; gap: 0.4rem; }
	.mini-field { display: flex; flex-direction: column; gap: 0.2rem; min-width: 8rem; }
	.mini-field.wide { min-width: 13rem; flex: 1; }
	.mini-field > span { font: 700 0.68rem var(--mono); text-transform: uppercase; color: var(--muted); }
	.mini-actions { display: flex; gap: 0.35rem; }

	.active-chips { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-bottom: 0.65rem; }
	.active-chips .chipchip { text-decoration: none; }

	/* Table */
	.agg-bar { margin: 0 0 0.45rem; font: 0.78rem var(--mono); }
	.table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; background: var(--panel); }
	table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
	th, td { padding: 0.45rem 0.65rem; text-align: left; border-bottom: 1px solid var(--border); vertical-align: middle; }
	thead th { background: var(--bg); font: 700 0.72rem var(--mono); text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); white-space: nowrap; }
	.th-sort { display: inline-flex; align-items: center; gap: 0.3rem; color: inherit; text-decoration: none; }
	.th-sort:hover { color: var(--fg); text-decoration: none; }
	.type-tag { opacity: 0.75; }
	.sort-dir { color: var(--accent); }
	tbody tr:hover { background: color-mix(in srgb, var(--accent) 4%, transparent); }
	tbody tr.picked { background: color-mix(in srgb, var(--accent) 10%, transparent); }
	td.num { text-align: right; font: 0.84rem var(--mono); font-variant-numeric: tabular-nums; }
	.pick-col { width: 2.2rem; text-align: center; }

	.row-title-link { display: inline-flex; align-items: center; gap: 0.4rem; font-weight: 600; color: var(--fg); }
	.row-title-link:hover { color: var(--link); }
	.note-dot { display: inline-grid; place-items: center; font: 700 0.72rem var(--mono); color: var(--muted); border: 1px solid var(--border); border-radius: 4px; padding: 0 0.25rem; line-height: 1.2; }

	.chips, .rel-list { display: inline-flex; flex-wrap: wrap; gap: 0.25rem; }
	.rel-pill { display: inline-flex; align-items: center; padding: 0.06rem 0.45rem; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--link) 40%, var(--border)); background: color-mix(in srgb, var(--link) 10%, var(--bg)); color: var(--link); font: 0.76rem var(--mono); text-decoration: none; max-width: 14rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.rel-pill:hover { border-color: var(--link); text-decoration: none; }
	.rollup-val { font: 0.82rem var(--mono); color: var(--accent); font-variant-numeric: tabular-nums; }

	.inline-select { font: 0.74rem var(--mono); padding: 0.1rem 0.45rem; border-radius: 999px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); max-width: 11rem; cursor: pointer; }
	.inline-select[class*='hue-'] { color: var(--hue); background: color-mix(in srgb, var(--hue) 14%, var(--bg)); border-color: color-mix(in srgb, var(--hue) 38%, var(--border)); }
	.inline-select.hue-0 { --hue: var(--h0); }
	.inline-select.hue-1 { --hue: var(--h1); }
	.inline-select.hue-2 { --hue: var(--h2); }
	.inline-select.hue-3 { --hue: var(--h3); }
	.inline-select.hue-4 { --hue: var(--h4); }
	.inline-select.hue-5 { --hue: var(--h5); }
	.inline-select.hue-6 { --hue: var(--h6); }
	.inline-select.hue-7 { --hue: var(--h7); }

	.cell-wrap { display: inline-flex; align-items: center; gap: 0.35rem; max-width: 100%; }
	.cell-edit-btn { opacity: 0; border: 0; background: none; color: var(--muted); cursor: pointer; font-size: 0.78rem; padding: 0 0.2rem; }
	td:hover .cell-edit-btn, .cell-edit-btn:focus-visible { opacity: 1; }
	.inline-input { width: 100%; min-width: 6rem; padding: 0.18rem 0.4rem; border: 1px solid var(--accent); border-radius: 5px; background: var(--bg); color: var(--fg); font: inherit; }

	.group-row td { background: color-mix(in srgb, var(--panel) 70%, var(--bg)); font-weight: 700; }
	.group-toggle { display: inline-flex; align-items: center; gap: 0.45rem; color: var(--fg); text-decoration: none; }
	.group-count { font: 0.72rem var(--mono); color: var(--muted); }

	tfoot .agg-footer td { background: var(--bg); border-bottom: 0; border-top: 1px solid var(--border); padding: 0.35rem 0.5rem; }
	.foot-cell { display: flex; flex-direction: column; gap: 0.15rem; align-items: flex-start; }
	td.num .foot-cell { align-items: flex-end; }
	.foot-val { font: 700 0.76rem var(--mono); color: var(--fg); }
	.agg-select { border: 0; background: transparent; color: var(--muted); font: 0.72rem var(--mono); padding: 0.1rem 0; cursor: pointer; }
	.agg-select:hover { color: var(--accent); }

	/* Kanban Board */
	.board { display: flex; gap: 0.75rem; overflow-x: auto; padding-bottom: 0.8rem; align-items: flex-start; }
	.lane { flex: 1 1 15.5rem; min-width: 15.2rem; max-width: 24rem; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 0.55rem; display: flex; flex-direction: column; gap: 0.5rem; min-height: 12rem; transition: border-color 120ms ease-out; }
	.lane.drop-over { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 6%, var(--panel)); }
	.lane-head { display: flex; align-items: center; justify-content: space-between; gap: 0.4rem; padding: 0.15rem 0.2rem; }
	.lane-title { display: flex; align-items: center; gap: 0.4rem; min-width: 0; }
	.lane-count { font: 0.72rem var(--mono); color: var(--muted); }
	.lane-meta { display: flex; align-items: center; gap: 0.35rem; }
	.lane-sum { font: 0.7rem var(--mono); color: var(--muted); }
	.btn-mini { display: inline-grid; place-items: center; padding: 0.08rem 0.4rem; border: 1px solid var(--border); border-radius: 5px; background: var(--bg); color: var(--fg); font: 0.74rem var(--mono); text-decoration: none; cursor: pointer; }
	.btn-mini.active, .btn-mini:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
	.lane-cards { display: flex; flex-direction: column; gap: 0.45rem; }
	.bcard { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 0.55rem 0.65rem; display: flex; flex-direction: column; gap: 0.4rem; cursor: grab; }
	.bcard:hover { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
	.bcard-title { font-weight: 600; color: var(--fg); display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; text-decoration: none; }
	.bcard-title:hover { color: var(--link); }
	.bcard-props { display: grid; gap: 0.22rem; font-size: 0.78rem; }
	.bcard-kv { display: flex; align-items: baseline; justify-content: space-between; gap: 0.4rem; }
	.bcard-kv .k { color: var(--muted); font: 0.68rem var(--mono); }
	.bcard-kv .v { text-align: right; display: inline-flex; flex-wrap: wrap; gap: 0.2rem; justify-content: flex-end; }
	.bcard-move select { width: 100%; font: 0.7rem var(--mono); color: var(--muted); background: var(--panel); border: 1px solid var(--border); border-radius: 5px; padding: 0.12rem 0.3rem; }

	/* Gallery */
	.gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(15.5rem, 1fr)); gap: 0.75rem; }
	.gcard { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); overflow: hidden; display: flex; flex-direction: column; }
	.gcard:hover { border-color: var(--accent); }
	.gcard-band { height: 6px; background: var(--border); }
	.gcard-band.hue-0 { background: var(--h0); }
	.gcard-band.hue-1 { background: var(--h1); }
	.gcard-band.hue-2 { background: var(--h2); }
	.gcard-band.hue-3 { background: var(--h3); }
	.gcard-band.hue-4 { background: var(--h4); }
	.gcard-band.hue-5 { background: var(--h5); }
	.gcard-band.hue-6 { background: var(--h6); }
	.gcard-band.hue-7 { background: var(--h7); }
	.gcard-body { padding: 0.7rem 0.8rem; display: flex; flex-direction: column; gap: 0.5rem; }
	.gcard-title { font-weight: 700; font-size: 1rem; color: var(--fg); display: flex; align-items: center; justify-content: space-between; gap: 0.4rem; }
	.gcard-props { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 0.65rem; font-size: 0.8rem; }
	.gcard-props dt { color: var(--muted); font: 0.72rem var(--mono); }
	.gcard-props dd { margin: 0; overflow-wrap: anywhere; }

	/* Bulk bar */
	.bulk-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; padding: 0.55rem 0.75rem; border: 1px solid var(--accent); border-radius: 8px; background: var(--panel); margin-bottom: 0.75rem; }
	.bulk-count { font: 700 0.78rem var(--mono); margin-right: 0.25rem; }
	.bulk-bar select, .bulk-bar input { min-height: 30px; padding: 0.2rem 0.45rem; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--fg); }

	/* Pager & mobile cards */
	.pager { display: flex; align-items: center; gap: 0.5rem; font: 0.8rem var(--mono); color: var(--muted); margin-top: 0.8rem; }
	.cards { display: none; list-style: none; margin: 0; padding: 0; gap: 0.6rem; }
	.card { border: 1px solid var(--border); border-radius: 10px; background: var(--panel); padding: 0.7rem 0.85rem; }
	.card-head { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.45rem; }
	.card-title { font-weight: 700; color: var(--fg); display: inline-flex; align-items: center; gap: 0.35rem; }
	.card dl { margin: 0; display: grid; grid-template-columns: minmax(5rem, auto) 1fr; gap: 0.2rem 0.7rem; font-size: 0.84rem; }
	.card dt { color: var(--muted); font: 0.72rem var(--mono); }
	.card dd { margin: 0; overflow-wrap: anywhere; }
	.group-card { padding: 0.3rem 0.2rem; font-weight: 700; }

	/* Side-peek Drawer */
	.peek-layer { position: fixed; inset: 0; z-index: 60; background: rgba(0, 0, 0, 0.45); display: flex; justify-content: flex-end; }
	.peek { width: min(600px, 95vw); height: 100%; background: var(--bg); border-left: 1px solid var(--border); display: flex; flex-direction: column; overflow: hidden; box-shadow: -12px 0 36px rgba(0, 0, 0, 0.35); }
	.peek-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; padding: 1rem 1.2rem; border-bottom: 1px solid var(--border); background: var(--panel); }
	.peek-head h2 { margin: 0.2rem 0 0; font-size: 1.25rem; }
	.peek-body { flex: 1; overflow-y: auto; padding: 1rem 1.2rem 2rem; display: flex; flex-direction: column; gap: 1.1rem; }
	.peek-form { display: flex; flex-direction: column; gap: 1rem; }
	.peek-props { display: grid; gap: 0.7rem; }
	.peek-field { display: flex; flex-direction: column; gap: 0.25rem; }
	.peek-field > label { font: 700 0.74rem var(--mono); text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
	.peek-field > label small { font-weight: 400; text-transform: none; }
	.peek-field input[type='text'], .peek-field input[type='number'], .peek-field input[type='date'], .peek-field input[type='url'], .peek-field input[type='email'], .peek-field select { min-height: 36px; padding: 0.35rem 0.6rem; border: 1px solid var(--border); border-radius: 7px; background: var(--panel); color: var(--fg); font: inherit; }
	.rollup-ro { padding: 0.4rem 0.6rem; border: 1px dashed var(--border); border-radius: 7px; font: 0.86rem var(--mono); color: var(--accent); background: var(--panel); }
	.rel-picker, .ms-picker { display: flex; flex-wrap: wrap; gap: 0.35rem; max-height: 9.5rem; overflow-y: auto; padding: 0.45rem; border: 1px solid var(--border); border-radius: 7px; background: var(--panel); }
	.rel-opt, .check-opt { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.85rem; padding: 0.15rem 0.35rem; border-radius: 5px; background: var(--bg); border: 1px solid var(--border); cursor: pointer; }

	.peek-note { display: flex; flex-direction: column; gap: 0.4rem; }
	.note-tabs { display: flex; align-items: center; justify-content: space-between; font: 700 0.74rem var(--mono); text-transform: uppercase; color: var(--muted); }
	.note-tab-btns { display: flex; gap: 0.25rem; }
	.peek-note textarea { width: 100%; padding: 0.6rem; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); color: var(--fg); font: 0.9rem/1.55 var(--mono); resize: vertical; }
	.note-preview { border: 1px solid var(--border); border-radius: 8px; background: var(--panel); padding: 0.75rem 0.9rem; min-height: 6rem; }
	.note-raw { white-space: pre-wrap; margin: 0 0 0.5rem; font-size: 0.84rem; }
	.peek-actions { display: flex; gap: 0.5rem; }
	.peek-delete { margin-top: -0.4rem; }

	.peek-ro-props { display: grid; grid-template-columns: minmax(7rem, auto) 1fr; gap: 0.45rem 1rem; margin: 0; padding: 0.8rem; border: 1px solid var(--border); border-radius: 9px; background: var(--panel); }
	.peek-ro-props dt { font: 700 0.74rem var(--mono); color: var(--muted); }
	.peek-ro-props dd { margin: 0; overflow-wrap: anywhere; }
	.peek-note-ro { border-top: 1px solid var(--border); padding-top: 0.8rem; }
	.peek-note-ro h3, .peek-section h3, .peek-history summary { font: 700 0.76rem var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 0 0 0.45rem; }
	.peek-section { border-top: 1px solid var(--border); padding-top: 0.75rem; }
	.peek-bl, .rev-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.35rem; font-size: 0.86rem; }
	.peek-bl li { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6rem; flex-wrap: wrap; }
	.rev-list li { display: flex; gap: 0.5rem; font: 0.76rem var(--mono); flex-wrap: wrap; }

	@media (max-width: 639px) {
		.table-wrap { display: none; }
		.cards { display: grid; }
		.frow { grid-template-columns: minmax(0, 1fr); }
		.peek { width: 100vw; }
		.peek-ro-props { grid-template-columns: minmax(0, 1fr); }
	}
</style>
