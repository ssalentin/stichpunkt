import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import lua from 'highlight.js/lib/languages/lua';
import markdownLang from 'highlight.js/lib/languages/markdown';
import nginx from 'highlight.js/lib/languages/nginx';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yamlLang from 'highlight.js/lib/languages/yaml';
import * as yaml from 'js-yaml';
import MarkdownIt, { type Token } from 'markdown-it';
import footnote from 'markdown-it-footnote';
import { EMOJI } from '../emoji';
import { diagramForLang, INERT_FENCES } from '../diagrams';
import { ExprRuntimeError, parseExpr } from './expr';

const HLJS: Record<string, unknown> = {
	bash, sh: bash, shell: bash, css, diff, dockerfile, go, ini, toml: ini, java,
	javascript, js: javascript, json, lua, markdown: markdownLang, md: markdownLang,
	nginx, python, py: python, rust, sql, typescript, ts: typescript, xml, html: xml,
	yaml: yamlLang, yml: yamlLang
};
for (const [name, def] of Object.entries(HLJS)) {
	hljs.registerLanguage(name, def as never);
}

export interface Frontmatter {
	data: Record<string, unknown>;
	body: string;
	/** number of source lines taken by the frontmatter block */
	lineOffset: number;
	error?: string;
}

export function parseFrontmatter(raw: string): Frontmatter {
	const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
	if (!m) return { data: {}, body: raw, lineOffset: 0 };
	const lineOffset = m[0].split('\n').length - 1;
	const body = raw.slice(m[0].length);
	try {
		const parsed = yaml.load(m[1], { schema: yaml.CORE_SCHEMA });
		const data =
			parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		return { data, body, lineOffset };
	} catch (e) {
		return { data: {}, body, lineOffset, error: (e as Error).message };
	}
}

export function frontmatterTags(data: Record<string, unknown>): string[] {
	const raw = data.tags ?? data.tag;
	let list: unknown[] = [];
	if (Array.isArray(raw)) list = raw;
	else if (typeof raw === 'string') list = raw.split(/[,\s]+/);
	return list
		.map((t) => String(t).trim().replace(/^#/, '').toLowerCase())
		.filter((t) => t.length > 0);
}

export function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.trim()
			.replace(/[^\p{L}\p{N}\s_-]/gu, '')
			.replace(/\s+/g, '-') || 'section'
	);
}

export interface WikiLink {
	/** target exactly as written (without heading) */
	target: string;
	heading?: string;
	alias?: string;
}

export interface RenderEnv {
	[key: string]: unknown;
	/** resolves a wikilink target to an existing page path, or null */
	resolve?: (target: string) => string | null;
	/** human label for a resolved page path (page name, folder only when ambiguous) */
	label?: (path: string) => string;
	/** directory of the current page, for relative URLs */
	dir?: string;
	lineOffset?: number;
	// collected during parse/render
	databaseBlocks?: DatabaseBlock[];
	links?: WikiLink[];
	tags?: Set<string>;
	headings?: { level: number; text: string; slug: string }[];
	widgets?: Widget[];
	/** `pages` blocks in document order, referenced by their placeholder index */
	pagesBlocks?: PagesBlock[];
	/** expressions in document order, referenced by their placeholder index */
	exprs?: ExprSource[];
	/** `![[Page]]` transclusions in document order, referenced by their placeholder index */
	embeds?: EmbedRef[];
	/** suffix that keeps footnote ids unique when this body is embedded into another page */
	docId?: string;
	usedClient?: Set<string>;
	slugs?: Map<string, number>;
}


/**
 * An expression collected during rendering. Only bodies that parse (or fail a parse limit) are
 * collected; the service runs them. Everything else is the quiet "not run" chip and never lands here.
 */
export interface ExprSource {
	/** raw source exactly as written, without the surrounding `${` and `}` */
	source: string;
	/** true when the AST calls `today()` (keys the render cache by day) */
	usesToday: boolean;
}


/** A `![[Page]]` or `![[Page#Heading]]` transclusion collected during rendering (resolved by the service). */
export interface EmbedRef {
	target: string;
	heading?: string;
}

export type Widget =
	| { kind: 'section'; tag: string }
	| { kind: 'recent'; tag: string; limit: number }
	| { kind: 'header' }
	| { kind: 'categories' };

/** A fenced `pages` block collected during rendering (validated + run by the service). */
export interface PagesBlock {
	/** raw YAML body exactly as written */
	source: string;
}

/** A fenced `database` block: the body names the collection to render (read from the store). */
export interface DatabaseBlock {
	/** raw body exactly as written */
	source: string;
}

const STR = `(?:"([^"\\\\]*)"|'([^'\\\\]*)')`;
const SP = '\\s*';
const first = (m: RegExpExecArray, a: number, b: number) => m[a] ?? m[b];

