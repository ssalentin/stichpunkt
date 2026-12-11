import { copyText } from '#lib/client/clipboard';
import { toast, ui } from '#lib/ui.svelte';

export interface LinkPreviewPayload {
	path: string;
	title: string;
	folder: string;
	layer: string;
	tags: string[];
	wordCount: number;
	readingTimeMin: number;
	mtime: string;
	excerpt: string;
	backlinksCount: number;
}

const previewCache = new Map<string, { version: number; data: LinkPreviewPayload }>();
let activeCard: HTMLElement | null = null;

function removeCard() {
	activeCard?.remove();
	activeCard = null;
}

function positionCard(card: HTMLElement, rect: DOMRect) {
	const pad = 10;
	const width = Math.min(340, window.innerWidth - pad * 2);
	card.style.maxWidth = `${width}px`;
	let left = Math.max(pad, Math.min(rect.left, window.innerWidth - width - pad));
	let top = rect.bottom + 8;
	card.style.left = `${left}px`;
	card.style.top = `${top}px`;
	const cardRect = card.getBoundingClientRect();
	if (cardRect.bottom > window.innerHeight - pad && rect.top - cardRect.height - 8 > pad) {
		top = rect.top - cardRect.height - 8;
		card.style.top = `${top}px`;
	}
	if (cardRect.right > window.innerWidth - pad) {
		left = Math.max(pad, window.innerWidth - cardRect.width - pad);
		card.style.left = `${left}px`;
	}
}

function renderCard(data: LinkPreviewPayload, rect: DOMRect, onEnter: () => void, onLeave: () => void) {
	removeCard();
	const card = document.createElement('div');
	card.className = 'link-preview';
	card.setAttribute('role', 'tooltip');

	const head = document.createElement('div');
	head.className = 'lp-head';
	const title = document.createElement('strong');
	title.textContent = data.title;
	head.appendChild(title);
	if (data.folder) {
		const folder = document.createElement('span');
		folder.className = 'lp-folder';
		folder.textContent = `${data.folder}/`;
		head.appendChild(folder);
	}
	card.appendChild(head);

	const meta = document.createElement('div');
	meta.className = 'lp-meta';
	const bl = `${data.backlinksCount} ${data.backlinksCount === 1 ? 'backlink' : 'backlinks'}`;
	meta.textContent = `${data.readingTimeMin} min read · ${bl}`;
	card.appendChild(meta);

	if (data.excerpt) {
		const excerpt = document.createElement('p');
		excerpt.className = 'lp-excerpt';
		excerpt.textContent = data.excerpt;
		card.appendChild(excerpt);
	}

	if (data.tags.length) {
		const tags = document.createElement('div');
		tags.className = 'lp-tags';
		for (const t of data.tags.slice(0, 4)) {
			const span = document.createElement('span');
			span.className = 'lp-tag';
			span.textContent = `#${t}`;
			tags.appendChild(span);
		}
		card.appendChild(tags);
	}

	card.addEventListener('pointerenter', onEnter);
	card.addEventListener('pointerleave', onLeave);
	document.body.appendChild(card);
	positionCard(card, rect);
	activeCard = card;
}

/**
 * Enhances a rendered article DOM (CSP-safe, zero inline handlers):
 * - Code block language header + Copy button
 * - Heading `#` anchor copy buttons
 * - Desktop wikilink hover preview cards
 * - Lightbox click handling for images and SVG diagrams
 */
