/**
 * Lexical search for the wiki: tokenizer, light German stemming, compound
 * splitting, BM25 over sections and query semantics (AND, then OR, then fuzzy).
 *
 * Everything here is plain TypeScript without dependencies; the index is built
 * in memory from the parsed pages and rebuilt whenever the space changes.
 *
 * Collection rows are indexed into the same structure as a separate document
 * set (`indexRows` / `rankRows`). Corpus statistics (df, vocab, avgLen) stay
 * page-only, so feeding rows never changes a page score: rows are ranked as
 * guests on the page scale and merged into one result list.
 */

export interface SearchPageInput {
	path: string;
	title: string;
	tags: string[];
	headings: { level: number; text: string }[];
	sections: { heading: string; slug: string; text: string }[];
	text: string;
	mtimeMs: number;
	hidden: boolean;
}

/** One collection row as the store hands it to the index (mapped in service.ts). */
export interface SearchRowInput {
	collectionId: string;
	collectionName: string;
	rowId: string;
	/** value of the collection's title property */
	title: string;
	/** one entry per non-empty cell; the property name gives the snippet its context */
	fields: { property: string; text: string }[];
	/** monotonic sequence within the index for deterministic tie-breaking */
	seq?: number;
	updatedMs: number;
}

/** Identity of a matched row, so the hit can be opened directly. */
export interface RowHit {
	collectionId: string;
	collectionName: string;
	rowId: string;
	/** property whose text matched best; '' when only title or collection name matched */
	property: string;
	/** direct-open link into the collection view */
	href: string;
}

/** The single builder of the row deep-link scheme (used by every row hit). */
export function rowHref(collectionId: string, rowId: string): string {
	return `/databases/${encodeURIComponent(collectionId)}?edit=${encodeURIComponent(rowId)}`;
}

export interface SearchHit {
	path: string;
	title: string;
	folder: string;
	tags: string[];
	/** visibility layer of the page (reading / working / config) */
	layer: string;
	section: { heading: string; slug: string };
	snippet: string;
	terms: string[];
	score: number;
	/** set on collection-row hits: then `path` is '', `tags` empty and `folder` the collection name */
	row?: RowHit;
}

export interface SearchResult {
	query: string;
	terms: string[];
	filters: { tags: string[]; folders: string[] };
	/** pages + matched rows */
	total: number;
	/** how many of the matched documents are collection rows */
	rows: number;
	results: SearchHit[];
	per_page: { path: string; count: number; layer: string }[];
	facets: { folders: { name: string; count: number }[]; tags: { name: string; count: number }[] };
	/** how the query was answered: all terms, some terms, or typo tolerance */
	mode: 'and' | 'or' | 'fuzzy';
}

// ---- tokenizer ------------------------------------------------------------------------

const UMLAUTS: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' };

/** Lower-cases and folds German umlauts for matching only; display text is untouched. */
export function fold(text: string): string {
	return text.normalize('NFC').toLowerCase().replace(/[äöüß]/g, (c) => UMLAUTS[c]);
}

const WORD = /[\p{L}\p{N}]+/gu;

/** Surface tokens of a text: unicode words, folded, numbers and single letters kept. */
export function words(text: string): string[] {
	const out: string[] = [];
	for (const m of fold(text).matchAll(WORD)) {
		const w = m[0];
		if (w.length > 1 || /\d/.test(w) || /\p{L}/u.test(w)) out.push(w);
	}
	return out;
}

const SUFFIXES = ['ungen', 'ung', 'keit', 'heit', 'lich', 'isch', 'est', 'et', 'en', 'er', 'es', 'em', 'e', 'n', 's'];

/**
 * Light German suffix stripping: enough to match "Rente"/"Renten" and
 * "Versicherung"/"Versicherungen" without a snowball implementation.
 * Words of four letters or fewer stay as they are, and a stem never gets
 * shorter than four letters, which keeps "Haus" and "Kind" intact.
 */
export function stem(word: string): string {
	if (word.length < 5) return word;
	for (const suffix of SUFFIXES) {
		if (!word.endsWith(suffix)) continue;
		const rest = word.slice(0, -suffix.length);
		if (rest.length >= 4) return rest;
	}
	return word;
}

export function tokenize(text: string): string[] {
	return words(text).map(stem);
}

/** Function words that would otherwise force an impossible AND; they stay in the index. */
const STOPWORDS = new Set(
	`
	aber alle allem allen aller alles als also am an ander andere anderem anderen anderer anderes anderm andern anderr
	anders auch auf aus bei bin bis bist da damit dann der den des dem die das dass daß derselbe derselben denselben
	dieser diese dieses diesem diesen dich dir du dies doch dort durch ein eine einem einen einer eines einig einige
	einigem einigen einiger einiges einmal er es etwas euer eure eurem euren eurer eures für gegen gewesen hab habe haben
	hat hatte hatten hier hin hinter ich ihm ihn ihnen ihr ihre ihrem ihren ihrer ihres im in indem ins ist jede jedem
	jeden jeder jedes jene jenem jenen jener jenes jetzt kann kannst können könnte machen man manche manchem manchen
	manncher manches mein meine meinem meinen meiner meines mich mir mit muss musst müssen müßt nach nicht nichts noch
	nun nur ob oder ohne sehr sein seine seinem seinen seiner seines selbst sich sie sind so solche solchem solchen
	solcher solches soll sollen sollte sondern sonst über um und uns unser unsere unserem unseren unserer unseres unter
	viel vom von vor war waren warst was weg weil weiter welche welchem welchen welcher welches wenn werde werden wie
	wieder will wir wird wirst wo wollen wollte würde würden zu zum zur zwar zwischen
	`
		.trim()
		.split(/\s+/)
);

/** Drops function words from a query, but never all of them. */
export function queryTerms(termList: string[]): string[] {
	const content = termList.filter((t) => !STOPWORDS.has(t));
	return content.length ? content : termList;
}

// ---- index ----------------------------------------------------------------------------