/**
 * Recognises exactly the four SilverBullet helper calls the knowledge base uses and nothing else.
 * No Lua is parsed beyond these patterns; anything that does not match stays an inert chip.
 */
export function matchWidget(content: string): Widget | null {
	const inner = content.slice(2, -1).trim();
	let m: RegExpExecArray | null;
	const safe = (body: string) =>
		new RegExp(`^\\(${SP}kb${SP}and${SP}kb\\.safe\\(${SP}${STR}${SP},${SP}${body}${SP}\\)${SP}\\)${SP}or${SP}${STR}$`);
	if ((m = new RegExp(`^kb\\.section\\(${SP}${STR}${SP}\\)$`).exec(inner))) {
		return { kind: 'section', tag: first(m, 1, 2).toLowerCase() };
	}
	const recentCall = `kb\\.recent\\(${SP}${STR}${SP}(?:,${SP}(\\d{1,4})${SP})?\\)`;
	if ((m = new RegExp(`^${recentCall}$`).exec(inner)) || (m = safe(`function\\(\\)${SP}return${SP}${recentCall}${SP}end`).exec(inner))) {
		return recentFrom(m, inner);
	}
	if (/^kb\.header\(\s*\)$/.test(inner) || safe('kb\\.header').test(inner)) return { kind: 'header' };
	if (/^kb\.categories\(\s*\)$/.test(inner) || safe('kb\\.categories').test(inner)) return { kind: 'categories' };
	return null;
}

function recentFrom(m: RegExpExecArray, inner: string): Widget {
	// bare form has 3 groups (dq, sq, limit); the kb.safe form has label(2) + 3 + fallback(2)
	const bare = !inner.startsWith('(');
	const g = bare ? 1 : 3;
	const tag = (m[g] ?? m[g + 1]).toLowerCase();
	const limit = Number(m[g + 2] ?? 200);
	return { kind: 'recent', tag, limit: Math.min(Math.max(limit, 1), 1000) };
}

const HTML_ESCAPE_TEST_RE = /[&<>"]/;
const HTML_ESCAPE_REPLACE_RE = /[&<>"]/g;
const HTML_REPLACEMENTS: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;'
};
const escapeHtml = (s: string): string =>
	HTML_ESCAPE_TEST_RE.test(s) ? s.replace(HTML_ESCAPE_REPLACE_RE, (ch) => HTML_REPLACEMENTS[ch]) : s;

function wikilinkRule(state: any, silent: boolean): boolean {
	const src: string = state.src;
	const start = state.pos;
	if (src.charCodeAt(start) !== 0x5b || src.charCodeAt(start + 1) !== 0x5b) return false;
	const end = src.indexOf(']]', start + 2);
	if (end < 0) return false;
	const inner = src.slice(start + 2, end);
	if (inner.includes('\n') || inner.includes('[') || inner.trim() === '') return false;
	let [targetPart, alias] = splitFirst(inner, '|');
	let heading: string | undefined;
	const hashAt = targetPart.indexOf('#');
	if (hashAt >= 0) {
		heading = targetPart.slice(hashAt + 1).trim() || undefined;
		targetPart = targetPart.slice(0, hashAt);
	}
	const target = targetPart.trim().replace(/\.md$/i, '');
	if (!target && !heading) return false;
	if (!silent) {
		const tok = state.push('wikilink', '', 0);
		tok.meta = { target, heading, alias: alias?.trim() || undefined } satisfies WikiLink;
	}
	state.pos = end + 2;
	return true;
}

function splitFirst(s: string, ch: string): [string, string | undefined] {
	const i = s.indexOf(ch);
	return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)];
}

/** `![[Page]]` / `![[Page#Heading]]`: pulls another page (or one section) into this one. */
function embedRule(state: any, silent: boolean): boolean {
	const src: string = state.src;
	const start = state.pos;
	if (src.charCodeAt(start) !== 0x21 || src.charCodeAt(start + 1) !== 0x5b || src.charCodeAt(start + 2) !== 0x5b) return false;
	const end = src.indexOf(']]', start + 3);
	if (end < 0) return false;
	const inner = src.slice(start + 3, end);
	if (inner.includes('\n') || inner.includes('[') || inner.trim() === '') return false;
	let [targetPart] = splitFirst(inner, '|');
	let heading: string | undefined;
	const hashAt = targetPart.indexOf('#');
	if (hashAt >= 0) {
		heading = targetPart.slice(hashAt + 1).trim() || undefined;
		targetPart = targetPart.slice(0, hashAt);
	}
	const target = targetPart.trim().replace(/\.md$/i, '');
	if (!target) return false;
	if (!silent) {
		const tok = state.push('embed', '', 0);
		tok.meta = { target, heading } satisfies EmbedRef;
	}
	state.pos = end + 2;
	return true;
}

