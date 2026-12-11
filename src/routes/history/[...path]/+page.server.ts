import { error } from '@sveltejs/kit';
import { MdwikiError } from '#lib/server/errors';
import { readRevision } from '#lib/server/history';
import { normalizeRel, pageToFile } from '#lib/server/paths';
import { getMdwiki } from '#lib/server/service';
import type { PageServerLoad } from './$types';

export interface UnifiedDiffLine {
	kind: 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
	oldNum: number | null;
	newNum: number | null;
	text: string;
}

export interface SplitDiffRow {
	kind: 'hunk' | 'ctx' | 'change';
	header?: string;
	oldNum: number | null;
	oldText: string;
	oldKind: 'ctx' | 'del' | 'empty';
	newNum: number | null;
	newText: string;
	newKind: 'ctx' | 'add' | 'empty';
}

function parseDiffViews(diffText: string): { unified: UnifiedDiffLine[]; split: SplitDiffRow[] } {
	const unified: UnifiedDiffLine[] = [];
	const split: SplitDiffRow[] = [];
	if (!diffText) return { unified, split };

	const lines = diffText.replace(/\n$/, '').split('\n');
	let oLine = 0;
	let nLine = 0;
	let dels: { num: number; text: string }[] = [];
	let adds: { num: number; text: string }[] = [];

	const flush = () => {
		const count = Math.max(dels.length, adds.length);
		for (let i = 0; i < count; i++) {
			const d = dels[i];
			const a = adds[i];
			split.push({
				kind: 'change',
				oldNum: d ? d.num : null,
				oldText: d ? d.text : '',
				oldKind: d ? 'del' : 'empty',
				newNum: a ? a.num : null,
				newText: a ? a.text : '',
				newKind: a ? 'add' : 'empty'
			});
		}
		dels = [];
		adds = [];
	};

	for (const line of lines) {
		if (line.startsWith('--- ') || line.startsWith('+++ ')) {
			unified.push({ kind: 'meta', oldNum: null, newNum: null, text: line });
			continue;
		}
		const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunkMatch) {
			flush();
			oLine = Number(hunkMatch[1]);
			nLine = Number(hunkMatch[2]);
			unified.push({ kind: 'hunk', oldNum: null, newNum: null, text: line });
			split.push({
				kind: 'hunk',
				header: line,
				oldNum: null,
				oldText: '',
				oldKind: 'empty',
				newNum: null,
				newText: '',
				newKind: 'empty'
			});
			continue;
		}
		if (line.startsWith('-')) {
			const text = line.slice(1);
			unified.push({ kind: 'del', oldNum: oLine, newNum: null, text });
			dels.push({ num: oLine, text });
			oLine++;
		} else if (line.startsWith('+')) {
			const text = line.slice(1);
			unified.push({ kind: 'add', oldNum: null, newNum: nLine, text });
			adds.push({ num: nLine, text });
			nLine++;
		} else {
			flush();
			const text = line.startsWith(' ') ? line.slice(1) : line;
			unified.push({ kind: 'ctx', oldNum: oLine, newNum: nLine, text });
			split.push({
				kind: 'ctx',
				oldNum: oLine,
				oldText: text,
				oldKind: 'ctx',
				newNum: nLine,
				newText: text,
				newKind: 'ctx'
			});
			oLine++;
			nLine++;
		}
	}
	flush();
	return { unified, split };
}

export const load: PageServerLoad = async ({ params, url }) => {
	let name: string;
	try {
		name = normalizeRel(params.path.replace(/\/+$/, '').replace(/\.md$/i, ''));
	} catch (e) {
		error(400, e instanceof MdwikiError ? e.message : 'Invalid page path');
	}
	const mdwiki = await getMdwiki();
	const rec = mdwiki.index.get(name);
	const hist = await mdwiki.history(name, 100);
	const requested = url.searchParams.get('rev') ?? '';
	const selectedRev =
		(requested && hist.revisions.find((r) => r.id === requested || r.hash === requested)?.id) ||
		hist.revisions[0]?.id ||
		'';

	let selected = null;
	if (selectedRev) {
		try {
			const [diffResult, snap, currentFile] = await Promise.all([
				mdwiki.diff(name, selectedRev),
				readRevision(mdwiki.store, name, selectedRev),
				mdwiki.store.read(pageToFile(name))
			]);
			const parsed = parseDiffViews(diffResult.diff);
			selected = {
				revision: diffResult.since,
				added: diffResult.added,
				removed: diffResult.removed,
				truncated: diffResult.truncated,
				currentExists: diffResult.current.exists,
				unified: parsed.unified,
				split: parsed.split,
				snapshot: snap?.content ?? '',
				currentContent: currentFile ? currentFile.data.toString('utf8') : ''
			};
		} catch {
			selected = null;
		}
	}

	return {
		path: name,
		title: rec?.title ?? name,
		pageExists: !!rec,
		total: hist.total,
		revisions: hist.revisions,
		selectedId: selectedRev,
		selected
	};
};
