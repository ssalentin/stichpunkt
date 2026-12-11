import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { CollectionStore } from '../src/lib/server/collections';
import {
	BASELINE_SCHEMA,
	MIGRATIONS,
	MigrationError,
	backupPath,
	pendingMigrations,
	runMigrations,
	schemaVersion,
	type Migration
} from '../src/lib/server/migrations';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stichpunkt-migrations-'));
	dirs.push(dir);
	return dir;
}

function legacyDatabase(file: string): void {
	const db = new DatabaseSync(file);
	db.exec(BASELINE_SCHEMA);
	db.prepare('INSERT INTO collection (id, name, icon, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
		'c1',
		'Bücher',
		null,
		'2026-01-01T00:00:00.000Z',
		'2026-01-01T00:00:00.000Z'
	);
	db.prepare('INSERT INTO property (id, collection_id, name, type, options, position) VALUES (?, ?, ?, ?, ?, ?)').run(
		'p1',
		'c1',
		'Titel',
		'title',
		null,
		0
	);
	db.prepare('INSERT INTO "row" (id, collection_id, created_at, updated_at, position) VALUES (?, ?, ?, ?, ?)').run(
		'r1',
		'c1',
		'2026-01-01T00:00:00.000Z',
		'2026-01-01T00:00:00.000Z',
		0
	);
	db.prepare('INSERT INTO cell (row_id, property_id, value) VALUES (?, ?, ?)').run('r1', 'p1', JSON.stringify('Die Welt'));
	db.close();
}

function v1Database(file: string): void {
	const db = new DatabaseSync(file);
	db.exec(BASELINE_SCHEMA);
	db.exec('PRAGMA user_version = 1');
	db.prepare('INSERT INTO collection (id, name, icon, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
		'c1',
		'Bücher',
		null,
		'2026-01-01T00:00:00.000Z',
		'2026-01-01T00:00:00.000Z'
	);
	db.prepare('INSERT INTO property (id, collection_id, name, type, options, position) VALUES (?, ?, ?, ?, ?, ?)').run(
		'p1',
		'c1',
		'Titel',
		'title',
		null,
		0
	);
	db.prepare('INSERT INTO "row" (id, collection_id, created_at, updated_at, position) VALUES (?, ?, ?, ?, ?)').run(
		'r1',
		'c1',
		'2026-01-01T00:00:00.000Z',
		'2026-01-01T00:00:00.000Z',
		0
	);
	db.prepare('INSERT INTO cell (row_id, property_id, value) VALUES (?, ?, ?)').run('r1', 'p1', JSON.stringify('Die Welt'));
	db.prepare("INSERT INTO \"view\" (id, collection_id, name, filters, sorts, columns, position) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		'v1',
		'c1',
		'Alle',
		'[]',
		'[]',
		null,
		0
	);
	db.close();
}

function backups(file: string): string[] {
	return fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file) + '.pre-migration-') && name.endsWith('.bak'));
}