/** `:shortcode:` → emoji; unknown codes are left as written. */
function emojiRule(state: any, silent: boolean): boolean {
	const src: string = state.src;
	const start = state.pos;
	if (src.charCodeAt(start) !== 0x3a) return false;
	const end = src.indexOf(':', start + 1);
	if (end < 0 || end - start > 40) return false;
	const emoji = EMOJI.get(src.slice(start + 1, end));
	if (!emoji) return false;
	if (!silent) state.push('text', '', 0).content = emoji;
	state.pos = end + 1;
	return true;
}

const CALLOUT_RE = /^\[!([A-Za-z][\w-]*)\]([+-])?(?:[ \t]+|$)/;
const CALLOUT_KINDS: Record<string, string> = {
	note: 'note', info: 'note', todo: 'note',
	abstract: 'abstract', summary: 'abstract', tldr: 'abstract',
	tip: 'tip', hint: 'tip', important: 'tip',
	success: 'success', check: 'success', done: 'success',
	question: 'question', help: 'question', faq: 'question',
	warning: 'warning', caution: 'warning', attention: 'warning',
	failure: 'danger', fail: 'danger', missing: 'danger', danger: 'danger', error: 'danger', bug: 'danger',
	example: 'example',
	quote: 'quote', cite: 'quote'
};

/**
 * Turns a blockquote that starts with `[!type]` (optionally `[!type]+` / `[!type]-` for a
 * foldable one) into a callout. The rest of that first line is the title.
 */
function calloutRule(state: any): void {
	const toks: Token[] = state.tokens;
	for (let i = 0; i < toks.length; i++) {
		if (toks[i].type !== 'blockquote_open') continue;
		const inline = toks[i + 2];
		if (toks[i + 1]?.type !== 'paragraph_open' || inline?.type !== 'inline' || !inline.children?.length) continue;
		const kids = inline.children;
		const m = kids[0].type === 'text' ? CALLOUT_CALL(kids[0].content) : null;
		if (!m) continue;
		let cut = 1;
		while (cut < kids.length && kids[cut].type !== 'softbreak' && kids[cut].type !== 'hardbreak') cut++;
		const head = [Object.assign(new state.Token('text', '', 0), { content: kids[0].content.slice(m[0].length) }), ...kids.slice(1, cut)];
		const title = plainInline({ children: head } as Token).trim();
		const rest = kids.slice(cut + 1);
		if (rest.length) inline.children = rest;
		else toks.splice(i + 1, 3);
		let depth = 0;
		let j = i;
		for (; j < toks.length; j++) {
			if (toks[j].type === 'blockquote_open') depth++;
			else if (toks[j].type === 'blockquote_close' && --depth === 0) break;
		}
		const raw = m[1].toLowerCase();
		const kind = CALLOUT_KINDS[raw] ?? 'note';
		const meta = { kind, raw, fold: m[2], title: title || raw.charAt(0).toUpperCase() + raw.slice(1) };
		toks[i].type = 'callout_open';
		toks[i].meta = meta;
		if (j < toks.length) {
			toks[j].type = 'callout_close';
			toks[j].meta = meta;
		}
	}
}
const CALLOUT_CALL = (s: string) => CALLOUT_RE.exec(s);

const TAG_RE = /#([\p{L}_][\p{L}\p{N}_\-/]*)/uy;

