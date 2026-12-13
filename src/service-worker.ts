/// <reference lib="webworker" />
import { version } from '$app/env';
import { assets, immutable } from '$app/manifest';
import { absolutePaths, pageCacheKey, redirectedAway } from './lib/sw-paths';

declare const self: ServiceWorkerGlobalScope;

const build: string[] = absolutePaths(immutable.map((f) => f.path), self.location.href);
const files: string[] = absolutePaths(assets.map((f) => f.path), self.location.href);

const SHELL = `shell-${version}`;
const PAGES = 'pages-v2';
const MAX_PAGES = 50;
const MAX_ASSETS = 100;
const ASSETS = 'assets-v2';
const OFFLINE = '/offline.html';

// Never cache the machine interfaces or mutating UI calls.
const skip = (url: URL) => /^\/(api|mcp)(\/|$)/.test(url.pathname) || url.pathname.startsWith('/_ui/');

self.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(SHELL)
			.then((c) => c.addAll([...new Set([...build, ...files, OFFLINE])]))
			.then(() => self.skipWaiting())
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k.startsWith('shell-') && k !== SHELL).map((k) => caches.delete(k))))
			.then(() => self.clients.claim())
	);
});

async function put(name: string, limit: number, req: Request, res: Response) {
	const cache = await caches.open(name);
	await cache.put(req, res);
	const keys = await cache.keys();
	for (const k of keys.slice(0, Math.max(0, keys.length - limit))) await cache.delete(k);
}

self.addEventListener('fetch', (event) => {
	const req = event.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (url.origin !== location.origin || skip(url)) return;

	// immutable build assets and static files: cache first
	if (build.includes(url.pathname) || files.includes(url.pathname)) {
		event.respondWith(caches.match(req).then((hit) => hit ?? fetch(req)));
		return;
	}

	// pages (HTML and SvelteKit data requests): network first, last ~50 visited stay readable offline
	const isPage = req.mode === 'navigate' || url.pathname.endsWith('/__data.json');
	if (isPage) {
		// the installed app starts at /?source=pwa; cache and look up that page under the same key as /
		const key = new Request(pageCacheKey(req.url));
		event.respondWith(
			fetch(req)
				.then((res) => {
					// an expired SSO session answers with a redirect to the login page: never cache
					// that response under this URL and never render it as the page
					if (redirectedAway(req.url, res.url, res.redirected)) {
						return req.mode === 'navigate' ? Response.redirect(res.url, 302) : Response.error();
					}
					// a 5xx during a restart is not a page: keep the last known copy instead of
					// caching or showing the error page
					if (res.headers.get('x-mdwiki-upgrade') === 'required') return res;
					if (res.status >= 500) throw new Error(`network error: ${res.status}`);
					if (res.ok) event.waitUntil(put(PAGES, MAX_PAGES * 2, key, res.clone()));
					return res;
				})
				.catch(async () => {
					const hit = (await caches.match(key, { cacheName: PAGES })) ?? (req.mode === 'navigate' ? await caches.match(OFFLINE) : undefined);
					return hit ?? Response.error();
				})
		);
		return;
	}

	// attachments: stale-while-revalidate
	event.respondWith(
		caches.match(req, { cacheName: ASSETS }).then((hit) => {
			const net = fetch(req).then((res) => {
				if (res.ok) event.waitUntil(put(ASSETS, MAX_ASSETS, req, res.clone()));
				return res;
			});
			return hit ?? net;
		})
	);
});