interface Section {
	path: string;
	heading: string;
	slug: string;
	text: string;
	/** stemmed tokens in reading order, for phrases and proximity */
	tokens: string[];
	/** O(1) lookup set over `tokens` (unstemmed-compound splits excluded, matching `tokens.includes`) */
	tokenSet: Set<string>;
	/** tokens per sentence, so a phrase cannot span a sentence break */
	sentences: string[][];
	/** stemmed token -> weighted term frequency */
	tf: Map<string, number>;
	len: number;
}

interface PageIndex {
	hits: SearchPageInput[];
	/** section index lists per page */
	pages: { page: SearchPageInput; sections: number[]; titleTerms: string[]; tagTerms: string[]; pathTerms: string[] }[];
}

export interface SearchIndex {
	sections: Section[];
	byPage: PageIndex['pages'];
	pages: SearchPageInput[];
	/** corpus statistics (df, vocab, avgLen) are page-only; rows never contribute */
	df: Map<string, number>;
	vocab: Map<string, number>;
	avgLen: number;
	/** title terms per page, used for field boosts */
	titles: string[][];
	/** indexed collection rows, keyed by collection; a separate document set */
	rowDocs: Map<string, SearchRowDoc[]>;
	/** inverted posting list: stemmed term -> page indices in `byPage` */
	pagePostings: Map<string, Set<number>>;
	/** inverted posting list: stemmed term -> collectionId -> rowDocs */
	rowPostings: Map<string, Map<string, SearchRowDoc[]>>;
	/** memoized compound splits for the current corpus vocabulary */
	compoundCache: Map<string, string[] | null>;
	/** monotonic sequence assigned to row documents for deterministic tie-breaking */
	nextRowSeq: number;
	buildMs: number;
}

const FIELD_WEIGHT = { title: 4.5, heading: 1.8, tags: 1.6, path: 0.7 };

/** Indexed row shape; internal to the index (write through `indexRows`, read through `rankRows`). */
export interface SearchRowDoc {
	collectionId: string;
	collectionName: string;
	rowId: string;
	title: string;
	/** body text: one `property: value` line per non-empty cell; snippets keep this surface */
	body: string;
	/** stemmed terms per field text, so a hit can name the property that matched */
	fieldTerms: { property: string; tokens: Set<string> }[];
	titleTerms: string[];
	collectionTerms: string[];
	tokens: string[];
	sentences: string[][];
	tf: Map<string, number>;
	len: number;
	/** monotonic sequence within the index for deterministic tie-breaking */
	seq?: number;
	updatedMs: number;
}

/**
 * Splits a compound into two or three parts that all exist in the corpus
 * vocabulary (`arzt|termin`, `steuer|erklaerung`, `kranken|versicherung`).
 * Prefers the split whose parts are the most common, so "gesundheit" does not
 * become "gesund|heit" when "heit" never occurs on its own.
 */
const known = (vocab: Map<string, number>, part: string) => vocab.has(part) || vocab.has(stem(part));

export function splitCompound(word: string, vocab: Map<string, number>, minPart = 3): string[] | null {
	if (word.length < 2 * minPart + 1) return null;
	let best: { parts: string[]; score: number } | null = null;
	const consider = (parts: string[]) => {
		if (parts.some((p) => p.length < minPart)) return;
		let score = 0;
		for (const p of parts) {
			const n = vocab.get(p) ?? vocab.get(stem(p)) ?? 0;
			if (!n) return;
			score += Math.log2(1 + n);
		}
		// fewer parts win ties, more common parts win in general
		score -= (parts.length - 2) * 0.5;
		if (!best || score > best.score) best = { parts, score };
	};
	for (let i = minPart; i <= word.length - minPart; i++) {
		const left = word.slice(0, i);
		const right = word.slice(i);
		if (known(vocab, left) && known(vocab, right)) consider([left, right]);
		// three parts: only where the two-part split did not work out
		for (let j = minPart; j <= right.length - minPart; j++) {
			const mid = right.slice(0, j);
			const last = right.slice(j);
			if (known(vocab, left) && known(vocab, mid) && known(vocab, last)) consider([left, mid, last]);
		}
	}
	return best ? (best as { parts: string[] }).parts : null;
}

function splitCompoundMemo(word: string, vocab: Map<string, number>, cache: Map<string, string[] | null>): string[] | null {
	const cached = cache.get(word);
	if (cached !== undefined) return cached;
	const res = splitCompound(word, vocab);
	cache.set(word, res);
	return res;
}

function addPagePosting(postings: Map<string, Set<number>>, term: string, pageIdx: number): void {
	let set = postings.get(term);
	if (!set) postings.set(term, (set = new Set()));
	set.add(pageIdx);
}

