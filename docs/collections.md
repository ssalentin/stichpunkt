# Collections (SQLite databases)

A collection is a typed, relational table next to the notes. It is not a Markdown table and not a
view over page frontmatter: rows, properties, cells, rich row notes and saved views live in SQLite. The app renders
them at `/databases`, and agents work with them over the REST API under `/api/v1/databases` and the
matching MCP tools (`list_collections`, `create_collection`, `get_collection`, `add_collection_property`,
`query_collection_rows`, `get_collection_row`, `create_collection_row`, `update_collection_row`,
`delete_collection_row`, `save_collection_view`, `bulk_update_collection_rows`, `undo_collection_batch`,
`collection_history`).
Both paths call the same service layer, so validation and conflict behaviour are identical.

## Where the data lives

```
/var/lib/stichpunkt/collections.sqlite     # default, override with COLLECTIONS_DB
```

The database is app state, not content, and therefore lives on local disk — not inside the
rclone-mounted space. Measured on this host: 2000 inserts take 47 ms locally and 1359 ms on the
mount, and a mount that drops mid-transaction is the classic way to a corrupt file. The space stays
the single content root, so this is not a second mount; `/var/lib/stichpunkt` is the one writable
state directory of the service.

The file is created on first use. Backups must copy it through SQLite, never as a raw file (see
below), and the directory is covered by the 03:30 job as `state/stichpunkt/`.

Backups must copy the database through SQLite, not as a raw file: `sqlite3 collections.sqlite ".backup '/path/collections.sqlite'"` (or `VACUUM INTO`). Copying the main file while WAL is active can produce a torn snapshot. Back up after the 03:30 job or in the same window, and include the file in the restore drill.

## Schema migrations

The schema has a version, currently **4**, stored in `PRAGMA user_version`. The ordered migration list
lives in `src/lib/server/migrations.ts`: step 1 is the baseline that also adopts databases created
before migrations existed (its `CREATE TABLE IF NOT EXISTS` statements are what the app used to run
on every start), step 2 adds the view-grouping columns (`group_by`, `aggregates`) that grouping and
column aggregates read, step 3 adds the revision-batch columns (`batch_id`, `undo_of`) that bulk
edit and undo write, and step 4 (`collections-structure`) adds `property.config` (for `relation` and
`rollup` metadata), `view.layout` (`table` | `board` | `gallery`), `view.board_by`, the `row_content`
table for per-row Markdown notes, and revision undo/row audit metadata. Versions must strictly
increase but need not be contiguous — a build may legitimately skip a step another branch owns.

- The runner executes on the first `CollectionStore.open`, i.e. on boot, before the store is used.
- All pending steps of one run are committed in a single transaction together with their
  `user_version` bump. A failing step rolls back the whole run and the previous schema and data stay
  intact; the process fails instead of serving against a half-migrated file.
- Runs are idempotent: a database already at the current version applies nothing.
- Applied steps are logged as `[collections] applied v1 baseline`.
- Before the first write of a run, the database is copied through the `sqlite3` CLI (`.backup`) to
  `collections.sqlite.pre-migration-v<from>-<timestamp>.bak` next to the database. A new file has
  nothing to protect and gets no backup. A missing `sqlite3` binary aborts the migration before any
  write; the container image installs it.
- A database newer than the running build is refused instead of downgraded.

Inspect or run migrations while the service is stopped:

```
npm run migrate -- --dry-run          # report pending steps, write nothing
npm run migrate                       # back up, then migrate
npm run migrate -- --db /path/to/collections.sqlite
```

Add a schema change by appending a step with the next version and a short name. Never edit a step
that has shipped: production databases have already recorded its version.


## Model

| Table | Holds |
|---|---|
| `collection` | id, name, icon, timestamps |
| `property` | name, type, options, `config` (`relation` target or `rollup` formula), position; exactly one `title` property |
| `row` | id, collection, timestamps, position |
| `row_content` | optional Markdown body per row (`content`, up to 1 MB) |
| `cell` | `(row, property) → value`; the value is JSON, typed through the property |
| `view` | name, filters, sorts, visible columns, group_by, aggregates, `layout` (`table` \| `board` \| `gallery`), `board_by`, position |
| `revision` | every row create/update/delete with actor and before/after values; bulk changes share a `batch_id`, undo revisions carry `undo_of` |

