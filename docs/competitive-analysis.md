# Stichpunkt Competitive Analysis & Engineering Roadmap

This document benchmarks Stichpunkt against best-in-class knowledge bases, wikis, and structured workspace tools — **Notion**, **Obsidian**, **Linear**, **GitBook**, **Raycast**, and **Airtable** — across **Usability**, **Features**, and **Performance**, and tracks the engineering improvements shipped on top of `v1.0.0`.

---

## 1. Competitive Matrix & Gap Analysis

### A. Usability & Navigation
| Area | Best-in-Class Standard (Raycast / Linear / GitBook / Notion) | Stichpunkt `v1.0.0` Baseline | Target State |
| --- | --- | --- | --- |
| **Command Palette** | Zero-latency open, unified fuzzy results across pages, databases, tags, headings (`@`), commands (`>`), live full-text snippets, keyboard-first navigation | Opens `/_ui/titles` on every open, page-title jump only, single fallback "Search text" link | Cached ETag palette with prefix modes (`>`, `#`, `@`), database jumps, live debounced full-text & row snippets, keyboard navigation shortcuts (`/`, `[`, `]`, `f`, `g *`, `?`) |
| **Reading Experience** | Reading time/word count strip, copy buttons on code fences, hoverable heading anchors, scroll-spy active TOC, image/diagram lightbox, link hover previews, Focus/Zen mode, clean print styles | Plain `<pre><code>` without copy, static outline without active heading indicator, raw images without zoom lightbox, no hover preview, no reading metrics or print CSS | Full GitBook/Obsidian-grade reader: metadata header strip, reading progress bar, CSP-safe code copy + language badge, heading anchor copy, `IntersectionObserver` scroll-spy, lightbox, wikilink hover preview cards, Focus mode, print stylesheet |
| **Search UX** | Instant search-as-you-type with debounced updates, URL sync via `replaceState`, scope filters (All / Pages / Rows), sort toggle (Relevance vs Recent), negative exclusions (`-tag`, `-in:`), keyboard result navigation | Full-page form submit (`goto`), no instant typing, no `type:page` / `type:row` / `db:` or negative exclusion operators, no keyboard list navigation | Live debounced `/_ui/search` with AbortController, scope tabs, Relevance/Recent sort, negative exclusions, keyboard `↑`/`↓`/`↵` navigation |
| **Collections UX** | Clean single-row toolbar, hidden filter/view popovers until needed, color-coded select chips, inline cell editing, clickable row side-peek drawer, Board & Gallery layouts, instant column aggregates, one-click browser CSV/JSON export | 3 empty filter dropdown rows + save-view form always rendered above the table; plain uncolored chips; full-page reload on `?edit=`; table + mobile card only; export requires Bearer token on `/api/v1` | Notion-style toolbar + popovers, 8-hue semantic chips, inline cell editing & drag-and-drop Board view, Gallery view, Side-Peek drawer with Markdown notes/relations/history, interactive footer aggregate picker, UI export route |

### B. Core Features
| Feature | Competitors | Stichpunkt `v1.0.0` Baseline | Target State |
| --- | --- | --- | --- |
| **Collections Structure (M3)** | Relational records (`relation`), rollups (`count`, `sum`, `average`, `min`, `max`), rich page body per row, Board (Kanban) & Gallery layouts | 9 scalar/select types, table view only, no row Markdown body, no relations or rollups | Schema v4 (`row_content`, `property.config`, `view.layout`, `view.board_by`), `relation` & `rollup` property types, full Row-as-Page Markdown + backlinks + search indexing, Board & Gallery views, full REST + MCP parity |
| **Knowledge Graph** | Obsidian local & global force-directed graph with folder coloring, hover isolation, filtering, pan/zoom | Backlinks list only; no visual link exploration | Interactive Canvas global graph (`/graph`) with force simulation, folder colors, orphan toggle, search & hover spotlight + compact SVG Local Graph in the right rail |
| **History & Diff UI** | Visual timeline + side-by-side / unified diff per page in the browser | History/diff existed only via REST/MCP; `/activity` showed log lines with no diff link | Dedicated `/history/[...path]` timeline & color-coded Unified/Split diff + raw snapshot viewer, linked from page rail and `/activity` |
| **Link Health Console** | Broken link, missing anchor, orphan, and lint dashboard | `check_links` & `check_manifest` existed only via REST/MCP | `/health` inspector console with KPI cards and tabbed audit tables for dead links, broken anchors, ambiguous targets, orphans, and manifest issues |
| **Database Block Embeds** | Live embedded views with view/limit/sort options and clickable rows | Bare collection name, plain table, German fallback error strings | YAML options (`collection`, `view`, `limit`, `sort`), English copy, clickable rows opening Side-Peek, styled chips & relation pills |