describe('schema migrations', () => {
	it('creates a fresh database at the current version and is a no-op on the next run', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		const lines: string[] = [];

		const first = runMigrations(new DatabaseSync(file), file, { backup: false, logger: (line) => lines.push(line) });
		expect(first).toMatchObject({ from: 0, to: 4, backupFile: null });
		expect(first.applied.map((m) => m.version)).toEqual([1, 2, 3, 4]);
		expect(lines).toContain('applied v1 baseline');
		expect(lines).toContain('applied v2 view-grouping');
		expect(lines).toContain('applied v3 revision-batch');
		expect(lines).toContain('applied v4 collections-structure');
		expect(schemaVersion(new DatabaseSync(file))).toBe(4);

		const second = runMigrations(new DatabaseSync(file), file, { logger: (line) => lines.push(line) });
		expect(second).toMatchObject({ from: 4, to: 4, applied: [], pending: [] });
		expect(schemaVersion(new DatabaseSync(file))).toBe(4);
		expect(backups(file)).toHaveLength(0);
	});

	it('v4 adds row_content, property.config, view layout columns and revision indexes', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		const store = CollectionStore.open(file);
		store.close();

		const db = new DatabaseSync(file);
		const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
		expect(tables).toContain('row_content');

		const propCols = (db.prepare("SELECT name FROM pragma_table_info('property')").all() as { name: string }[]).map((c) => c.name);
		expect(propCols).toContain('config');

		const viewCols = (db.prepare("SELECT name FROM pragma_table_info('view')").all() as { name: string }[]).map((c) => c.name);
		expect(viewCols).toEqual(expect.arrayContaining(['layout', 'board_by']));

		const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name);
		expect(indexes).toEqual(expect.arrayContaining(['revision_undo', 'revision_row']));
		db.close();
	});

	it('v3 adds the batch columns and the batch index to revision', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		const store = CollectionStore.open(file);
		store.close();

		const db = new DatabaseSync(file);
		const columns = (db.prepare("SELECT name FROM pragma_table_info('revision')").all() as { name: string }[]).map((c) => c.name);
		expect(columns).toEqual(expect.arrayContaining(['batch_id', 'undo_of']));

		const index = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'revision_batch'").get() as
			| { name: string; sql: string }
			| undefined;
		expect(index).toBeDefined();
		expect(index?.sql).toContain('collection_id');
		expect(index?.sql).toContain('batch_id');
		db.close();
	});

	it('opens a store twice without error and keeps rows', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		const store = CollectionStore.open(file);
		const books = store.create({ name: 'Bücher', properties: [{ name: 'Titel', type: 'title' }] });
		store.createRow(books.id, { Titel: 'Die Welt' });
		store.close();

		const reopened = CollectionStore.open(file);
		expect(reopened.list()).toHaveLength(1);
		expect(reopened.query(books.id).total).toBe(1);
		reopened.close();

		const db = new DatabaseSync(file);
		expect(schemaVersion(db)).toBe(4);
		db.close();
	});


	it('applies v2..v4 to a v1 database and keeps the existing view', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		v1Database(file);
		expect(schemaVersion(new DatabaseSync(file))).toBe(1);

		const store = CollectionStore.open(file);
		expect(store.list()).toMatchObject([{ id: 'c1', name: 'Bücher', row_count: 1, view_count: 1 }]);
		expect(store.views('c1')).toMatchObject([{ id: 'v1', name: 'Alle', group_by: null, aggregates: {}, layout: 'table', board_by: null }]);
		expect(store.query('c1').rows[0].values).toEqual({ Titel: 'Die Welt' });
		store.close();

		expect(schemaVersion(new DatabaseSync(file))).toBe(4);
		const db = new DatabaseSync(file);
		const columns = (db.prepare('PRAGMA table_info("view")').all() as { name: string }[]).map((c) => c.name);
		expect(columns).toEqual(expect.arrayContaining(['group_by', 'aggregates', 'layout', 'board_by']));
		const revColumns = (db.prepare('PRAGMA table_info(revision)').all() as { name: string }[]).map((c) => c.name);
		expect(revColumns).toEqual(expect.arrayContaining(['batch_id', 'undo_of']));
		db.close();

		// a second open at v4 applies nothing and changes nothing
		const again = CollectionStore.open(file);
		expect(again.views('c1')).toMatchObject([{ id: 'v1', group_by: null, aggregates: {}, layout: 'table', board_by: null }]);
		again.close();
		expect(schemaVersion(new DatabaseSync(file))).toBe(4);
		expect(backups(file)).toHaveLength(1);
	});
	it('adopts a pre-migration database without touching its rows and backs it up first', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		legacyDatabase(file);
		expect(schemaVersion(new DatabaseSync(file))).toBe(0);

		const store = CollectionStore.open(file);
		expect(store.list()).toMatchObject([{ id: 'c1', name: 'Bücher', row_count: 1 }]);
		expect(store.query('c1').rows[0].values).toEqual({ Titel: 'Die Welt' });
		store.close();

		expect(schemaVersion(new DatabaseSync(file))).toBe(4);
		const copies = backups(file);
		expect(copies).toHaveLength(1);

		const snapshot = new DatabaseSync(path.join(path.dirname(file), copies[0]), { readOnly: true });
		expect((snapshot.prepare('SELECT count(*) AS n FROM "row"').get() as { n: number }).n).toBe(1);
		snapshot.close();
	});

	it('reports pending steps in a dry run without writing or backing up', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		legacyDatabase(file);
		const lines: string[] = [];

		const result = runMigrations(new DatabaseSync(file), file, { dryRun: true, logger: (line) => lines.push(line) });

		expect(result).toMatchObject({ from: 0, to: 0, applied: [], backupFile: null });
		expect(result.pending.map((m) => m.version)).toEqual([1, 2, 3, 4]);
		expect(lines.join('\n')).toMatch(/pending v1 baseline \(dry run, nothing written\)/);
		expect(lines.join('\n')).toMatch(/pending v2 view-grouping \(dry run, nothing written\)/);
		expect(lines.join('\n')).toMatch(/pending v3 revision-batch \(dry run, nothing written\)/);
		expect(lines.join('\n')).toMatch(/pending v4 collections-structure \(dry run, nothing written\)/);
		expect(schemaVersion(new DatabaseSync(file))).toBe(0);
		expect(backups(file)).toHaveLength(0);
	});

	it('rolls back every step of a run when one migration is broken', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		legacyDatabase(file);
		runMigrations(new DatabaseSync(file), file);
		const before = backups(file).length;

		const broken: Migration[] = [
			...MIGRATIONS,
			{
				version: 5,
				name: 'half-written',
				sql: 'CREATE TABLE scratch (id TEXT); INSERT INTO missing_table (id) VALUES (1);'
			},
			{ version: 6, name: 'never-reached', sql: 'CREATE TABLE later (id TEXT);' }
		];

		expect(() => runMigrations(new DatabaseSync(file), file, { migrations: broken })).toThrowError(/Migration v5 \(half-written\) failed/);
		expect(schemaVersion(new DatabaseSync(file))).toBe(4);

		const db = new DatabaseSync(file);
		const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
		expect(tables).not.toContain('scratch');
		expect(tables).not.toContain('later');
		expect((db.prepare('SELECT count(*) AS n FROM "row"').get() as { n: number }).n).toBe(1);
		expect((db.prepare('SELECT value FROM cell WHERE row_id = ?').get('r1') as { value: string }).value).toBe(JSON.stringify('Die Welt'));
		db.close();

		const copies = backups(file);
		expect(copies).toHaveLength(before + 1);
		const snapshot = new DatabaseSync(path.join(path.dirname(file), copies.at(-1)!), { readOnly: true });
		expect((snapshot.prepare('SELECT count(*) AS n FROM "row"').get() as { n: number }).n).toBe(1);
		snapshot.close();
	});

	it('applies a later version once and records it in user_version', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		legacyDatabase(file);
		runMigrations(new DatabaseSync(file), file);

		const next: Migration[] = [...MIGRATIONS, { version: 5, name: 'add-index', sql: 'CREATE INDEX cell_value ON cell(value);' }];
		const lines: string[] = [];
		const result = runMigrations(new DatabaseSync(file), file, { migrations: next, logger: (line) => lines.push(line) });

		expect(result).toMatchObject({ from: 4, to: 5 });
		expect(result.applied.map((m) => m.name)).toEqual(['add-index']);
		expect(lines).toContain('applied v5 add-index');
		expect(schemaVersion(new DatabaseSync(file))).toBe(5);

		const again = runMigrations(new DatabaseSync(file), file, { migrations: next, logger: (line) => lines.push(line) });
		expect(again.applied).toEqual([]);
		expect(backups(file)).toHaveLength(2);
	});

	it('refuses a database newer than the build and a non-increasing list', () => {
		const file = path.join(workspace(), 'collections.sqlite');
		const db = new DatabaseSync(file);
		db.exec(BASELINE_SCHEMA);
		db.exec('PRAGMA user_version = 9');

		expect(() => runMigrations(db, file)).toThrowError(MigrationError);
		expect(() => runMigrations(db, file)).toThrowError(/newer database/);
		expect(() =>
			pendingMigrations(0, [
				{ version: 3, name: 'a', sql: '' },
				{ version: 1, name: 'b', sql: '' }
			])
		).toThrowError(/not strictly increasing/);
		expect(() =>
			pendingMigrations(0, [
				{ version: 1, name: 'a', sql: '' },
				{ version: 1, name: 'b', sql: '' }
			])
		).toThrowError(/not strictly increasing/);

		// a gap is accepted: parallel branches are pre-assigned their version numbers
		const gapped = pendingMigrations(0, [
			{ version: 1, name: 'a', sql: '' },
			{ version: 3, name: 'b', sql: '' }
		]);
		expect(gapped.map((m) => m.version)).toEqual([1, 3]);
		db.close();
	});

	it('names backups after the schema version they protect', () => {
		const file = '/tmp/collections.sqlite';
		expect(backupPath(file, 3, new Date('2026-11-02T10:11:12.345Z'))).toBe('/tmp/collections.sqlite.pre-migration-v3-2026-11-02T10-11-12-345Z.bak');
	});
});