Property types: `title`, `text`, `number`, `select`, `multi_select`, `date`, `checkbox`, `url`, `email`, `relation` (`config: { target_collection_id }`), and `rollup` (`config: { relation_property, target_property?, fn }` with `fn` in `count | sum | average | min | max`).
Scalar cells sit in `cell` so filtering and sorting execute in SQL; relations resolve into `resolved_relations` with target titles, and rollups compute across related rows in batch.

## Filtering and sorting

Filters are `{property, op, value}`. Operators: `eq`, `neq`, `contains`, `not_contains`,
`starts_with`, `ends_with`, `gt`, `gte`, `lt`, `lte`, `is_empty`, `is_not_empty`, `any_of`, `none_of`.
Sorts are `{property, direction}` and stack. Every value is bound as a parameter; no user input is
concatenated into SQL.

A saved view stores filters, sorts, visible columns, a grouping and per-column aggregates. Explicit
request filters override the view's filters; the view's columns still apply.

## Grouping and aggregates

`group_by: {property, direction?}` (direction defaults to `asc`) groups the result of a query. The
response then carries `groups: [{key, count}]` and the rows come grouped: the group key leads the
order, the requested sorts stack inside each group.

The key is the raw stored value, so each group holds the rows that store exactly that value:

- dates are truncated to the day (`2026-01-05`), times within a day share one group;
- checkboxes group as `'true'` and `'false'`;
- empty and missing cells share the `null` key, which is ordered last in both directions;
- `multi_select` groups by the exact stored combination (`["a","b"]` is a different group from
  `["a"]`). There is no per-option fan-out: a row with two options does not appear under each.
  This is a known v1 limitation.

Group counts cover the whole filtered set, not the returned page, so a group split across pages
keeps its true count. The UI renders one collapsible section per group; collapsed keys travel in the
`collapsed` URL parameter, percent-encoded and comma-joined, and their rows are hidden server-side.
`docs/assets/grouping-desktop.png` and `docs/assets/grouping-mobile.png` show a grouped Fixkosten
view (sections with counts, one collapsed group, aggregate footer) on desktop and below 640px.

`aggregates: {property: fn}` computes one footer value per column over the whole filtered set; the
response carries `aggregates: {property: {fn, value}}`. Functions and the types they accept:

| fn | allowed for | notes |
|---|---|---|
| `count` | all types | the row count |
| `count_values` | all types | filled cells only; empty strings and `[]` do not count |
| `sum`, `average` | `number`, `rollup` | `average` divides by the filled count and is `null` when nothing is filled |
| `min`, `max` | `number`, `date`, `text`, `title`, `url`, `email`, `rollup` | compares the raw or computed values |

Requests with an unknown group/aggregate property or a function the type does not allow fail with
`400` (`bad_group` / `bad_aggregate`) and change nothing. A saved view whose group or aggregate
property was later deleted (or whose type no longer allows the function) is the one exception: the
dangling entry is silently ignored at query time instead of breaking the view for everyone.

## Search

Row values are searchable from the normal wiki search. Rows live in the same index as the pages but as
their own document set, scored with the page corpus statistics — page ranking is unaffected. Hits from
rows share the one result list and carry a `row` object (collection, row, matched property and an `href`
that opens the row directly). Quoted phrases match within a single cell line; `#tag` and `in:folder`
queries stay page-scoped and skip rows. The index follows writes without a restart: it is seeded at boot
when the collections file already exists, attaches at the first open otherwise, and coalesces bursts of
row changes into one re-index a quarter second after the last write.

`scripts/search-rows-walk.sh` reruns the acceptance against a copy of an instance: it copies space and
database into a temp dir, starts the built server on a free port, searches a real value, then creates,
edits and deletes a scratch row over REST and asserts that every change reaches the index without a
restart and that a `#tag` query stays page-only. Every write stays below the temp dir, so the source
instance is never touched. A passing run ends with `WALK COMPLETE`; the capture in
`docs/assets/search-rows-evidence.png` shows one against a copy of the live instance.

## API