### C. Performance & Architecture
| Bottleneck | Location in `v1.0.0` | Root Cause | Optimization |
| --- | --- | --- | --- |
| **`escapeHtml` parser allocation** | `src/lib/server/markdown.ts:187` | `MarkdownIt().utils.escapeHtml(s)` instantiated a full `MarkdownIt` instance on every single call | Replace with cached/pure zero-allocation HTML escaper |
| **Linear full-corpus search scan** | `src/lib/server/search.ts` | `rank()` and `rankRows()` iterated over all pages & rows on every query; `splitCompound` recomputed splits without memoization | Build inverted `pagePostings` & `rowPostings` maps + memoized `compoundCache`, preserving byte-identical BM25 scores |
| **Uncached layout & manifest reads** | `src/lib/server/service.ts` & `src/routes/+layout.server.ts` | Rebuilt `tree()`, `recent()`, `listTags()` and re-read + parsed `MANIFEST.md` from disk on every navigation | Cache navigation payloads by `index.version` + manifest hash; stat-cache `manifestStatus()` |
| **Render cache bugs** | `src/lib/server/service.ts` | FIFO eviction instead of LRU; pages with ```` ```database ```` blocks could serve stale rows after SQLite writes | True LRU (`delete` + `set` on hit) + `collectionsVersion` invalidation key |
| **SQLite N+1 & export queries** | `src/lib/server/collections.ts` & `collections-export.ts` | `list()` ran `1 + 3N` queries; `query()` double-fetched collection & properties; `readAllRows()` used O(N²) `OFFSET` pagination; missing WAL cache/mmap pragmas | Batch `GROUP BY` queries in `list()`, single existence check in `query()`, `allRows()` in export, WAL `NORMAL`/`temp_store`/`cache_size`/`mmap_size` pragmas |
| **Uncached UI metadata endpoints** | `src/routes/_ui/titles/+server.ts`, `tags/+server.ts` | Re-serialized full JSON on every `Cmd+K` open | ETag + `304 Not Modified` support + new read-only `/_ui/search`, `/_ui/preview`, `/_ui/graph`, `/_ui/databases` endpoints |
| **Duplicate CSS** | `src/app.css:792-832` | Duplicated `.live-changed` and `.update-hint` rule blocks | Deduplicate CSS |

---

## 2. Baseline Benchmarks (BEFORE)

Measured via `npm run bench` (`scripts/benchmark.ts`) on isolated synthetic fixtures in temporary directories:

| Workload | Baseline (BEFORE) | Notes |
| --- | --- | --- |
| Markdown render (200 medium pages) | `231.23 ms` (`1.16 ms/page`) | 327,050 HTML bytes rendered |
| Search `buildIndex` (1,000 pages) | `139.91 ms` | Includes two-pass vocab & compound splitting |
| Search `indexRows` (2,000 rows) | `111.23 ms` | 5 collections |
| Search 200 mixed queries (1k pages + 2k rows) | `1477.94 ms` (`7.390 ms/query`) | 5,820 hits across 10 query types |
| Collections `list()` (100x across 20 collections) | `242.42 ms` | N+1 per collection |
| Collections `query()` (50x over 2,000 rows w/ filter+sort+group+agg) | `2071.34 ms` | Full SQLite evaluation |
| Collections `exportCollection()` (2,000 rows) | `62.93 ms` | 500-row offset pagination |
| Layout data (`tree` + `recent` + `listTags` + `manifestStatus`, 500x over 500 pages) | `1169.80 ms` (`2.34 ms/call`) | Full rebuild + disk read per call |

*(BEFORE vs AFTER comparison measured via `npm run bench` (`scripts/benchmark.ts`) on isolated temporary directories.)*

---

## 3. BEFORE vs AFTER Performance Benchmarks

| Workload | Baseline (BEFORE) | Current (AFTER) | Speedup / Change |
| --- | --- | --- | --- |
| Markdown render (200 medium pages) | `231.23 ms` (`1.16 ms/page`) | `227.75 ms` (`1.14 ms/page`) | Zero-allocation HTML escaper + `data-lang` + reading stats |
| Search `buildIndex` (1,000 pages) | `139.91 ms` | `164.36 ms` | Precomputes `pagePostings` inverted index & token Sets upfront |
| Search `indexRows` (2,000 rows) | `111.23 ms` | `129.43 ms` | Precomputes `rowPostings` inverted index upfront |
| Search 200 mixed queries (1k pages + 2k rows) | `1477.94 ms` (`7.390 ms/query`) | `1074.16 ms` (`5.371 ms/query`) | **1.38x faster** (`-27.3%` latency via postings + `compoundCache`) |
| Collections `list()` (100x across 20 collections) | `242.42 ms` | `130.15 ms` | **1.86x faster** (4 batched SQL queries replacing `1 + 3N`) |
| Collections `query()` (50x over 2,000 rows w/ filter+sort+group+agg) | `2071.34 ms` | `1942.06 ms` | **6.2% faster** + WAL pragmas + rollup/relation enrichment |
| Collections `exportCollection()` (2,000 rows) | `62.93 ms` | `34.25 ms` | **1.84x faster** (direct single-query `allRows()`) |
| Layout data (`tree` + `recent` + `listTags` + `manifestStatus`, 500x / 500 pages) | `1169.80 ms` (`2.34 ms/call`) | `238.81 ms` (`0.48 ms/call`) | **4.90x faster** (`navKey()` memoization + stat-cached manifest) |

---

## 4. Shipped Improvements & Visual Evidence

Every feature shipped with strict read-only safety (`/_ui/*` remains `GET`/`HEAD` only, `COLLECTIONS_UI_WRITE=1` gates browser collection mutations, strict `script-src 'self'` CSP with zero inline event handlers) and verified in isolated Chromium sessions at desktop (`1440×900`) and mobile (`390×844`):

### Usability & Navigation
- **Command Palette 2.0** (`src/lib/components/Switcher.svelte`, `src/lib/client/commands.ts`): ETag-cached metadata, matched-character highlighting, prefix modes (`>` commands, `#` tags, `@` current-page headings), database matching, and debounced live `/_ui/search` snippets.
- **Global Shortcuts & Smart SSE** (`src/routes/+layout.svelte`, `src/lib/ui.svelte.ts`): `/`, `[`, `]`, `f` (Focus mode), `g` navigation chords, `?` cheat-sheet modal, plus SSE reload deferral while editing cells inline in `.database` or `.peek`.
- **Reading UX** (`src/lib/client/reader.ts`, `src/lib/components/Panel.svelte`, `Lightbox.svelte`, `LocalGraph.svelte`): metadata strip (reading time, word count, updated date, `History`, `Focus`, `Copy [[link]]`), reading progress bar, code-fence copy bar, hover `#` heading anchors, `IntersectionObserver` active outline, desktop wikilink hover preview cards (`/_ui/preview/...`), image/diagram Lightbox, and clean `@media print` rules.
- **Instant Search 2.0** (`src/routes/search/`): live debounced search (`replaceState`), `All` / `Pages` / `Database rows` tabs, `Relevance` / `Most recent` sort toggle, `-tag`, `-in:`, `type:row`, `db:` operators, and keyboard `↑`/`↓`/`↵` navigation.

### Features
- **Collections 2.0** (`schema v4`): `relation` & `rollup` (`count`, `count_values`/`sum`/`average`/`min`/`max`) property types, rich Markdown `content` per row with search indexing and row backlinks, Table inline editing, interactive footer aggregates, drag-and-drop Kanban **Board** view, **Gallery** grid view, **Row Side-Peek Drawer**, `+ New database` / `+ Property` builders, and browser CSV/JSON export (`/databases/:id/export`).
- **Knowledge Graph Explorer** (`/graph` & Panel Local Graph): interactive HiDPI Canvas force-directed graph with folder hues, 1-hop hover spotlight, pan/zoom/node dragging, orphan/draft filters, and node inspector.
- **Link Health & Audit Console** (`/health`): KPI cards and tabbed audit tables for dead wikilinks, broken heading anchors, ambiguous shorthand links, orphan pages, and manifest validation issues.
- **Revision History & Diff Viewer** (`/history/[...path]` & `/activity` Diff links): timeline cards plus side-by-side Split, Unified diff, and raw snapshot views.

### Visual Gallery

![Collections Table view with inline editing, clickable relation pills, colored chips, and footer aggregates](assets/collections-table-desktop.png)
![Collections Kanban Board view with column sums and quick move controls](assets/collections-board-desktop.png)
![Collections Gallery view on desktop](assets/collections-gallery-desktop.png)
![Collections Row Side-Peek drawer with relations, rendered Markdown preview, and backlinks](assets/collections-peek-desktop.png)
![Collections mobile card view below 640px](assets/collections-table-mobile.png)
![Command Palette 2.0 with fuzzy highlights and live search snippets](assets/command-palette-desktop.png)
![Reading UX with metadata bar, Local Graph, active outline, and floating wikilink preview card](assets/reading-ux-desktop.png)
![Reading UX mobile viewport](assets/reading-ux-mobile.png)
![Instant Search 2.0 with live results, type tabs, and operator chips](assets/search-instant-desktop.png)
![Knowledge Graph Explorer with 1-hop spotlight and Node Inspector](assets/graph-desktop.png)
![Knowledge Graph mobile viewport](assets/graph-mobile.png)
![Link Health and Audit Console](assets/health-desktop.png)
![Page Revision History and Split Diff viewer](assets/history-diff-desktop.png)