/** Builds the BM25 index in two passes: vocabulary first, then weighted postings. */
export function buildIndex(pages: SearchPageInput[], now = Date.now()): SearchIndex {
	const t0 = now;
	const sections: Section[] = [];
	const byPage: PageIndex['pages'] = [];
	const vocab = new Map<string, number>();
	const titles: string[][] = [];
	const compoundCache = new Map<string, string[] | null>();
	const pagePostings = new Map<string, Set<number>>();

	// pass 1: vocabulary (folded, unstemmed) so compound splits test real words
	for (const p of pages) {
		const add = (w: string) => {
			vocab.set(w, (vocab.get(w) ?? 0) + 1);
			const st = stem(w);
			if (st !== w) vocab.set(st, (vocab.get(st) ?? 0) + 1);
		};
		for (const w of words(p.title)) add(w);
		for (const t of p.tags) for (const w of words(t)) add(w);
		for (const s of p.sections) for (const w of words(s.text)) add(w);
	}

	// pass 2: postings; compounds also contribute their parts, at a lower weight
	for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
		const p = pages[pageIdx];
		const sectionIds: number[] = [];
		const rawSections = p.sections.length ? p.sections : [{ heading: '', slug: '', text: p.text }];
		for (const s of rawSections) {
			const surface = words(s.text);
			const tokens = surface.map(stem);
			const sentences = s.text
				.split(/(?:[.!?;:…]|\n)+/)
				.map((chunk) => words(chunk).map(stem))
				.filter((chunk) => chunk.length);
			const tf = new Map<string, number>();
			for (let i = 0; i < tokens.length; i++) {
				const t = tokens[i];
				tf.set(t, (tf.get(t) ?? 0) + 1);
				const parts = splitCompoundMemo(surface[i], vocab, compoundCache);
				if (parts) for (const part of parts) tf.set(stem(part), (tf.get(stem(part)) ?? 0) + 0.5);
			}
			for (const t of tf.keys()) addPagePosting(pagePostings, t, pageIdx);
			sectionIds.push(sections.length);
			sections.push({ path: p.path, heading: s.heading, slug: s.slug, text: s.text, tokens, tokenSet: new Set(tokens), sentences, tf, len: Math.max(tokens.length, 1) });
		}
		const titleTerms = p.title ? tokenize(p.title) : [];
		const tagTerms = p.tags.flatMap(tokenize);
		const pathTerms = tokenize(p.path.replace(/\//g, ' '));
		for (const t of titleTerms) addPagePosting(pagePostings, t, pageIdx);
		for (const t of tagTerms) addPagePosting(pagePostings, t, pageIdx);
		for (const t of pathTerms) addPagePosting(pagePostings, t, pageIdx);
		titles.push(titleTerms);
		byPage.push({
			page: p,
			sections: sectionIds,
			titleTerms,
			tagTerms,
			pathTerms
		});
	}

	const df = new Map<string, number>();
	for (const s of sections) for (const t of s.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
	const avgLen = sections.reduce((n, s) => n + s.len, 0) / Math.max(sections.length, 1);
	return {
		sections,
		byPage,
		pages,
		df,
		vocab,
		avgLen,
		titles,
		rowDocs: new Map(),
		pagePostings,
		rowPostings: new Map(),
		compoundCache,
		nextRowSeq: 0,
		buildMs: Date.now() - t0
	};
}

// ---- rows ------------------------------------------------------------------------

function rowTermsOf(doc: SearchRowDoc): Set<string> {
	const terms = new Set<string>();
	for (const t of doc.tf.keys()) terms.add(t);
	for (const t of doc.titleTerms) terms.add(t);
	for (const t of doc.collectionTerms) terms.add(t);
	return terms;
}

function removeRowPostings(index: SearchIndex, collectionId: string, oldDocs: SearchRowDoc[] | undefined): void {
	if (!oldDocs?.length) return;
	const seen = new Set<string>();
	for (const doc of oldDocs) {
		for (const t of rowTermsOf(doc)) {
			if (seen.has(t)) continue;
			seen.add(t);
			const colMap = index.rowPostings.get(t);
			if (!colMap) continue;
			colMap.delete(collectionId);
			if (colMap.size === 0) index.rowPostings.delete(t);
		}
	}
}

/**
 * Replaces the row documents of one collection (`null` removes it). The write is delete-then-insert
 * in a dedicated map, so it is idempotent: the same input twice leaves the index unchanged. It never
 * touches df, vocab or avgLen, which keeps page scores byte-identical with and without rows.
 */
export function indexRows(index: SearchIndex, collectionId: string, rows: SearchRowInput[] | null): void {
	if (typeof collectionId !== 'string' || !collectionId) throw new Error('indexRows: collectionId must be a non-empty string');
	const prev = index.rowDocs.get(collectionId);
	if (rows === null) {
		removeRowPostings(index, collectionId, prev);
		index.rowDocs.delete(collectionId);
		return;
	}
	if (!Array.isArray(rows)) throw new Error(`indexRows: rows of "${collectionId}" must be an array or null`);
	removeRowPostings(index, collectionId, prev);
	const docs = rows.map((row) => rowDocOf(index, collectionId, row));
	index.rowDocs.delete(collectionId); // delete-then-insert keeps the Map order deterministic
	if (docs.length) {
		index.rowDocs.set(collectionId, docs);
		for (const doc of docs) {
			for (const t of rowTermsOf(doc)) {
				let colMap = index.rowPostings.get(t);
				if (!colMap) index.rowPostings.set(t, (colMap = new Map()));
				let list = colMap.get(collectionId);
				if (!list) colMap.set(collectionId, (list = []));
				list.push(doc);
			}
		}
	}
}

/** Builds one guest document: body of `property: value` lines, compounds at half weight like pages. */
function rowDocOf(index: SearchIndex, collectionId: string, row: SearchRowInput): SearchRowDoc {
	if (!row || typeof row.rowId !== 'string' || !row.rowId) throw new Error(`indexRows: row of "${collectionId}" needs a rowId`);
	if (typeof row.collectionId !== 'string' || row.collectionId !== collectionId) {
		throw new Error(`indexRows: row "${row.rowId}" belongs to collection "${row.collectionId}", not "${collectionId}"`);
	}
	if (typeof row.collectionName !== 'string' || typeof row.title !== 'string' || !Array.isArray(row.fields)) {
		throw new Error(`indexRows: malformed input for row "${row.rowId}"`);
	}
	const fieldTerms: { property: string; tokens: Set<string> }[] = [];
	const lines: string[] = [];
	for (const field of row.fields) {
		if (!field || typeof field.property !== 'string' || typeof field.text !== 'string') throw new Error(`indexRows: malformed field in row "${row.rowId}"`);
		const text = field.text.replace(/\s+/g, ' ').trim();
		if (!text) continue;
		lines.push(`${field.property}: ${text}`);
		fieldTerms.push({ property: field.property, tokens: new Set(tokenize(text)) });
	}
	const body = lines.join('\n');
	const surface = words(body);
	const tokens = surface.map(stem);
	const tf = new Map<string, number>();
	for (let i = 0; i < tokens.length; i++) {
		tf.set(tokens[i], (tf.get(tokens[i]) ?? 0) + 1);
		const parts = splitCompoundMemo(surface[i], index.vocab, index.compoundCache);
		if (parts) for (const part of parts) tf.set(stem(part), (tf.get(stem(part)) ?? 0) + 0.5);
	}
	const updatedMs = Number(row.updatedMs);
	return {
		collectionId,
		collectionName: row.collectionName,
		rowId: row.rowId,
		title: row.title,
		body,
		fieldTerms,
		titleTerms: tokenize(row.title),
		collectionTerms: tokenize(row.collectionName),
		tokens,
		sentences: body.split('\n').map((line) => tokenize(line)).filter((t) => t.length),
		tf,
		len: Math.max(tokens.length, 1),
		seq: index.nextRowSeq++,
		updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0
	};
}

/** A row document that matched the query, scored on the page scale. */
export interface RowScored {
	doc: SearchRowDoc;
	score: number;
	/** how many query concepts matched */
	covered: number;
	/** every quoted phrase was found */
	phrasesOk: boolean;
	/** property whose text carried the most matches; '' when only title or collection name matched */
	property: string;
	/** stemmed forms that matched, resolved to surface words when the hit is built */
	highlight: Set<string>;
}

/**
 * Ranks row documents as guests on the page scale: the same idf and bm25, measured against the
 * page avgLen (short rows saturate on one hit, which is the wanted exact-value behaviour), title
 * match at FIELD_WEIGHT.title, collection-name match at FIELD_WEIGHT.path, and coverage and phrase
 * handling as in rank(). The corpus statistics are read, never written.
 */
export function rankRows(
	index: SearchIndex,
	concepts: Concept[],
	phrases: string[][],
	dbFilters: string[] = []
): RowScored[] {
	if (!concepts.length && !phrases.length) return [];
	const candidates = new Set<SearchRowDoc>();
	const seedTerms = concepts.length ? concepts.flatMap((c) => c.parts) : phrases[0] ?? [];
	for (const term of seedTerms) {
		const colMap = index.rowPostings.get(term);
		if (!colMap) continue;
		for (const docs of colMap.values()) {
			for (const doc of docs) candidates.add(doc);
		}
	}
	if (!candidates.size) return [];
	const out: RowScored[] = [];
	const phraseIdf = phrases.map((p) => p.reduce((n, t) => n + idf(index, t), 0));
	const matchDb = dbFilters.length
		? (doc: SearchRowDoc) => {
				const name = doc.collectionName.toLowerCase();
				return dbFilters.every((f) => name.includes(f));
			}
		: null;
	for (const doc of candidates) {
		if (matchDb && !matchDb(doc)) continue;
		let score = 0;
		let covered = 0;
		let phraseOk = true;
		const propertyHits = new Map<string, number>();
		const highlight = new Set<string>();

		for (const concept of concepts) {
			const partIdf = concept.parts.map((t) => idf(index, t));
			const partBest = concept.parts.map(() => 0);
			let total = 0;
			for (let i = 0; i < concept.parts.length; i++) {
				const tf = doc.tf.get(concept.parts[i]);
				if (!tf) continue;
				const sc = bm25(tf, doc.len, index.avgLen, partIdf[i]);
				total += sc;
				if (sc > partBest[i]) partBest[i] = sc;
			}
			// the parts of a compound may sit in different cells; together they beat one mention
			let best = total;
			if (concept.parts.length > 1) best = Math.max(best, 1.05 * partBest.reduce((a, b) => a + b, 0));
			const inTitle = intersects(doc.titleTerms, concept.parts);
			const inCollection = intersects(doc.collectionTerms, concept.parts);
			let fieldScore = 0;
			if (inTitle) fieldScore += FIELD_WEIGHT.title * avgIdf(partIdf);
			if (inCollection) fieldScore += FIELD_WEIGHT.path * avgIdf(partIdf);
			if (!(best > 0 || inTitle || inCollection)) continue;
			covered++;
			const partsHit = concept.parts.filter((part) => doc.titleTerms.includes(part) || doc.collectionTerms.includes(part) || doc.tf.has(part)).length;
			const partFactor = concept.parts.length > 1 ? 1 + 0.6 * (partsHit - 1) : 1;
			score += (best + fieldScore) * partFactor;
			for (const part of concept.parts) if (index.df.has(part)) highlight.add(part);
			for (const surface of concept.surface) highlight.add(surface);
			for (const field of doc.fieldTerms) {
				if (concept.parts.some((part) => field.tokens.has(part))) {
					propertyHits.set(field.property, (propertyHits.get(field.property) ?? 0) + 1);
				}
			}
		}

		// quoted phrases must occur verbatim in the title or one field line
		for (let i = 0; i < phrases.length; i++) {
			const phrase = phrases[i];
			const inTitle = containsSequence(doc.titleTerms, phrase);
			const inBody = doc.sentences.some((sent) => containsSequence(sent, phrase));
			if (!inTitle && !inBody) {
				phraseOk = false;
				break;
			}
			score += 6 + phraseIdf[i] * 1.5;
			for (const t of phrase) highlight.add(t);
		}
		if (!phraseOk) continue; // quoted phrases are not negotiable
		if (covered === 0 && !phrases.length) continue;

		const need = Math.max(concepts.length, 1);
		const coverage = covered / need;
		score *= 0.5 + 0.5 * coverage;

		let property = '';
		let bestCount = 0;
		for (const [name, n] of propertyHits) {
			if (n > bestCount) {
				bestCount = n;
				property = name;
			}
		}
		out.push({ doc, score, covered, phrasesOk: true, property, highlight });
	}
	return out.sort((a, b) => b.score - a.score || b.doc.updatedMs - a.doc.updatedMs || (a.doc.seq ?? 0) - (b.doc.seq ?? 0));
}

// ---- query ----------------------------------------------------------------------------

export interface ParsedQuery {
	terms: string[];
	tags: string[];
	folders: string[];
	phrases: string[];
}

export interface ExtendedParsedQuery extends ParsedQuery {
	excludeTags: string[];
	excludeFolders: string[];
	typeFilter: 'page' | 'row' | null;
	dbFilters: string[];
}

/** Splits a query into terms, "quoted phrases" and `#tag` / `in:folder` filters. */
export function parseQuery(q: string): ParsedQuery {
	const { terms, tags, folders, phrases } = parseSearchQuery(q);
	return { terms, tags, folders, phrases };
}

const EXCLUDE_TAG_RE = /^-(?:#|tag:)([\p{L}_][\p{L}\p{N}_\-/]*)$/u;
const BARE_EXCLUDE_TAG_RE = /^-([\p{L}_][\p{L}\p{N}_\-/]*)$/u;

/** Full query parser supporting exclusions (-#tag, -tag, -in:folder) and scope filters (type:, db:). */
export function parseSearchQuery(q: string): ExtendedParsedQuery {
	const terms: string[] = [];
	const tags: string[] = [];
	const folders: string[] = [];
	const phrases: string[] = [];
	const excludeTags: string[] = [];
	const excludeFolders: string[] = [];
	let typeFilter: 'page' | 'row' | null = null;
	const dbFilters: string[] = [];
	for (const m of q.matchAll(/"([^"]+)"|(\S+)/g)) {
		if (m[1] !== undefined) {
			phrases.push(m[1]);
			continue;
		}
		const raw = m[2].toLowerCase();
		if (raw.startsWith('#') && raw.length > 1) tags.push(raw.slice(1));
		else if (raw.startsWith('in:') && raw.length > 3) folders.push(raw.slice(3).replace(/\/+$/, ''));
		else if (raw.startsWith('-in:') && raw.length > 4) excludeFolders.push(raw.slice(4).replace(/\/+$/, ''));
		else if (raw === 'type:page' || raw === 'type:pages') typeFilter = 'page';
		else if (raw === 'type:row' || raw === 'type:rows') typeFilter = 'row';
		else if (raw.startsWith('db:') && raw.length > 3) dbFilters.push(raw.slice(3));
		else {
			const ex = EXCLUDE_TAG_RE.exec(raw) ?? BARE_EXCLUDE_TAG_RE.exec(raw);
			if (ex) excludeTags.push(ex[1]);
			else terms.push(raw);
		}
	}
	return { terms, tags, folders, phrases, excludeTags, excludeFolders, typeFilter, dbFilters };
}

/** One meaning in the query: a word, or a compound that may match by its parts. */
export interface Concept {
	parts: string[];
	surface: string[];
	weight: number;
}

function conceptsOf(term: string, vocab: Map<string, number>, cache: Map<string, string[] | null>): Concept {
	const folded = fold(term);
	const stemmed = stem(folded);
	if (vocab.has(stemmed)) return { parts: [stemmed], surface: [term], weight: 1 };
	const parts = splitCompoundMemo(folded, vocab, cache);
	if (parts) {
		const p = parts.map(stem);
		return { parts: p, surface: parts, weight: 0.85 + 0.15 * p.length };
	}
	return { parts: [stemmed], surface: [term], weight: 1 };
}

interface Scored {
	page: PageIndex['pages'][number];
	score: number;
	/** how many query concepts matched */
	covered: number;
	/** every quoted phrase was found */
	phrasesOk: boolean;
	section: number;
	/** stemmed forms that matched, resolved to surface words when the hit is built */
	highlight: Set<string>;
}

function idf(index: SearchIndex, term: string): number {
	const n = index.sections.length;
	const df = index.df.get(term) ?? 0;
	return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

const K1 = 1.2;
const B = 0.72;

/**
 * Agent helper pages: they list every category, path and rule, so their term coverage makes them
 * compete with the pages that actually explain a topic. They stay findable, but count half when
 * ranking. `includeHidden` (a caller asking for internal material) lifts the dampening.
 */
const META_WEIGHT = 0.5;

function bm25(tf: number, len: number, avgLen: number, termIdf: number): number {
	return (termIdf * (tf * (K1 + 1))) / (tf + K1 * (1 - B + (B * len) / Math.max(avgLen, 1)));
}

/**
 * Runs the ranking over the index. Filters (#tag, in:folder, exclusions, scope) are applied before
 * scoring; quoted phrases must occur verbatim. When all terms together match
 * fewer than three pages, the ranking falls back to any term with a coverage
 * penalty, and finally to fuzzy title matching.
 */
export function runSearch(
	index: SearchIndex,
	query: string,
	opts: {
		limit?: number;
		includeHidden?: boolean;
		/** include pages of the working layer (default: hidden) */
		includeWorking?: boolean;
		/** layer of a page, used for visibility and the helper-page dampening */
		layerOf?: (path: string) => string;
		/** before any layer is configured, keep the historical Intern/ helper dampening */
		legacyMetaDamping?: boolean;
		fuzzy?: (needle: string, page: SearchPageInput) => number;
		sort?: 'relevance' | 'recent';
		now?: number;
	} = {}
): SearchResult {
	const limit = opts.limit ?? 30;
	const layerOf = opts.layerOf ?? (() => 'reading');
	const parsed = parseSearchQuery(query);
	const filters = { tags: parsed.tags, folders: parsed.folders };
	const empty: SearchResult = { query, terms: [], filters, total: 0, rows: 0, results: [], per_page: [], facets: { folders: [], tags: [] }, mode: 'and' };
	const hasAnyFilter =
		parsed.terms.length ||
		parsed.phrases.length ||
		parsed.tags.length ||
		parsed.folders.length ||
		parsed.excludeTags.length ||
		parsed.excludeFolders.length ||
		parsed.dbFilters.length;
	if (!hasAnyFilter) return empty;

	const matchesPageFilters = (p: PageIndex['pages'][number]) => {
		if (p.page.hidden && !opts.includeHidden) return false;
		if (!opts.includeWorking && layerOf(p.page.path) === 'working') return false;
		const lowPath = p.page.path.toLowerCase();
		if (parsed.folders.length && !parsed.folders.every((f) => lowPath.startsWith(f + '/'))) return false;
		if (parsed.excludeFolders.length && parsed.excludeFolders.some((f) => lowPath === f || lowPath.startsWith(f + '/'))) return false;
		if (parsed.tags.length && !parsed.tags.every((t) => p.page.tags.some((x) => x.toLowerCase() === t || x.toLowerCase().startsWith(t + '/')))) return false;
		if (parsed.excludeTags.length && parsed.excludeTags.some((t) => p.page.tags.some((x) => x.toLowerCase() === t || x.toLowerCase().startsWith(t + '/')))) return false;
		return true;
	};
	let cachedAllowed: PageIndex['pages'] | null = null;
	const getAllowed = () => (cachedAllowed ??= index.byPage.filter(matchesPageFilters));

	// split query words like documents are split ("quokka-marker" -> quokka + marker)
	const concepts = queryTerms(parsed.terms.flatMap((t) => words(t))).map((t) => conceptsOf(t, index.vocab, index.compoundCache));
	const phrases = parsed.phrases.map((p) => tokenize(p)).filter((p) => p.length);
	// highlight the words the reader typed, and the compounds' parts
	const surfaceTerms = parsed.terms.length ? parsed.terms : parsed.phrases;
	if (!concepts.length && !phrases.length) {
		if (parsed.typeFilter === 'row' || parsed.dbFilters.length) return empty;
		// filter-only query: newest matching pages first
		const allowed = getAllowed();
		const hits = allowed
			.sort((a, b) => b.page.mtimeMs - a.page.mtimeMs)
			.slice(0, limit)
			.map((p) => hitOf(p, index, 1, p.sections[0] ?? 0, new Set(), layerOf));
		return finish(empty, hits, allowed, query, surfaceTerms, 'and', index, concepts, phrases, layerOf);
	}

	const skipPages = parsed.typeFilter === 'row' || (parsed.dbFilters.length > 0 && parsed.typeFilter !== 'page');
	const skipRows =
		parsed.typeFilter === 'page' ||
		parsed.tags.length > 0 ||
		parsed.folders.length > 0 ||
		parsed.excludeTags.length > 0 ||
		parsed.excludeFolders.length > 0;

	let scored: Scored[] = [];
	if (!skipPages) {
		// gather only candidate page indices from inverted posting lists
		const candidateIdxSet = new Set<number>();
		if (concepts.length) {
			for (const concept of concepts) {
				for (const part of concept.parts) {
					const set = index.pagePostings.get(part);
					if (set) for (const idx of set) candidateIdxSet.add(idx);
				}
			}
		} else if (phrases.length) {
			// phrase-only query (all words outside quotes were stopwords or absent): seed from the rarest token in phrase 0
			let bestSet: Set<number> | undefined;
			for (const t of phrases[0]) {
				const set = index.pagePostings.get(t);
				if (!set) {
					bestSet = undefined;
					break;
				}
				if (!bestSet || set.size < bestSet.size) bestSet = set;
			}
			if (bestSet) for (const idx of bestSet) candidateIdxSet.add(idx);
		}
		if (candidateIdxSet.size) {
			const sortedIdx = [...candidateIdxSet].sort((a, b) => a - b);
			const candidatePages: PageIndex['pages'] = [];
			for (const idx of sortedIdx) {
				const p = index.byPage[idx];
				if (matchesPageFilters(p)) candidatePages.push(p);
			}
			scored = dampMeta(rank(index, candidatePages, concepts, phrases), layerOf, !!opts.legacyMetaDamping);
		}
	}

	// rows join the same list as guests on the page scale; #tag and in: are page-scoped, so they exclude rows
	const rowScored = skipRows ? [] : rankRows(index, concepts, phrases, parsed.dbFilters);
	const merged = mergeRanked(scored, rowScored, opts.sort ?? 'relevance');
	let mode: SearchResult['mode'] = 'or';
	const top = merged[0];
	if (top && top.covered === concepts.length && (!top.page || top.page.phrasesOk)) mode = 'and';
	let matched = scored.map((s) => s.page);
	let hits = merged.slice(0, limit).map((m) => (m.page ? hitOf(m.page.page, index, m.page.score, m.page.section, m.page.highlight, layerOf) : rowHitOf(m.row!)));

	if (!hits.length && surfaceTerms.length && opts.fuzzy && !skipPages) {
		mode = 'fuzzy';
		const needle = surfaceTerms.join(' ');
		const candidates = getAllowed()
			.map((p) => ({ p, score: Math.max(opts.fuzzy!(needle, p.page), opts.fuzzy!(needle, { ...p.page, title: p.page.path })) }))
			.filter((c) => c.score >= 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 3);
		hits = candidates.map((c) => hitOf(c.p, index, c.score, c.p.sections[0] ?? 0, new Set(), layerOf));
		matched = candidates.map((c) => c.p);
	}
	// facets and per_page stay page-only; total counts pages + matched rows
	const result = finish(empty, hits, matched, query, surfaceTerms, mode, index, concepts, phrases, layerOf);
	result.rows = rowScored.length;
	result.total += rowScored.length;
	return result;
}

/** A candidate in the merged list: exactly one of `page` and `row` is set. */
interface Merged {
	score: number;
	covered: number;
	/** recency used for tie-breaking: page mtimeMs or row updatedMs */
	stamp: number;
	page?: Scored;
	row?: RowScored;
}

/** One ranked list over pages and rows: relevance (score first, pages win ties, then recency) or recent first. */
function mergeRanked(scored: Scored[], rows: RowScored[], sort: 'relevance' | 'recent' = 'relevance'): Merged[] {
	const all: Merged[] = [
		...scored.map((s): Merged => ({ score: s.score, covered: s.covered, stamp: s.page.page.mtimeMs, page: s })),
		...rows.map((r): Merged => ({ score: r.score, covered: r.covered, stamp: r.doc.updatedMs, row: r }))
	];
	if (sort === 'recent') {
		return all.sort((a, b) => b.stamp - a.stamp || b.score - a.score || (a.page === b.page ? 0 : a.page ? -1 : 1));
	}
	return all.sort((a, b) => b.score - a.score || (a.page === b.page ? 0 : a.page ? -1 : 1) || b.stamp - a.stamp);
}

/** Down-weights pages of the working layer (helper/editorial pages) and re-sorts. */
function dampMeta(scored: Scored[], layerOf: (path: string) => string, legacyMetaDamping: boolean): Scored[] {
	for (const s of scored) {
		const path = s.page.page.path;
		if (layerOf(path) === 'working' || (legacyMetaDamping && path.startsWith('Intern/'))) s.score *= META_WEIGHT;
	}
	return scored.sort((a, b) => b.score - a.score || b.page.page.mtimeMs - a.page.page.mtimeMs);
}

/** Ranks pages by BM25 over sections and fields, with a coverage penalty for partial matches. */
function rank(index: SearchIndex, pages: PageIndex['pages'], concepts: Concept[], phrases: string[][]): Scored[] {
	const out: Scored[] = [];
	const phraseIdf = phrases.map((p) => p.reduce((n, t) => n + idf(index, t), 0));
	for (const p of pages) {
		let score = 0;
		let covered = 0;
		let bestSection = -1;
		let bestSectionScore = 0;
		const highlight = new Set<string>();
		let phraseOk = true;

		for (const concept of concepts) {
			let best = 0;
			let total = 0;
			let at = -1;
			const partIdf = concept.parts.map((t) => idf(index, t));
			const partBest = concept.parts.map(() => 0);
			for (const sid of p.sections) {
				const s = index.sections[sid];
				let local = 0;
				for (let i = 0; i < concept.parts.length; i++) {
					const tf = s.tf.get(concept.parts[i]);
					if (!tf) continue;
					const sc = bm25(tf, s.len, index.avgLen, partIdf[i]);
					local += sc;
					if (sc > partBest[i]) partBest[i] = sc;
				}
				total += local;
				if (local > best) {
					best = local;
					at = sid;
				}
			}
			// the parts of a compound may be discussed in different sections; both together
			// are stronger evidence than one passing mention (kept slightly below a single dense section)
			if (concept.parts.length > 1) best = Math.max(best, 1.05 * partBest.reduce((a, b) => a + b, 0));
			// a page that discusses the term in several sections beats a single passing mention
			best += Math.min(best * 0.25, total * 0.2);
			// title, heading, tag and path hits count even when the body does not
			const inTitle = intersects(p.titleTerms, concept.parts);
			const inTags = intersects(p.tagTerms, concept.parts);
			const inPath = intersects(p.pathTerms, concept.parts);
			let fieldScore = 0;
			if (inTitle) fieldScore += FIELD_WEIGHT.title * avgIdf(partIdf);
			if (inTags) fieldScore += FIELD_WEIGHT.tags * avgIdf(partIdf);
			if (inPath) fieldScore += FIELD_WEIGHT.path * avgIdf(partIdf);
			let inHeading = false;
			for (const sid of p.sections) {
				const tokenSet = index.sections[sid].tokenSet;
				if (concept.parts.some((part) => tokenSet.has(part))) {
					fieldScore += FIELD_WEIGHT.heading * avgIdf(partIdf);
					inHeading = true;
					break;
				}
			}
			const matched = best > 0 || inTitle || inTags || inPath || inHeading;
			if (matched) {
				covered++;
				// matching more parts of a compound beats matching a single part
				const partsHit = concept.parts.filter(
					(part) =>
						p.titleTerms.includes(part) ||
						p.tagTerms.includes(part) ||
						p.pathTerms.includes(part) ||
						p.sections.some((sid) => index.sections[sid].tf.has(part))
				).length;
				const partFactor = concept.parts.length > 1 ? 1 + 0.6 * (partsHit - 1) : 1;
				score += (best + fieldScore) * partFactor;
				for (const part of concept.parts) if (index.df.has(part)) highlight.add(part);
				for (const surface of concept.surface) highlight.add(surface);
				if (at >= 0 && best >= bestSectionScore) {
					bestSectionScore = best;
					bestSection = at;
				}
			}
		}

		// quoted phrases must occur verbatim in the title or one section
		for (let i = 0; i < phrases.length; i++) {
			const phrase = phrases[i];
			const inTitle = containsSequence(p.titleTerms, phrase);
			let sectionAt = -1;
			for (const sid of p.sections) {
				if (index.sections[sid].sentences.some((sent) => containsSequence(sent, phrase))) {
					sectionAt = sid;
					break;
				}
			}
			if (!inTitle && sectionAt < 0) {
				phraseOk = false;
				break;
			}
			score += 6 + phraseIdf[i] * 1.5;
			if (sectionAt >= 0 && bestSection < 0) bestSection = sectionAt;
			for (const t of phrase) highlight.add(t);
		}

		if (!phraseOk) continue; // quoted phrases are not negotiable
		if (!concepts.length && !phrases.length) continue;
		if (covered === 0 && !phrases.length) continue;

		// proximity: distinct concepts close together in the same section rank higher
		const proximity = bestSection >= 0 ? proximityBoost(index.sections[bestSection].tokens, concepts) : 0;
		score += proximity;

		const need = Math.max(concepts.length, 1);
		const coverage = covered / need;
		score *= 0.5 + 0.5 * coverage;

		out.push({ page: p, score, covered, phrasesOk: phraseOk, section: bestSection >= 0 ? bestSection : (p.sections[0] ?? 0), highlight });
	}
	return out.sort((a, b) => b.score - a.score || b.page.page.mtimeMs - a.page.page.mtimeMs);
}

const intersects = (tokens: string[], parts: string[]) => parts.some((p) => tokens.includes(p));
const avgIdf = (idfs: number[]) => idfs.reduce((a, b) => a + b, 0) / Math.max(idfs.length, 1);

function containsSequence(tokens: string[], needle: string[]): boolean {
	if (!needle.length) return false;
	outer: for (let i = 0; i + needle.length <= tokens.length; i++) {
		for (let j = 0; j < needle.length; j++) if (tokens[i + j] !== needle[j]) continue outer;
		return true;
	}
	return false;
}

/** Small bonus when different concepts share a window of eight tokens. */
function proximityBoost(tokens: string[], concepts: Concept[]): number {
	if (concepts.length < 2) return 0;
	const marks = tokens.map((t) => concepts.findIndex((c) => c.parts.includes(t)));
	const window = 8;
	let best = 0;
	for (let i = 0; i < marks.length; i++) {
		if (marks[i] < 0) continue;
		const seen = new Set<number>([marks[i]]);
		for (let j = i + 1; j < Math.min(marks.length, i + window); j++) {
			if (marks[j] >= 0) seen.add(marks[j]);
		}
		best = Math.max(best, seen.size);
	}
	return best > 1 ? (best - 1) * 1.6 : 0;
}

function hitOf(page: PageIndex['pages'][number], index: SearchIndex, score: number, sectionId: number, highlight: Set<string>, layerOf: (path: string) => string): SearchHit {
	const section = index.sections[sectionId];
	const surfaces = surfaceWords(section?.text ?? page.page.text, highlight);
	return {
		path: page.page.path,
		title: page.page.title,
		folder: page.page.path.includes('/') ? page.page.path.slice(0, page.page.path.lastIndexOf('/')) : '',
		tags: page.page.tags.slice(0, 5),
		layer: layerOf(page.page.path),
		section: section ? { heading: section.heading, slug: section.slug } : { heading: '', slug: '' },
		snippet: snippetAround(section?.text ?? page.page.text, surfaces),
		terms: surfaces,
		score
	};
}

/** The row counterpart of `hitOf`: collection and row identity instead of path and section, snippet over the `property: value` body. */
function rowHitOf(r: RowScored): SearchHit {
	const surfaces = surfaceWords(r.doc.body, r.highlight);
	return {
		path: '',
		title: r.doc.title,
		folder: r.doc.collectionName,
		tags: [],
		layer: 'reading',
		section: { heading: '', slug: '' },
		snippet: snippetAround(r.doc.body, surfaces),
		terms: surfaces,
		score: r.score,
		row: {
			collectionId: r.doc.collectionId,
			collectionName: r.doc.collectionName,
			rowId: r.doc.rowId,
			property: r.property,
			href: rowHref(r.doc.collectionId, r.doc.rowId)
		}
	};
}

/** The words of `text` whose stems matched, in their original spelling, for highlighting. */
function surfaceWords(text: string, stems: Set<string>): string[] {
	const out = new Set<string>();
	for (const w of words(text)) {
		if (stems.has(stem(w))) out.add(w);
		if (out.size >= 12) break;
	}
	return [...out];
}

/**
 * Snippet around the densest cluster of matched terms, not the first 160 chars.
 * Falls back to the section intro when nothing matches literally.
 */
export function snippetAround(text: string, terms: string[], width = 220): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	if (!flat) return '';
	if (!terms.length) return flat.slice(0, width).trim() + (flat.length > width ? ' …' : '');
	const lower = fold(flat);
	// prefer matches on word boundaries, then any occurrence
	const spots: number[] = [];
	for (const term of terms) {
		for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
			spots.push(at);
			if (spots.length > 60) break;
		}
	}
	if (!spots.length) return flat.slice(0, width).trim() + (flat.length > width ? ' …' : '');
	spots.sort((a, b) => a - b);
	let bestAt = spots[0];
	let bestCount = 0;
	for (const at of spots) {
		const from = Math.max(0, at - 60);
		const to = from + width;
		const distinct = new Set(spots.filter((s) => s >= from && s < to).map((s) => s)).size;
		if (distinct > bestCount) {
			bestCount = distinct;
			bestAt = at;
		}
	}
	const start = Math.max(0, Math.min(bestAt - 60, Math.max(0, flat.length - width)));
	const end = Math.min(flat.length, start + width);
	return (start > 0 ? '… ' : '') + flat.slice(start, end).trim() + (end < flat.length ? ' …' : '');
}

function finish(
	empty: SearchResult,
	hits: SearchHit[],
	all: PageIndex['pages'],
	query: string,
	terms: string[],
	mode: SearchResult['mode'],
	index: SearchIndex,
	concepts: Concept[],
	phrases: string[][],
	layerOf: (path: string) => string
): SearchResult {
	const folderCounts = new Map<string, number>();
	const tagCounts = new Map<string, number>();
	for (const p of all) {
		const top = p.page.path.includes('/') ? p.page.path.slice(0, p.page.path.indexOf('/')) : '';
		folderCounts.set(top, (folderCounts.get(top) ?? 0) + 1);
		for (const t of p.page.tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
	}
	const highlight = [...new Set(hits.flatMap((h) => h.terms))];
	const shownTerms = highlight.length ? highlight : terms;
	const top = (m: Map<string, number>, n: number) =>
		[...m.entries()]
			.filter(([k]) => k)
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.slice(0, n)
			.map(([name, count]) => ({ name, count }));
	// How many sections of each matching page carry a query term or phrase. Pages are
	// unique in `results`, so this is the useful per-page count for the UI.
	const wanted = [...new Set([...concepts.flatMap((c) => c.parts), ...phrases.flat()])];
	const per_page = all
		.map((p) => ({
			path: p.page.path,
			layer: layerOf(p.page.path),
			count: Math.max(
				1,
				p.sections.filter((sid) => {
					const section = index.sections[sid];
					return section && wanted.some((term) => section.tf.has(term));
				}).length
			)
		}))
		.filter((entry) => entry.count > 0)
		.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
	return {
		...empty,
		terms: shownTerms,
		total: all.length,
		results: hits,
		per_page,
		facets: { folders: top(folderCounts, 8), tags: top(tagCounts, 10) },
		mode
	};
}

/** Typo tolerance for the last resort: best fuzzy score over title and path. */
export function fuzzyFallback(fuzzy: (needle: string, text: string) => number) {
	return (needle: string, page: SearchPageInput) => Math.max(fuzzy(needle, page.title), fuzzy(needle, page.path));
}