export function enhanceArticle(
	root: HTMLElement,
	onLightbox: (item: NonNullable<typeof ui.lightbox>) => void
): () => void {
	const controller = new AbortController();
	const { signal } = controller;

	// 1. Code blocks
	for (const pre of root.querySelectorAll<HTMLElement>('.md pre')) {
		if (pre.dataset.enhanced === '1' || pre.closest('.diagram')) continue;
		const code = pre.querySelector<HTMLElement>('code');
		if (!code || pre.closest('.chip-block')) continue;
		pre.dataset.enhanced = '1';

		const langMatch = code.className.match(/language-([\w+-]+)/);
		const lang = code.getAttribute('data-lang') || langMatch?.[1] || 'code';

		const wrap = document.createElement('div');
		wrap.className = 'code-wrap';

		const bar = document.createElement('div');
		bar.className = 'code-bar';

		const badge = document.createElement('span');
		badge.className = 'code-lang';
		badge.textContent = lang;

		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'code-copy';
		btn.textContent = 'Copy';
		btn.setAttribute('aria-label', `Copy ${lang} code block`);
		let resetTimer: ReturnType<typeof setTimeout> | undefined;
		btn.addEventListener(
			'click',
			async () => {
				const ok = await copyText(code.textContent ?? '');
				if (!ok) {
					toast('Copy failed: clipboard is blocked');
					return;
				}
				btn.textContent = 'Copied';
				btn.classList.add('copied');
				clearTimeout(resetTimer);
				resetTimer = setTimeout(() => {
					btn.textContent = 'Copy';
					btn.classList.remove('copied');
				}, 1600);
			},
			{ signal }
		);

		bar.appendChild(badge);
		bar.appendChild(btn);
		pre.parentNode?.insertBefore(wrap, pre);
		wrap.appendChild(bar);
		wrap.appendChild(pre);
	}

	// 2. Heading # anchor copy buttons
	for (const heading of root.querySelectorAll<HTMLElement>('.md h2[id], .md h3[id], .md h4[id]')) {
		if (heading.querySelector('.h-anchor')) continue;
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'h-anchor';
		btn.textContent = '#';
		btn.setAttribute('aria-label', `Copy link to section ${heading.textContent ?? ''}`.trim());
		btn.title = 'Copy section link';
		btn.addEventListener(
			'click',
			async (e) => {
				e.preventDefault();
				e.stopPropagation();
				const link = `${location.origin}${location.pathname}#${encodeURIComponent(heading.id)}`;
				const ok = await copyText(link);
				toast(ok ? 'Section link copied' : 'Copy failed: clipboard is blocked');
			},
			{ signal }
		);
		heading.appendChild(btn);
	}

	// 3. Lightbox clicks for images and SVG diagrams
	root.addEventListener(
		'click',
		(e) => {
			const target = e.target as Element | null;
			if (!target || target.closest('a, button')) return;
			if (target instanceof HTMLImageElement) {
				if (target.naturalWidth === 0 && !target.src) return;
				onLightbox({ kind: 'image', src: target.currentSrc || target.src, alt: target.alt || 'Image' });
				return;
			}
			const diagram = target.closest<HTMLElement>('.diagram');
			const svg = diagram?.querySelector('svg');
			if (diagram && svg) {
				const clone = svg.cloneNode(true) as SVGElement;
				clone.removeAttribute('style');
				onLightbox({ kind: 'svg', svgHtml: clone.outerHTML, alt: diagram.dataset.diagram || 'Diagram' });
			}
		},
		{ signal }
	);

	// 4. Desktop wikilink hover preview cards
	const canHover = typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover)').matches;
	let showTimer: ReturnType<typeof setTimeout> | undefined;
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	let hoveredAnchor: HTMLAnchorElement | null = null;
	let fetchAbort: AbortController | null = null;

	const cancelShow = () => {
		clearTimeout(showTimer);
		fetchAbort?.abort();
		fetchAbort = null;
		hoveredAnchor = null;
	};

	const scheduleHide = () => {
		clearTimeout(hideTimer);
		hideTimer = setTimeout(() => {
			cancelShow();
			removeCard();
		}, 140);
	};

	const keepOpen = () => {
		clearTimeout(hideTimer);
	};

	if (canHover) {
		root.addEventListener(
			'pointerover',
			(e) => {
				const anchor = (e.target as Element | null)?.closest<HTMLAnchorElement>('a.wikilink:not(.missing)');
				if (!anchor) return;
				keepOpen();
				if (hoveredAnchor === anchor) return;
				cancelShow();
				hoveredAnchor = anchor;
				let relPath = '';
				try {
					const u = new URL(anchor.href, location.origin);
					if (u.origin !== location.origin) return;
					relPath = decodeURIComponent(u.pathname.replace(/^\/+|\/+$/g, ''));
				} catch {
					return;
				}
				if (!relPath) return;

				showTimer = setTimeout(async () => {
					if (hoveredAnchor !== anchor) return;
					const ver = ui.dataVersion;
					const cached = previewCache.get(relPath);
					if (cached && cached.version === ver) {
						renderCard(cached.data, anchor.getBoundingClientRect(), keepOpen, scheduleHide);
						return;
					}
					fetchAbort = new AbortController();
					try {
						const res = await fetch(`/_ui/preview/${encodeURI(relPath)}`, { signal: fetchAbort.signal });
						if (!res.ok) return;
						const payload = (await res.json()) as LinkPreviewPayload;
						previewCache.set(relPath, { version: ver, data: payload });
						if (hoveredAnchor === anchor) {
							renderCard(payload, anchor.getBoundingClientRect(), keepOpen, scheduleHide);
						}
					} catch {
						/* aborted or network error */
					}
				}, 260);
			},
			{ signal }
		);

		root.addEventListener(
			'pointerout',
			(e) => {
				const anchor = (e.target as Element | null)?.closest<HTMLAnchorElement>('a.wikilink:not(.missing)');
				if (!anchor) return;
				const related = e.relatedTarget as Node | null;
				if (related && (anchor.contains(related) || activeCard?.contains(related))) return;
				scheduleHide();
			},
			{ signal }
		);

		window.addEventListener('scroll', () => (cancelShow(), removeCard()), { signal, passive: true });
	}

	return () => {
		clearTimeout(showTimer);
		clearTimeout(hideTimer);
		fetchAbort?.abort();
		removeCard();
		controller.abort();
	};
}