function tagRule(state: any, silent: boolean): boolean {
	const start = state.pos;
	if (state.src.charCodeAt(start) !== 0x23) return false;
	if (start > 0) {
		const prev = state.src[start - 1];
		if (!/[\s(,;]/.test(prev)) return false;
	}
	TAG_RE.lastIndex = start;
	const m = TAG_RE.exec(state.src);
	if (!m) return false;
	const name = m[1].replace(/[-/]+$/, '');
	if (!silent) {
		const tok = state.push('tag', '', 0);
		tok.content = name.toLowerCase();
	}
	state.pos = start + 1 + name.length;
	return true;
}

/** `${ ... }` SilverBullet expression: inert chip. Brace balanced. */
function exprRule(state: any, silent: boolean): boolean {
	const src: string = state.src;
	const start = state.pos;
	if (src.charCodeAt(start) !== 0x24 || src.charCodeAt(start + 1) !== 0x7b) return false;
	let depth = 0;
	let i = start + 1;
	for (; i < src.length; i++) {
		const c = src[i];
		if (c === '{') depth++;
		else if (c === '}' && --depth === 0) break;
	}
	if (depth !== 0 || i >= src.length) return false;
	if (!silent) {
		const tok = state.push('expr_chip', '', 0);
		tok.content = src.slice(start, i + 1);
	}
	state.pos = i + 1;
	return true;
}

function mathInlineRule(state: any, silent: boolean): boolean {
	const src: string = state.src;
	const start = state.pos;
	if (src.charCodeAt(start) !== 0x24) return false;
	const display = src.charCodeAt(start + 1) === 0x24;
	const open = display ? 2 : 1;
	const first = src[start + open];
	if (first === undefined || (!display && /[\s\d]/.test(first))) return false;
	let i = start + open;
	for (; i < src.length; i++) {
		if (src[i] === '\\') {
			i++;
			continue;
		}
		if (!display && src[i] === '\n') return false;
		if (display ? src.startsWith('$$', i) : src[i] === '$') break;
	}
	if (i >= src.length) return false;
	const content = src.slice(start + open, i);
	if (!display && (/\s$/.test(content) || /\d/.test(src[i + 1] ?? ''))) return false;
	if (content.trim() === '') return false;
	if (!silent) {
		const tok = state.push('math', '', 0);
		tok.content = content;
		tok.meta = { display };
	}
	state.pos = i + open;
	return true;
}

function mathBlockRule(state: any, startLine: number, endLine: number, silent: boolean): boolean {
	let pos = state.bMarks[startLine] + state.tShift[startLine];
	const max = state.eMarks[startLine];
	if (state.sCount[startLine] - state.blkIndent >= 4) return false;
	if (state.src.slice(pos, pos + 2) !== '$$') return false;
	const firstRest = state.src.slice(pos + 2, max);
	let content = '';
	let line = startLine;
	let found = false;
	if (firstRest.trim().endsWith('$$') && firstRest.trim().length > 2) {
		content = firstRest.trim().slice(0, -2);
		found = true;
	} else {
		content = firstRest;
		for (line = startLine + 1; line < endLine; line++) {
			pos = state.bMarks[line] + state.tShift[line];
			const lineText = state.src.slice(pos, state.eMarks[line]);
			if (lineText.trim().endsWith('$$')) {
				content += '\n' + lineText.trim().slice(0, -2);
				found = true;
				break;
			}
			content += '\n' + lineText;
		}
	}
	if (!found) return false;
	if (silent) return true;
	state.line = line + 1;
	const tok = state.push('math', '', 0);
	tok.block = true;
	tok.content = content.trim();
	tok.meta = { display: true };
	tok.map = [startLine, line + 1];
	return true;
}

/**
 * A fenced ```pages block. Its body is a small YAML object (validated later, at render time,
 * where the index and the block source are both available). Nothing is executed; the token
 * only carries the raw body so an invalid block can be shown with its source.
 */
function pagesBlockRule(state: any, startLine: number, endLine: number, silent: boolean): boolean {
	let pos = state.bMarks[startLine] + state.tShift[startLine];
	const max = state.eMarks[startLine];
	if (state.sCount[startLine] - state.blkIndent >= 4) return false;
	const line = state.src.slice(pos, max);
	const open = /^(```+|~~~+)\s*pages\s*$/.exec(line);
	if (!open) return false;
	const fence = open[1][0];
	const markerLen = open[1].length;
	let content = '';
	let next = startLine;
	let found = false;
	for (next = startLine + 1; next < endLine; next++) {
		pos = state.bMarks[next] + state.tShift[next];
		const lineText = state.src.slice(pos, state.eMarks[next]);
		// a closing fence is the same marker, optionally longer, with nothing else on the line
		if (lineText.startsWith(fence) && new RegExp(`^${fence}{${markerLen},}\\s*$`).test(lineText)) {
			found = true;
			break;
		}
		content += lineText + '\n';
	}
	if (!found) return false;
	if (silent) return true;
	state.line = next + 1;
	const tok = state.push('pages_block', '', 0);
	tok.block = true;
	tok.content = content.replace(/\n$/, '');
	tok.map = [startLine, next + 1];
	return true;
}

/**
 * A fenced ```database block. Its body names the collection; the service renders the table from
 * the store, so the page never duplicates the data. Same token mechanics as `pages`.
 */
function databaseBlockRule(state: any, startLine: number, endLine: number, silent: boolean): boolean {
	let pos = state.bMarks[startLine] + state.tShift[startLine];
	const max = state.eMarks[startLine];
	if (state.sCount[startLine] - state.blkIndent >= 4) return false;
	const line = state.src.slice(pos, max);
	const open = /^(```+|~~~+)\s*database\s*$/.exec(line);
	if (!open) return false;
	const fence = open[1][0];
	const markerLen = open[1].length;
	let content = '';
	let next = startLine;
	let found = false;
	for (next = startLine + 1; next < endLine; next++) {
		pos = state.bMarks[next] + state.tShift[next];
		const lineText = state.src.slice(pos, state.eMarks[next]);
		if (lineText.startsWith(fence) && new RegExp(`^${fence}{${markerLen},}\\s*$`).test(lineText)) {
			found = true;
			break;
		}
		content += lineText + '\n';
	}
	if (!found) return false;
	if (silent) return true;
	state.line = next + 1;
	const tok = state.push('database_block', '', 0);
	tok.block = true;
	tok.content = content.replace(/\n$/, '');
	tok.map = [startLine, next + 1];
	return true;
}

function resolveUrl(url: string, dir: string): string {
	if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) return url;
	if (url.startsWith('/')) return '/f' + url;
	const [pathPart, rest] = splitFirst(url, '#');
	const hash = rest !== undefined ? '#' + rest : '';
	const parts = (dir ? dir.split('/') : []).concat(decodeURI(pathPart).split('/'));
	const stack: string[] = [];
	for (const p of parts) {
		if (p === '..') stack.pop();
		else if (p && p !== '.') stack.push(p);
	}
	const joined = stack.join('/');
	if (/\.md$/i.test(joined)) return '/' + encodeURI(joined.replace(/\.md$/i, '')) + hash;
	return '/f/' + encodeURI(joined) + hash;
}

export function createMarkdown() {
	const md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: false });
	md.inline.ruler.before('link', 'wikilink', wikilinkRule);
	md.inline.ruler.before('text', 'tag', tagRule);
	md.inline.ruler.before('text', 'expr_chip', exprRule);
	md.inline.ruler.before('escape', 'math', mathInlineRule);
	md.inline.ruler.before('image', 'embed', embedRule);
	md.inline.ruler.before('text', 'emoji', emojiRule);
	md.use(footnote);
	md.core.ruler.push('callout', calloutRule);
	md.block.ruler.before('fence', 'math_block', mathBlockRule, {
		alt: ['paragraph', 'reference', 'blockquote', 'list']
	});
	md.block.ruler.before('fence', 'pages_block', pagesBlockRule, {
		alt: ['paragraph', 'reference', 'blockquote', 'list']
	});
	md.block.ruler.before('fence', 'database_block', databaseBlockRule, {
		alt: ['paragraph', 'reference', 'blockquote', 'list']
	});

	// collect headings (with unique slugs) and task checkboxes
	md.core.ruler.push('mdwiki_post', (state) => {
		const env = state.env as RenderEnv;
		env.headings = [];
		env.slugs = new Map();
		const toks = state.tokens;
		for (let i = 0; i < toks.length; i++) {
			const t = toks[i];
			if (t.type === 'heading_open') {
				const inline = toks[i + 1];
				const text = plainInline(inline);
				let slug = slugify(text);
				const n = env.slugs.get(slug) ?? 0;
				env.slugs.set(slug, n + 1);
				if (n > 0) slug = `${slug}-${n}`;
				t.attrSet('id', slug);
				env.headings.push({ level: Number(t.tag.slice(1)), text, slug });
			}
			if (t.type === 'list_item_open') markTask(toks, i, env, state.Token);
		}
		return true;
	});

	const r = md.renderer.rules;

	r.wikilink = (tokens, idx, _o, env: any) => {
		const { target, heading, alias } = tokens[idx].meta as unknown as WikiLink;
		(env.links ??= []).push({ target, heading, alias });
		const resolved = target ? (env.resolve?.(target) ?? null) : env.dir !== undefined ? '' : null;
		const frag = heading ? '#' + slugify(heading) : '';
		if (target === '') return `<a class="wikilink" href="${frag}">${escapeHtml(alias ?? `#${heading}`)}</a>`;
		// show the page name, not the raw target path; an explicit alias always wins
		const name = resolved && env.label ? env.label(resolved) : target;
		const label = alias ?? (heading ? `${name} › ${heading}` : name);
		const full = resolved ?? target.replace(/^\//, '');
		const title = heading ? `${full} → ${heading}` : full;
		if (resolved) {
			const href = '/' + encodeURI(resolved) + frag;
			return `<a class="wikilink" href="${href}" title="${escapeHtml(title)}">${escapeHtml(label)}</a>`;
		}
		const href = '/' + encodeURI(target.replace(/^\//, ''));
		return `<a class="wikilink missing" href="${href}" title="Page does not exist yet: ${escapeHtml(full)}">${escapeHtml(label)}</a>`;
	};

	r.tag = (tokens, idx, _o, env: any) => {
		const name = tokens[idx].content;
		(env.tags ??= new Set()).add(name);
		return `<a class="tag" href="/tag/${encodeURI(name)}">#${escapeHtml(name)}</a>`;
	};

	r.embed = (tokens, idx, _o, env: any) => {
		const { target, heading } = tokens[idx].meta as unknown as EmbedRef;
		// ![[picture.png]] is an image, anything else is a page
		if (/\.(png|jpe?g|gif|svg|webp|avif)$/i.test(target)) {
			return `<img src="${escapeHtml(resolveUrl(target, env.dir ?? ''))}" alt="${escapeHtml(target)}" loading="lazy">`;
		}
		const list = (env.embeds ??= []);
		list.push({ target, heading });
		return `<!--embed:${list.length - 1}-->`;
	};

	r.callout_open = (tokens, idx) => {
		const { kind, raw, fold, title } = tokens[idx].meta as { kind: string; raw: string; fold?: string; title: string };
		const head = `<span class="callout-icon" aria-hidden="true"></span><span class="callout-name">${escapeHtml(title)}</span>`;
		const cls = `callout callout-${kind}`;
		if (fold) return `<details class="${cls}" data-callout="${escapeHtml(raw)}"${fold === '+' ? ' open' : ''}><summary class="callout-title">${head}</summary><div class="callout-body">\n`;
		return `<div class="${cls}" data-callout="${escapeHtml(raw)}"><div class="callout-title">${head}</div><div class="callout-body">\n`;
	};
	r.callout_close = (tokens, idx) => (tokens[idx].meta as { fold?: string }).fold ? '</div></details>\n' : '</div></div>\n';

	r.expr_chip = (tokens, idx, _o, env: any) => {
		const content = tokens[idx].content as string;
		// 1. the four `kb.*` presets have priority and stay unchanged
		const w = matchWidget(content);
		if (w) {
			const list = (env.widgets ??= []);
			list.push(w);
			return `<!--widget:${list.length - 1}-->`;
		}
		const inner = content.slice(2, -1).trim();
		// 2. a body that mentions a `kb.` call (a Lua remnant) stays quiet
		if (/\bkb\./.test(inner)) return chipHtml(content);
		// 3. the rest is parsed with the new grammar; a parse failure stays quiet
		let placeholder = false;
		let usesToday = false;
		try {
			usesToday = parseExpr(inner).usesToday;
			placeholder = true;
		} catch (err) {
			// an over-long / too-deep body is a real expression that failed: let it become a red chip
			placeholder = err instanceof ExprRuntimeError;
		}
		if (!placeholder) return chipHtml(content);
		const list = (env.exprs ??= []);
		list.push({ source: inner, usesToday });
		return `<!--expr:${list.length - 1}-->`;
	};
	const chipHtml = (content: string) =>
		`<span class="chip inert" title="${escapeHtml(content)}">expression · not run</span>`;

	r.math = (tokens, idx, _o, env: any) => {
		(env.usedClient ??= new Set()).add('katex');
		const t = tokens[idx];
		const display = (t.meta as { display: boolean }).display;
		const tag = display ? 'div' : 'span';
		return `<${tag} class="math ${display ? 'display' : 'inline'}" data-diagram="katex">${escapeHtml(t.content)}</${tag}>${t.block ? '\n' : ''}`;
	};

	r.fence = (tokens, idx, _o, env: any) => {
		const t = tokens[idx];
		const lang = t.info.trim().split(/\s+/)[0].toLowerCase();
		const code = t.content;
		if (INERT_FENCES.has(lang)) {
			const lines = code.split('\n').length - 1;
			const label = lines === 1 ? '1 line' : `${lines} lines`;
			return (
				`<details class="chip-block inert"><summary><span class="chip inert">${escapeHtml(lang)} · not run</span><span class="chip-meta">${label}, click to read</span></summary>` +
				`<pre><code>${escapeHtml(code)}</code></pre></details>\n`
			);
		}
		const dia = lang ? diagramForLang(lang) : undefined;
		if (dia) {
			(env.usedClient ??= new Set()).add(dia.id);
			const tag = dia.id === 'katex' ? 'div class="math display"' : 'div class="diagram"';
			return `<${tag} data-diagram="${dia.id}"><pre class="diagram-src">${escapeHtml(code)}</pre></${tag.split(' ')[0]}>\n`;
		}
		let inner: string;
		let cls = '';
		if (lang && hljs.getLanguage(lang)) {
			inner = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
			cls = ` class="hljs language-${escapeHtml(lang)}"`;
		} else {
			inner = escapeHtml(code);
		}
		return `<pre><code${cls}${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}>${inner}</code></pre>\n`;
	};

	// a `pages` block: collect the body and drop a placeholder the service fills from the index
	r.pages_block = (tokens, idx, _o, env: any) => {
		const list = (env.pagesBlocks ??= []);
		list.push({ source: tokens[idx].content });
		return `<!--pages:${list.length - 1}-->\n`;
	};

	// a `database` block: an embed of one collection, filled from the store by the service
	r.database_block = (tokens, idx, _o, env: any) => {
		const list = (env.databaseBlocks ??= []);
		list.push({ source: tokens[idx].content });
		return `<!--database:${list.length - 1}-->\n`;
	};

	const defaultLinkOpen = r.link_open ?? ((t, i, o, _e, s) => s.renderToken(t, i, o));
	r.link_open = (tokens, idx, opts, env: any, self) => {
		const t = tokens[idx];
		const href = String(t.attrGet('href') ?? '');
		if (/^https?:\/\//i.test(href)) {
			t.attrSet('target', '_blank');
			t.attrSet('rel', 'noopener noreferrer');
		} else if (!/^(mailto:|tel:|#)/i.test(href)) {
			t.attrSet('href', resolveUrl(href, env.dir ?? ''));
		}
		return defaultLinkOpen(tokens, idx, opts, env, self);
	};
	const defaultImage = r.image!;
	r.image = (tokens, idx, opts, env: any, self) => {
		const t = tokens[idx];
		const src = String(t.attrGet('src') ?? '');
		t.attrSet('src', resolveUrl(src, env.dir ?? ''));
		t.attrSet('loading', 'lazy');
		return defaultImage(tokens, idx, opts, env, self);
	};

	r.task_checkbox = (tokens, idx) => {
		const { checked, line } = tokens[idx].meta as { checked: boolean; line: number };
		return `<input type="checkbox" class="task" data-line="${line}" disabled${checked ? ' checked' : ''}> `;
	};

	// Tables with three or more columns get their own class: on phones they scroll sideways
	// with readable columns, while two-column key/value tables should keep fitting the width.
	md.core.ruler.after('inline', 'table_columns', (state) => {
		const tokens = state.tokens;
		for (let i = 0; i < tokens.length; i++) {
			if (tokens[i].type !== 'table_open') continue;
			let columns = 0;
			for (let j = i + 1; j < tokens.length && tokens[j].type !== 'thead_close'; j++) {
				if (tokens[j].type === 'th_open') columns++;
			}
			if (columns >= 3) tokens[i].attrSet('class', 'wide');
		}
	});

	r.table_open = (tokens, idx) => {
		const cls = tokens[idx].attrGet('class');
		return `<div class="table-wrap"><table${cls ? ` class="${cls}"` : ''}>\n`;
	};
	r.table_close = () => '</table></div>\n';
	// numbers and dates stay on one line on phones, prose cells keep wrapping
	r.td_open = (tokens, idx, opts, env, self) => {
		const cell = tokens[idx + 1];
		const text = cell?.type === 'inline' ? cell.content.trim() : '';
		if (!text) return self.renderToken(tokens, idx, opts);
		if (NUMERIC_CELL.test(text)) tokens[idx].attrSet('class', 'num');
		else if (text.length > 24) tokens[idx].attrSet('class', 'long');
		return self.renderToken(tokens, idx, opts);
	};

	return md;
}

/** Cells that hold only numbers, dates, amounts or IDs: safe to keep on one line. */
const NUMERIC_CELL = /^[\d][\d\s.,:;/\u2013\u2014-]{0,23}(?:€|EUR|%)?$/;

function plainInline(tok: Token | undefined): string {
	if (!tok?.children) return tok?.content ?? '';
	return tok.children
		.map((c) => {
			if (c.type === 'wikilink') {
				const m = c.meta as unknown as WikiLink;
				return m.alias ?? m.target;
			}
			if (c.type === 'tag') return '#' + c.content;
			if (c.type === 'text' || c.type === 'code_inline') return c.content;
			if (c.type === 'softbreak') return ' ';
			return '';
		})
		.join('');
}

const TASK_RE = /^\[([ xX])\][ \t]+/;

function markTask(toks: Token[], i: number, env: RenderEnv, TokenCtor: typeof Token): void {
	// list_item_open, paragraph_open, inline
	const para = toks[i + 1];
	const inline = toks[i + 2];
	if (para?.type !== 'paragraph_open' || inline?.type !== 'inline' || !inline.children?.length) return;
	const first = inline.children[0];
	if (first.type !== 'text') return;
	const m = TASK_RE.exec(first.content);
	if (!m || !inline.map) return;
	first.content = first.content.slice(m[0].length);
	const checked = m[1] !== ' ';
	const cb = new TokenCtor('task_checkbox', '', 0);
	cb.meta = { checked, line: inline.map[0] + (env.lineOffset ?? 0) };
	inline.children.unshift(cb);
	toks[i].attrJoin('class', 'task-item');
	toks[i].attrSet('data-checked', String(checked));
}

const md = createMarkdown();

export interface Analysis {
	frontmatter: Record<string, unknown>;
	frontmatterError?: string;
	tags: string[];
	links: WikiLink[];
	headings: { level: number; text: string; slug: string }[];
	text: string;
	/** text split at headings, for section-aware search */
	sections: { heading: string; slug: string; text: string }[];
}

function inlineText(tok: Token): string {
	if (!tok.children) return tok.content;
	return tok.children
		.map((c) => {
			switch (c.type) {
				case 'text':
				case 'code_inline':
					return c.content;
				case 'wikilink': {
					const m = c.meta as unknown as WikiLink;
					return m.alias ?? m.target;
				}
				case 'tag':
					return '#' + c.content;
				case 'softbreak':
				case 'hardbreak':
					return '\n';
				default:
					return '';
			}
		})
		.join('');
}

/** Parses once (no rendering) and extracts everything the index needs. */
export function analyze(raw: string): Analysis {
	const fm = parseFrontmatter(raw);
	const env: RenderEnv = { lineOffset: fm.lineOffset, links: [], tags: new Set() };
	const tokens = md.parse(fm.body, env as never);
	// the wikilink/tag renderers collect into env; run the lightweight collection by walking tokens
	const links: WikiLink[] = [];
	const tags = new Set(frontmatterTags(fm.data));
	const parts: string[] = [];
	const headingList = env.headings ?? [];
	const sections: { heading: string; slug: string; parts: string[] }[] = [{ heading: '', slug: '', parts: [] }];
	let headingIdx = 0;
	let startsSection = false;
	const add = (text: string) => {
		parts.push(text);
		sections[sections.length - 1].parts.push(text);
	};
	for (const t of tokens) {
		if (t.type === 'heading_open') startsSection = true;
		if (t.type === 'inline') {
			if (startsSection) {
				const h = headingList[headingIdx++];
				sections.push({ heading: h?.text ?? '', slug: h?.slug ?? '', parts: [] });
				startsSection = false;
			}
			add(inlineText(t));
			for (const c of t.children ?? []) {
				if (c.type === 'wikilink') links.push(c.meta as unknown as WikiLink);
				else if (c.type === 'embed') links.push(c.meta as unknown as WikiLink);
				else if (c.type === 'tag') tags.add(c.content);
			}
		} else if (t.type === 'fence' && !INERT_FENCES.has(t.info.trim().split(/\s+/)[0].toLowerCase())) {
			add(t.content);
		} else if (t.type === 'math') add(t.content);
	}
	return {
		frontmatter: fm.data,
		frontmatterError: fm.error,
		tags: [...tags],
		links,
		headings: env.headings ?? [],
		text: parts.join('\n'),
		sections: sections.map((x) => ({ heading: x.heading, slug: x.slug, text: x.parts.join('\n') })).filter((x) => x.text || x.heading)
	};
}

export interface Rendered {
	html: string;
	widgets: Widget[];
	pagesBlocks: PagesBlock[];
	databaseBlocks: DatabaseBlock[];
	exprs: ExprSource[];
	embeds: EmbedRef[];
	usedClient: string[];
	headings: { level: number; text: string; slug: string }[];
}

export function renderBody(body: string, env: RenderEnv): Rendered {
	const html = md.render(body, env as never);
	return {
		html,
		widgets: env.widgets ?? [],
		pagesBlocks: env.pagesBlocks ?? [],
		databaseBlocks: env.databaseBlocks ?? [],
		exprs: env.exprs ?? [],
		embeds: env.embeds ?? [],
		usedClient: [...(env.usedClient ?? [])],
		headings: env.headings ?? []
	};
}

/**
 * The source lines under the heading `heading` (the heading line itself excluded), up to the next
 * heading of the same or a higher level. Null when the page has no such heading.
 */
export function sectionOf(body: string, heading: string): string | null {
	const toks = md.parse(body, {} as never);
	const want = slugify(heading);
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		if (t.type !== 'heading_open' || !t.map || slugify(plainInline(toks[i + 1])) !== want) continue;
		const level = Number(t.tag.slice(1));
		const next = toks.slice(i + 1).find((x) => x.type === 'heading_open' && x.map && Number(x.tag.slice(1)) <= level);
		return body.split('\n').slice(t.map[1], next?.map?.[0]).join('\n');
	}
	return null;
}

export function wordCount(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	let count = 0;
	for (const _ of trimmed.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)) count++;
	return count;
}

export function readingTimeMinutes(words: number): number {
	if (words <= 0) return 0;
	return Math.max(1, Math.ceil(words / 200));
}

export { escapeHtml };
