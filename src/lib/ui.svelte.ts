import type { LayerView } from './layers';

/** Small shared UI state (runes module). */
export const ui = $state({
	switcher: null as null | 'switch',
	sheet: false,
	/** mobile navigation drawer (page tree, recent, tags) */
	drawer: false,
	toast: '',
	/** optional button on the toast, e.g. "Jump to change" */
	toastAction: null as null | { label: string; run: () => void },
	/** whether the live-update stream is connected */
	live: false,
	/** pages that changed a moment ago (flashed in the tree and the recent list) */
	flash: new Set<string>(),
	/** sidebar layer filter; persisted locally, default reading */
	layerView: 'reading' as LayerView,
	/** distraction-free Focus mode (hides left/right panels and centers prose) */
	focusMode: false,
	/** keyboard shortcuts cheat-sheet modal visibility */
	shortcutsOpen: false,
	/** monotonic cache-buster incremented on live updates */
	dataVersion: 0,
	/** lightbox payload for clicked article images and diagrams */
	lightbox: null as null | { kind: 'image' | 'svg'; src?: string; svgHtml?: string; alt: string }
});

const LAYER_KEY = 'stichpunkt.layers';
const FOCUS_KEY = 'stichpunkt.focus';

export function storedFocusMode(): boolean {
	try {
		return localStorage.getItem(FOCUS_KEY) === '1';
	} catch {
		return false;
	}
}

export function toggleFocusMode(next?: boolean): boolean {
	ui.focusMode = next ?? !ui.focusMode;
	try {
		localStorage.setItem(FOCUS_KEY, ui.focusMode ? '1' : '0');
	} catch {
		/* private mode */
	}
	return ui.focusMode;
}

export function setLayerView(view: LayerView) {
	ui.layerView = view;
	try {
		localStorage.setItem(LAYER_KEY, view);
	} catch {
		/* private mode */
	}
}

export function storedLayerView(): LayerView {
	try {
		const value = localStorage.getItem(LAYER_KEY);
		if (value === 'reading' || value === 'working' || value === 'all') return value;
	} catch {
		/* private mode */
	}
	return 'reading';
}

let toastTimer: ReturnType<typeof setTimeout>;
export function toast(msg: string, action: null | { label: string; run: () => void } = null) {
	ui.toast = msg;
	ui.toastAction = action;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => ((ui.toast = ''), (ui.toastAction = null)), action ? 7000 : 3500);
}

const KEY = 'stichpunkt.recent';
export function recentPages(): string[] {
	try {
		return JSON.parse(localStorage.getItem(KEY) ?? '[]');
	} catch {
		return [];
	}
}
export function visit(path: string) {
	const list = [path, ...recentPages().filter((p) => p !== path)].slice(0, 30);
	try {
		localStorage.setItem(KEY, JSON.stringify(list));
	} catch {
		/* private mode */
	}
}