```
GET    /api/v1/databases                         list with row/view counts
POST   /api/v1/databases                         create {name, icon?, properties:[{name,type,options?,config?}]}
GET    /api/v1/databases/:id                     collection, properties, views
PATCH  /api/v1/databases/:id                     rename {name?, icon?}
DELETE /api/v1/databases/:id
POST   /api/v1/databases/:id/properties          add a property (including relation & rollup)
PATCH  /api/v1/databases/:id/properties/:propId  rename/reconfigure a property
DELETE /api/v1/databases/:id/properties/:propId  delete a non-title property

GET    /api/v1/databases/:id/rows?view=&limit=&offset=&group=prop&filter=prop:op:value&sort=prop:asc
POST   /api/v1/databases/:id/rows                {values:{...}, content?, actor?}
GET    /api/v1/databases/:id/rows/:rowId         single row, resolved relations, Markdown content
PATCH  /api/v1/databases/:id/rows/:rowId         {values:{...}, content?, actor?, base_updated_at?}
DELETE /api/v1/databases/:id/rows/:rowId
POST   /api/v1/databases/:id/rows/bulk           {rows:[{id, base_updated_at?}], values:{...}, actor?, dry_run?}
POST   /api/v1/databases/:id/rows/bulk/:batchId/undo  {actor?, dry_run?}
POST   /api/v1/databases/:id/query               {filters, sorts, limit, offset, view, group_by, aggregates}
GET    /api/v1/databases/:id/history             revision feed for this collection

GET    /api/v1/databases/:id/views
POST   /api/v1/databases/:id/views               {id?, name, filters?, sorts?, columns?, group_by?, aggregates?, layout?, board_by?}
DELETE /api/v1/databases/:id/views/:viewId

GET    /api/v1/databases/:id/export?format=csv   download all rows; format=csv (default) or json
GET    /databases/:id/export?format=csv          read-only web UI download (no bearer token needed)
POST   /api/v1/databases/import/preview          {path} — report the tables of one page
POST   /api/v1/databases/import                  {path, table, name?, columns?, dry_run?}
```

`base_updated_at` makes an update optimistic: a stale timestamp returns `409` instead of overwriting.
`export` returns a read-only snapshot: CSV uses the property names as header and quotes on comma,
quote or line break; JSON keeps property types, options and row ids. An export can paginate past the
500-row query limit because the service pages internally. For the whole instance (all pages plus all
collections with a versioned header) see [docs/export.md](export.md).


## Bulk edit and undo

A bulk change sets one or more properties to the same values across up to 500 named rows and is one
undoable batch. Everything is checked before anything is written: an unknown row, a stale
`base_updated_at`, a bad value or an empty patch fails and changes no row at all. A conflict answers
`409` and names the row — `{error: "conflict", message: "Row \"<title>\" changed since it was loaded",
row_id, title, current}` — so an agent learns which row to re-read instead of guessing.

Each row keeps its own `revision` under a shared `batch_id`; single-row edits never join a batch.
`undo` reverses the batch as one **new** batch whose revisions carry `undo_of`, restoring each row to
what it held before the change (rows that differed before stay different after). Undo checks first
that every row still holds what the batch wrote — a later edit to a batch property, or a deleted row,
answers the same named-row `409` and rolls back nothing. A batch can only be undone once; undoing an
undo re-applies the change the same way. Both endpoints take `dry_run`, which validates and reports
`would_update` / `would_undo` without writing; the undo dry run names the checked source batch.
`collection_history` filters by `batch_id` — the revisions of one batch, or of its undo.

In the UI, tick rows in table or card view, choose a property in the bulk panel and apply; the page
comes back with a *Saved* notice offering *Undo bulk change*, and a *Recent bulk changes* list shows
who changed how many rows when, with an Undo button per batch. On a phone the same works in the card
list under 640px. The panel link (`?bulk=1`) also works without JavaScript. Titles stay out of the
picker — a bulk change would rename the collection in one click. UI writes require
`COLLECTIONS_UI_WRITE=1`, like single-row editing. The tick column rides grouped views too: the
group head spans it and the footer aggregate row keeps a spacer cell in its place.

![Bulk edit panel with three rows selected](assets/bulk-edit-desktop.png)
![Saved notice with the undo offer and the recent batches](assets/bulk-edit-saved.png)
![After the undo: both batches listed, each row back to its own earlier value](assets/bulk-edit-undo.png)
![Card view under 640px with the same selection and panel](assets/bulk-edit-mobile.png)
![Grouped view: three rows ticked across two groups, footer sum kept in its column](assets/bulk-grouped-desktop.png)

