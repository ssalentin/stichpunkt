import type { Handle } from '@sveltejs/kit/hooks';
import { checkBearer, configuredToken, isProtectedPath } from '#lib/server/auth';
import { getMdwiki } from '#lib/server/service';
import { getCollections } from '#lib/server/collection-service';

/** Set by the reverse proxy on the token router only, e.g. `X-Mdwiki-Zone: machine`. */
export const MACHINE_ZONE_HEADER = 'x-mdwiki-zone';

// report a rejected token at startup, not only on the first request
configuredToken();

/**
 * Runs once before the first request: open collections.sqlite and apply pending schema migrations
 * now. A failing migration throws here and the server refuses to start, instead of failing on the
 * first database request.
 */
export const init = (): void => {
	getCollections();
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }
	});

export const handle: Handle = async ({ event, resolve }) => {
	const t0 = performance.now();
	const { pathname } = event.url;

	// The proxy's token router stamps this header (overwriting anything the client sent). A request that
	// came through it must authenticate for EVERY path, so a path trick such as /api/%2e%2e/_ui/page
	// cannot turn the token router into an unauthenticated route to the web UI.
	const viaTokenRouter = event.request.headers.has(MACHINE_ZONE_HEADER);

	if (viaTokenRouter || isProtectedPath(pathname)) {
		// Authelia sits in front of the web UI only; the machine interfaces check the token themselves.
		if (!checkBearer(event.request.headers.get('authorization'), configuredToken())) {
			return json(401, { error: 'unauthorized', message: 'Bearer token required' }, {
				'www-authenticate': 'Bearer realm="mdwiki"'
			});
		}
	} else if (pathname.startsWith('/_ui/') && !['GET', 'HEAD'].includes(event.request.method)) {
		// the web UI is read only: it exposes no mutating endpoints at all. The one deliberate
		// exception is the MANIFEST editor, a SvelteKit form action on /manifest (not under /_ui/),
		// which validates before writing and is bound to the version that was opened.
		return json(405, { error: 'read_only', message: 'The web UI is read only' }, { allow: 'GET, HEAD' });
	}

	// Gate all entry points together, including direct links, tags, exports and MCP.
	if ((await getMdwiki()).needsUpgrade()) {
		return json(503, { error: 'upgrade_required', message: 'Review MANIFEST.md and legacy working pages offline before serving this space.' }, { 'x-mdwiki-upgrade': 'required' });
	}

	const res = await resolve(event);
	res.headers.set('Server-Timing', `app;dur=${(performance.now() - t0).toFixed(1)}`);
	res.headers.set('X-Content-Type-Options', 'nosniff');
	res.headers.set('Referrer-Policy', 'same-origin');
	res.headers.set('X-Frame-Options', 'DENY');
	return res;
};
