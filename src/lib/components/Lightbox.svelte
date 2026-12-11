<script lang="ts">
	import { ui } from '#lib/ui.svelte';

	let scale = $state(1);

	$effect(() => {
		if (ui.lightbox) scale = 1;
	});

	function close() {
		ui.lightbox = null;
	}

	function zoom(delta: number) {
		scale = Math.min(3, Math.max(0.5, Number((scale + delta).toFixed(2))));
	}
</script>

<svelte:window
	onkeydown={(e) => {
		if (!ui.lightbox) return;
		if (e.key === 'Escape') close();
		else if (e.key === '+' || e.key === '=') zoom(0.25);
		else if (e.key === '-') zoom(-0.25);
		else if (e.key === '0') scale = 1;
	}}
/>

{#if ui.lightbox}
	<div class="lightbox-layer" role="presentation" onclick={close}>
		<!-- svelte-ignore a11y_click_events_have_key_events -- stops propagation to backdrop -->
		<div class="lightbox-dialog" role="dialog" aria-modal="true" aria-label={ui.lightbox.alt} tabindex="-1" onclick={(e) => e.stopPropagation()}>
			<header class="lightbox-bar">
				<span class="lightbox-alt">{ui.lightbox.alt}</span>
				<div class="lightbox-controls">
					<button class="btn small" type="button" onclick={() => zoom(-0.25)} aria-label="Zoom out">−</button>
					<button class="btn small" type="button" onclick={() => (scale = 1)}>{Math.round(scale * 100)}%</button>
					<button class="btn small" type="button" onclick={() => zoom(0.25)} aria-label="Zoom in">+</button>
					<button class="btn small" type="button" onclick={close} aria-label="Close lightbox">Close</button>
				</div>
			</header>
			<div class="lightbox-stage">
				<div class="lightbox-canvas" style="transform: scale({scale});">
					{#if ui.lightbox.kind === 'image' && ui.lightbox.src}
						<img src={ui.lightbox.src} alt={ui.lightbox.alt} />
					{:else if ui.lightbox.kind === 'svg' && ui.lightbox.svgHtml}
						<div class="lightbox-svg">{@html ui.lightbox.svgHtml}</div>
					{/if}
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.lightbox-layer { position: fixed; inset: 0; z-index: 80; background: rgba(0, 0, 0, 0.78); display: grid; place-items: center; padding: 1.25rem; }
	.lightbox-dialog { width: min(92vw, 1100px); height: min(88vh, 820px); background: var(--bg); border: 1px solid var(--border); border-radius: 12px; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 20px 56px rgba(0, 0, 0, 0.5); }
	.lightbox-bar { display: flex; align-items: center; justify-content: space-between; gap: 0.8rem; padding: 0.55rem 0.9rem; background: var(--panel); border-bottom: 1px solid var(--border); }
	.lightbox-alt { font: 700 0.82rem var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.lightbox-controls { display: flex; gap: 0.35rem; flex: none; }
	.lightbox-stage { flex: 1; overflow: auto; display: grid; place-items: center; padding: 1.5rem; }
	.lightbox-canvas { transform-origin: center center; transition: transform 100ms ease-out; }
	.lightbox-canvas img { max-width: 82vw; max-height: 74vh; object-fit: contain; border-radius: 6px; }
	.lightbox-svg :global(svg) { max-width: 82vw; max-height: 74vh; height: auto; background: var(--panel); border-radius: 8px; padding: 0.6rem; }
</style>