## Markdown migration

`import/preview` parses pipe tables and infers unambiguous types (title column, all-numeric → number,
all-ISO-date → date, true/false → checkbox). It writes nothing. `import` creates a new collection from
one table and leaves the page untouched; the page and the collection then diverge, so a migration has
to decide which one becomes canonical.

## Notion reference & Collections 2.0 UI

Collections support Notion-style workflows in `/databases/:id`:

- **Views & Toolbar**: switch between **Table**, Kanban **Board** (`board_by` lanes with drag-and-drop and column totals), and **Gallery** layouts; filter inline with quick search (`?q=`) or the collapsible filter builder; toggle visible columns; calculate column aggregates in the table footer; create new databases (`/databases`) or properties (`+ Property`, including `relation` and `rollup`) when `COLLECTIONS_UI_WRITE=1`; download CSV/JSON snapshots from the header.
- **Inline editing & Side-Peek**: toggle checkboxes, select dropdowns, and scalar cells directly in the table (`?/patchCell`), or click any row title to open the right-hand **Row Side-Peek drawer** with property editors, a tabbed Write/Preview Markdown `content` editor, incoming row backlinks (`Referenced by`), and row revision history.
- **Embedded `database` blocks**: Markdown fenced ```` ```database ```` blocks accept either a bare collection name or YAML keys (`collection`, `view`, `limit`, `sort`) and render clickable row links opening directly into `/databases/<id>?row=<rowId>`.

Live updates ride the SSE stream (`/_ui/events`), reloading open views cleanly while deferring reloads if focus is inside an inline cell or peek input.

![Collections Table view with inline editing, relation pills, colored chips, and footer aggregates](assets/collections-table-desktop.png)
![Collections Kanban Board view](assets/collections-board-desktop.png)
![Collections Gallery view](assets/collections-gallery-desktop.png)
![Row Side-Peek drawer with rendered Markdown notes and backlinks](assets/collections-peek-desktop.png)
![Collections responsive card view below 640px](assets/collections-table-mobile.png)

## Verification

`scripts/mcp-collections-walk.sh` runs the acceptance walk of the seven row-facing collection tools
(`save_collection_view` is walked by `scripts/grouping-walk.sh` instead) against a
copy of an instance: it copies space and database into a temp dir, starts the built server on a
free port and drives every tool over Streamable HTTP MCP (`scripts/mcp-walk.ts`), including a
filtered query, the `409` conflict on a stale `base_updated_at`, a validation refusal and the
revision history of the scratch row it deletes again. Every write stays below the temp dir, so the
source instance is never touched. A passing run ends with `WALK COMPLETE`; the capture in
`docs/assets/mcp-collections-evidence.png` shows one against a copy of the live instance.

`scripts/grouping-walk.sh` runs the acceptance walk of grouping and aggregates against a copy:
whole-set group counts (sum equals total, one key recounted row-by-row), the number sum recomputed
with `jq`, the saved-view round trip over REST (`views` POST, query through `{view: id}`, `views`
GET echo) and over MCP (`query_collection_rows`, `save_collection_view`), the `400` refusals
(`bad_aggregate`, `bad_group`), and an isolation proof that the walk's view exists in the copy's
database only. A passing run ends with `WALK COMPLETE`; the capture in
`docs/assets/grouping-walk-evidence.png` shows one against a copy of the live instance
(Fixkosten grouped by Status).

`scripts/collections-bulk-walk.sh` walks bulk edit and undo the same way, against a copy given by
`SOURCE_SPACE` and `SOURCE_DB`: it creates three marker rows, proves a dry run writes nothing,
applies a batch over REST, checks one revision per row, undoes it and compares the rows' cells
byte-for-byte against the pre-batch snapshot, then shows that a second undo is refused and a stale
`base_updated_at` aborts with a 409 that names the row. Only the marker rows are ever written, and
the walk deletes them again. A passing run ends with `WALK COMPLETE`; the capture in
`docs/assets/bulk-walk-evidence.png` shows one against a copy of the live instance (Dienste, three
marker rows).
