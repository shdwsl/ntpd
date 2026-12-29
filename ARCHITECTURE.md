# ntpd — Architecture

A personal note-taking application inspired by Logseq: outliner, typed objects,
Lua queries, a thinking board with stylus drawing, and storage in Markdown + git.

This document records settled design decisions and open questions. It is updated as development progresses.

---

## 1. Principles

1. **Markdown is the source of truth.** Everything belonging to the graph lives in `.md` files and is tracked in git.
   Any cache is derived and rebuilt from files.
2. **One core in Rust.** Clients (desktop, mobile, web, sync server) are thin shells over a single API.
3. **All changes go through operations.** No direct text editing: `InsertBlock`, `MoveBlock`,
   `SetProperty`, `AddBoardElement`… This gives us undo/redo, Lua transforms, and, in the future, CRDT collaboration.
4. **One UI across all platforms**, adapted for touch and stylus. Logseq-style hotkeys.
5. **Code from a repository is untrusted.** Plugins and views arrive via `git clone`,
   so sandboxing and explicit trust are mandatory.
6. **Fast startup.** Show the last page from cache immediately and index in the background.

---

## 2. Stack

| Layer | Choice | Notes |
|---|---|---|
| Shell | Tauri 2 | Windows / macOS / Linux / iOS / Android |
| Frontend | TypeScript + SolidJS | Fine-grained reactivity for large trees |
| Block editor | Rendered block → textarea / CodeMirror 6 on focus | Logseq model |
| Scripts, queries, plugins | Luau via `mlua` | Sandboxed, compiles to WASM |
| Index | SQLite (`rusqlite`) + FTS5 | Derived cache, in `.gitignore` |
| File watching | `notify` | External edits, `git pull` |
| Git | `git2` behind a trait, later `gix` | |
| Secrets | `keyring`; Keychain / Keystore on mobile | SSH keys, tokens |
| Diagrams | mermaid.js | |
| Board | Hybrid: canvas (strokes, shapes, arrows) + DOM (cards, tables) | |
| Ink | Custom stroke engine in Rust + native "wet ink" layer on iOS/Android | See §7 |
| Collaboration (later) | Loro (CRDT, movable tree) | |

---

## 3. Structure

```
crates/
  syntax/    — md parser + canonical serializer
  model/     — graph: pages, blocks, links, types; operations, transactions, undo
  index/     — SQLite cache, incremental rebuild, search
  script/    — Luau: queries, transforms, views, plugins, permissions
  views/     — view registry, UI tree, render cache
  board/     — board model: elements, arrows, frames
  ink/       — stroke geometry (smoothing, pressure, eraser, compression)
  vcs/       — git: commits, fetch/merge/push, block-level merge, keychain, secret scanning
  collab/    — (later) CRDT sessions
  api/       — facade: commands and events (serde)
apps/
  cli/          — `ntpd` CLI: subcommands over the graph for scripts and pipes, `ntpd repl` interactive mode
  app/          — Tauri (desktop + mobile), native ink plugins for iOS/Android
  web/          — (later) same frontend, core in WASM / via server
  sync-server/  — (later) session relay
```

---

## 4. Storage

**A graph = one git repository.** Multiple repositories are multiple independent graphs
(each with its own index, config, and plugins). There are no cross-graph links.

```
<repo>/
  journals/2026-10-30.md
  pages/*.md
  types/*.md              — type definitions
  properties/*.md         — shared properties (including workflows) reused across types
  boards/*.board          — board elements (JSON Lines)
  boards/*.ink            — stylus strokes (compressed, separate)
  assets/                 — images, attachments
  .ntpd/
    config.toml           — sync mode, commit template, graph hotkeys
    plugins/              — graph plugins
    views/                — graph views (Lua + CSS)
    cache.db              — index (in .gitignore)
```

### Page Format
A custom format adapted for readability on GitHub/GitLab; importing from Logseq is handled by a converter.

**Importing from Logseq DB** (`crates/logseq`, `ntpd -g <dir> import logseq <Logseq graph>`): reads
`db.sqlite` directly and read-only (DataScript datom trees in transit + transaction tail).
Pages and journals → files; `[[uuid]]` → `[[Page]]`, `((id))` (the block receives a short id), or
an image; tags → `#tag` (on pages — `tags:` in frontmatter); status → task marker; code and quotes →
fence and `>`; custom properties → `key:: value`. Custom tags become types
(`kind: type`, `extends`, `properties`), custom properties become property pages
(`kind: property`, `type`, `values`, `many`). A page and a tag with the same name are merged into one page. Asset files are copied into
`assets/`; images reference them relative to the graph root (`assets/<uuid>.png`), and the app displays
local images only from there. Existing pages are never overwritten, so re-running changes nothing.

| Item | Decision |
|---|---|
| Page properties | YAML frontmatter |
| Structure | outline lists `- ` only (like Logseq); files are edited through the app |
| Block id | `^a1b2c3` at the end of the block's first line; 6 base36 characters; only on blocks that are referenced |
| Block properties | `key:: value` lines beneath the block |
| UI state (collapsed state, etc.) | not in files; stored in local cache |

```md
- Read "Dune" ^k3f9x2
  status:: reading
  rating:: 4
  - nested block with **markdown**, [[link]] and ((k3f9x2))
```

Markdown inside blocks is rendered like in Logseq (rendered when idle, source when editing).

Canonical serialization details (`crates/syntax`):
- indentation is 2 spaces per level; on read, tabs count as 2 columns and odd indents are accepted;
- block layout: first line on the `- ` line with `^id` at its end, then properties, then the rest of the text, then children;
- if block text starts with a code fence, the `- ` line stays empty and the id is written as an `id::` property;
  on read, `id::` with a valid short id is also accepted (a UUID from Logseq remains a regular property);
- text lines that would otherwise parse as structure are escaped with `\`: `\- …` (otherwise a child block),
  `\key:: …` immediately after properties, `\^abc123` at the end of the first line. Nothing is escaped inside a code fence;
- `ntpd-created::` and `ntpd-updated::` are reserved block metadata (UTC ISO 8601, six fractional digits).
  A missing update time defaults to creation time. The model separates these from editable properties;
  Lua exposes them as `created` and `updated` unless an explicit property overrides that name.
  Only new blocks get creation dates; actual text/property edits update the latter timestamp.
  Imports, reload, undo and redo preserve dates, including unknown dates on older blocks.
- block text is normalized: no trailing spaces or trailing blank lines, unclosed fences are closed;
- text outside an outline (e.g., a heading before the first `- `) becomes a top-level block on read with a warning.

Invariant verified by a property test: for normalized blocks, `parse(serialize(page)) == page`.

### Page Names and Files
- Files are named after pages so the repository stays human-readable: `/` becomes a folder (`Projects/ntpd` → `pages/Projects/ntpd.md`),
  filesystem-unsafe characters (`\ : * ? " < > |`, control chars, leading dot, trailing dot/space)
  are stripped (`What? Why` → `pages/What Why.md`), and Windows reserved names get a `_` suffix.
- If the path cannot represent the exact name (stripped characters, colliding path → ` 2` suffix), the name is written to
  frontmatter as `title:`. On read, name = `title`, otherwise derived from the path. In memory, the name lives only on the page,
  and `title` is generated on write; it cannot be set via a frontmatter operation.
- The path is assigned on first write and does not change on its own afterward (renaming changes it).
  Empty folders left behind after deleting pages are removed.
- Page lookup by name is case-insensitive; two pages differing only in case cannot coexist.
- A page that is referenced (`[[…]]`, `#…`) exists for the user even without a file: search and
  `[[` autocomplete find it (in the casing from the link), and the file is created only when the first block is added.
- Journals live at `journals/YYYY-MM-DD.md`.
- Opening a graph does not touch files; a page is rewritten in canonical form only after an edit.
  A page with no blocks and no frontmatter has no file.

### Model (`crates/model`)
- In memory, blocks are addressed by an internal `BlockKey` (never written to disk); a short `^id` is created
  when a block is first referenced (`ensure_id`).
- Primitive operations: `InsertBlock` (subtree with keys), `DeleteBlock`, `MoveBlock`, `SetContent`,
  `SetProperties`, `SetBlockId`, `CreatePage`, `DeletePage`, `SetFrontmatter`. Each validates before
  mutating and returns its inverse; a transaction is atomic (rolls back completely on error) and produces a single undo step.
- Outliner commands (`edit::split`, `indent`, `outdent`, `move_up/down`, `move_to` (drag-and-drop), `join_with_previous`, `delete`)
  only build lists of operations. Behavior matches Logseq: Enter at the start of a block inserts an empty block above,
  Shift+Tab pulls following siblings in as children, Backspace at the start merges with the previous block and preserves `^id`.
- Page renaming (with link rewriting) runs after the index because it needs backlinks.
- External edits (`git pull`, external editor): `reload_file` replaces the page's contents as a normal transaction
  (undo works), without marking the page dirty for write. Our own writes are recognized by file hash. If a page
  has unsaved edits, those win (a conflict is returned to the caller).

### Index (`crates/index`)
- SQLite in `.ntpd/cache.db`: pages, blocks, properties, links (`[[…]]`, `#tag`, `((id))`, including inside property
  values), and FTS5 over block text. Derived cache: recreated whenever the schema version changes.
  The schema version is also bumped whenever what the parser considers a link changes: a page is only reindexed
  when its text changes, so stale links would otherwise remain in the cache.
- A block in the index is addressed by `(page, document-order position)` — internal keys do not survive process restarts.
- After each transaction, the index receives the changed pages (`Graph::take_changes`); on startup,
  `sync` reindexes only pages whose hash changed.
- Benchmark (2000 pages × 100 blocks, release): opening graph 100 ms, initial indexing ~1 s,
  warm startup 70 ms, backlinks < 1 ms, search ~25 ms.

### API (`crates/api`)
- `Core` per open graph: queries return serializable views (`PageView`, `RefGroup`,
  `SearchResult`), edits take `EditCmd` commands (serde, `{"cmd": "split", …}`) returning an `Outcome`
  (where to place the cursor, which pages changed). Text offsets are in UTF-16, matching JS.
- The client holds `Core` behind a mutex, calls `tick` every ~200 ms (autosave 1 s after an edit),
  and forwards watcher events (`watch`, `notify` with 300 ms debounce) into `files_changed`.
- Text edits to a single block with pauses < 3 s coalesce into a single undo step.
- Renaming a page rewrites `[[…]]`, `#…`, `#[[…]]` across all referencing blocks (one transaction).
- A page that does not yet exist is returned empty (`exists: false`); the first block creates it
  (as a journal if the name is a `YYYY-MM-DD` date).
- `.ntpd/.gitignore` with `cache.db*` is created when opening a graph.

Files do not need to be "pretty" — what matters is that they remain readable without the app.
Therefore the parser is **not lossless**: on write, a file is serialized in **canonical form**
(deterministic indentation, deterministic property order). Determinism matters for git: editing a block
changes only its own lines, keeping diffs small and simplifying merges.

---

## 5. Types and Objects

- **Type** — any tag, as in Logseq: `#ntpd-review` is already a type, just without an explicit definition. A page with
  `kind: type` in frontmatter (folder does not matter) declares it: property schema, inheritance
  (`extends`), icon, workflow, views. Implemented in `crates/schema`.
- **Property** — a page with `kind: property`: defined once, applies to that key everywhere (key is the
  page name or `key:`), and types include it via `use:` or simply list keys.
- **Object** — a block with a tag (`#Book` or `tags:: Book`) or a page with `tags:` in frontmatter.
  Multiple types are allowed. The schema is rebuilt by the core after every change (only frontmatter is read).
- **Inheritance:** the property schema merges down the chain; views are inherited and can be overridden.
- **Property types:** `text`, `number`, `enum`, `date`, `ref(to: Type)`, `image`, `url`, `bool`, … —
  each has a renderer (`stars`, `progress`, `badge`…) reused across cards, tables, and lists.
- Schema validation produces warnings rather than blocking (files can also be edited by hand).
- **In the UI** (`Props.tsx`): values are rendered and edited according to their type — stars (`display: stars`),
  progress bars, colored enum badges with a picker, checkboxes, dates (date picker → `[[YYYY-MM-DD]]`),
  links, images. An object also displays unfilled properties from its types so they can be filled in immediately.
  Page frontmatter is displayed with the same property UI at the top of the page; a type page additionally
  shows its schema (own and inherited properties) and all of its objects (collection view, selected view
  remembered per device).
- **Schema editing on the type page** (`TypeSchema.tsx`): "+ Add property" (key with autocomplete),
  clicking an own property opens an editor — name, type, "multiple values", enum values with color and
  (for workflow) category and order, `min`/`max`/display for numbers, target type for refs, description, delete.
  Each edit is a `set_type_property` command: one property under `properties:` in the type page's frontmatter,
  written concisely as if by hand (`due: date`, `values: [sf, drama]`), in a single undo step. Inherited
  properties are edited on the parent (link to its page); built-in `Task` properties can be overridden (creating
  the `Task` page) but not deleted. A key with a property page is included as `key:` without repeating its definition.
- **Property visibility** (`show:` in its definition, like "Hide by default" / "Hide empty value" in Logseq):
  `always` — default, visible on an object even when empty (for quick entry); `filled` — shown only when filled
  (default for built-in `Task` fields); `hidden` — hidden even when filled, with a "N hidden properties" pill on the block
  that reveals them on click (remembered like collapsed state); everything is visible while editing.
  Empty `filled` / `hidden` fields are revealed via "Show all fields" in the bullet menu or `z p` on selected blocks
  (no empty-field pills are shown under every task — that would be noise) and can be filled immediately; "hide" collapses
  empty and hidden fields again. Typing `::` in the editor suggests empty fields of the block's types first and omits keys
  the block already has.
  Configured in the property editor on the type page ("Show on object") or on the property page.
- **Definition-page fields** (`meta.ts`): on a `kind: property` page, its own fields — `type`, `show`,
  `description`, `many`, `key`, `display`, `min`, `max`, `to` — are properties with their own definitions:
  `type` and `show` use pickers, explanations appear in tooltips, empty `type`, `show`, `description` are
  visible immediately, and the rest are suggested first on "+ property". `kind` uses a picker
  (type / property / view); on a page without it, the key is suggested once you type a prefix (`k…`),
  rather than first on every page — so a tag can become a type without editing raw files.
- **Adding a property:** on a block — in the editor by typing `::` (like Logseq), `/Property` (inserts `::`), or
  `key:: value` + Enter; there are no buttons on blocks. On a page — "Add property" in the title menu, and once
  properties exist, "+ property" appears below them on hover.
  **Autocomplete:** keys come from those used in the graph, property pages, and types (prefix matches first,
  then by frequency); values come from enum definitions, then values previously used for that key (case-insensitive,
  supporting Unicode/Cyrillic). Picking a value in the editor turns the line into a property immediately; a custom
  typed value is accepted on Enter unless a suggestion was selected with the arrow keys. Dropdowns are custom, not `<datalist>`/`<select>`.
- **Schema validation** is advisory, not blocking: a value outside an enum list, a non-number or out-of-range `min`/`max`,
  a non-boolean, or a non-link is underlined with a wavy line, with the reason in a tooltip.
- **Type icon** (`icon:`) — an emoji or a name from a small built-in set (`book`, `bug`, `person`, `film`,
  `idea`, `project`…); shown in place of `#` on the tag and in the type page header. Block tags
  are rendered as pills to the right of the block rather than inline in text (the file text is unchanged).
- **Card** (`card:` on a type, inherited from the nearest ancestor) — which properties go where in
  gallery, kanban, and on the board: `card: { cover: cover, title: name, subtitle: author, badges: [genre], accent: status }`.
  `accent` is an enum whose color tints the card edge. Without `card:`, the card shows the first few properties.

### Tasks and Workflow Statuses

**Workflow** is an enum property with `workflow: true`. Its values are **markers**: uppercase words
at the start of a block (`- DOING Write parser`), cycled with a hotkey (`mod+enter`).
Each status belongs to one of four **categories**: `todo`, `active`, `done`, `canceled`.
Categories keep shared features independent of specific wording: strikethrough on completed items,
child-task progress, hiding closed items in the agenda, and time tracking.

**Built-in `Task` type:**
```yaml
kind: type
name: Task
properties:
  status:
    type: enum
    workflow: true
    values:
      TODO:     { category: todo }
      DOING:    { category: active, color: blue }
      DONE:     { category: done }
      CANCELED: { category: canceled }
    cycle: [TODO, DOING, DONE]
  priority:  { values: { urgent: { color: red }, high: { color: orange }, medium: { color: yellow }, low: { color: gray } } }
  deadline:  { type: date }
  scheduled: { type: date }
```

**A block with a marker is a `Task` object, like in Logseq,** even without `#Task` in the text: the file stays
`- TODO buy milk`, and the core adds the type (`block_types`). Exception: a block whose own type declares a workflow
(`#Bug`, `#Book`) is an object of its own type only. Thus `objects("Task")` returns all such tasks, a task
has `Task` fields, and the `Task` page displays its schema. The `Task` page is optional; if it exists,
its properties extend and override the built-ins (a property page with the same key does too).
In the UI, implicit `Task` is not shown as a tag pill, and its fields are shown only when filled:
they are added via `/Priority`, `/Deadline`, `/Scheduled`, or in a table.

**Being a task means having a workflow property, not inheriting from `Task`.** Any type can declare its own
workflow property without extending `Task`. `Task` is simply the built-in type for markers without such a type.

```yaml
# types/Bug.md — no inheritance, workflow declared directly
---
kind: type
properties:
  status:
    values:
      NEW:     { category: todo }
      TRIAGE:  { category: todo, color: orange }
      FIXING:  { category: active }
      REVIEW:  { category: active, color: purple }
      CLOSED:  { category: done }
      WONTFIX: { category: canceled }
    cycle: [NEW, TRIAGE, FIXING, REVIEW, CLOSED]
  severity: { type: enum, values: [low, high, critical] }
---
```
```md
- FIXING Parser crashes on empty frontmatter #Bug
  severity:: high
```

**Shared workflows.** A workflow property can be defined once on a separate page and reused across types:
```yaml
# properties/dev-status.md
---
kind: property
type: enum
workflow: true
values: { NEW: { category: todo }, FIXING: { category: active }, CLOSED: { category: done } }
cycle: [NEW, FIXING, CLOSED]
---
```
```yaml
# types/Bug.md / types/Feature.md
properties:
  status: { use: dev-status }
```

Rules:
- `tasks()` returns all objects with a workflow property, regardless of type. Narrow with regular `where`
  (`tasks():where{ type = "Bug" }`, `{ category = "active" }`).
- The journal agenda is built by dates (`scheduled` / `deadline`), not by type: any object with those
  properties can appear in it.
- If a type **does not** want to count as a task (e.g., `Book` with `WANT / READING / READ` statuses just
  for markers and cycling), set `task: false` on the workflow: markers work, but it stays out of `tasks()` and counters.
- Inheriting from `Task` remains possible — simply as a way to reuse its statuses and fields.
- **Marker resolution:** if a block has a tag for a type with a workflow, the marker is looked up in that type's statuses;
  without such a tag, in `Task`'s statuses. An unknown word is just plain text.
- Kanban via `:group("status")` orders columns according to the workflow's `values` order.
- Category queries work across all task types at once:
  `tasks():where{ category = "active" }`.
- A workflow is a property with `workflow: true` **or** values that specify `category`. By default, `cycle`
  includes all non-canceled values. A value without a category defaults to `todo` (the last one to `done`).
  The built-in `Task` (TODO / DOING / DONE / CANCELED; Logseq's LATER / NOW are converted to TODO / DOING on import)
  is replaced by a `Task` type page with its own workflow. Status icons are drawn by category, color from the value.
- The `Task` page (with or without a file; search always finds it) lists all tasks — `tasks()`, like
  the TODO page in Logseq; a status page (`TODO`, `DOING`…) lists tasks with that status.
- **Collection view settings** (type page, tasks, query block): filter (field is any of / none of /
  contains / is empty), multi-field sorting (status follows workflow order), and table columns.
  They apply across all views and are remembered per device for each collection. Default columns on a type
  page are its own properties, status, tags, and page; properties from other types can be toggled under "Columns".
  In a query block, all columns are shown by default. Status in a table can be changed directly in the cell.
  Ctrl+Enter, clicking the status icon, and the `/` menu all operate on the block's type statuses.
- Later: time tracking for the `active` category (like Logseq's logbook), recurring tasks (`+1w`).

```yaml
# types/Book.md
---
kind: type
extends: Media
icon: book
properties:
  author: { type: ref, to: Person }
  rating: { type: number, min: 1, max: 5, display: stars }
  status: { type: enum, values: [want, reading, done] }
  cover:  { type: image }
views:
  card: book-card.lua
---
```

---

## 6. Views

One rendering system shared across notes, boards, and plugins.

### Two Levels
1. **Item view** — how a single object is rendered in context:
   `card` (board, gallery), `list-item`, `row` / cells (table), `inline` (link in text).
2. **Collection view** — how a set of objects is laid out:
   `table`, `list`, `kanban`, `gallery`, plus custom ones (`timeline`, `calendar`…).

### Three Levels of Complexity
1. **Auto** — derived from the type schema with zero configuration.
2. **Declarative** — in the type definition (`cover`, `title`, `badges`, `accent`…).
3. **Lua** — a function returns a tree of UI primitives + isolated CSS.

```lua
return function(obj, ctx)
  return ui.card { class = "book " .. obj.status,
    ui.image(obj.cover, { fit = "cover", h = 160 }),
    ui.title(obj.name),
    ui.text(obj.author.name, { muted = true }),
    ui.prop(obj, "rating"),
  }
end
```

Arbitrary JS is disallowed: the UI tree is serializable (works everywhere) and safe.

**Primitives (initial set):** `card`, `stack`, `row`, `grid`, `text`, `title`, `image`, `icon`,
`badge`, `prop`, `link`, `progress`, `divider`, `checkbox`, `button`. Extended as needed.

**Interactivity:** a view can mutate data (checkbox → `status`, stars → `rating`).
An event invokes a Lua handler → it returns operations → applied through the shared transaction layer (undo works).

**CSS:** full CSS, isolated inside the card's Shadow DOM. External `url()`
(an untrusted graph must not phone home via resource loads) and `position: fixed` are disallowed.

### Where Views Are Used
- **In notes:** a query block with a chosen view.
  ````md
  ```query view=table
  return objects("Book"):where{ status = "reading" }:sort("-rating")
  ```
  ````
  The view is switched in the UI and saved in the block's fence parameters (`view=` on the fence line — a normal
  edit, undoable). Four built-in views exist today (`apps/app/src/Query.tsx`):
  - `table` — a "Name" column plus one column per property encountered (values rendered according
    to the schema: stars, enum badges, links), click-to-sort headers; for blocks, a page column;
  - `list` — status, name, page; with `:group()`, sectioned by group;
  - `kanban` — columns from `:group()`, or grouped by task status if ungrouped;
  - `gallery` — cards with the first image from properties or text.

  In kanban, a card can be dragged to another column: for a workflow status this updates the block marker,
  otherwise the block property or page frontmatter (the "—" column clears the value).

  **What the view switcher offers** is configurable ("⋯" in the switcher): per query via `views=table,Shelf` on
  the fence line, per graph via `[views] switcher = [...]` in `.ntpd/config.toml` (travels with the graph; `Core::
  view_switcher`), otherwise the four built-ins. A view page appears there only if added
  (not every `kind: view` page is a query view — some are cards); the currently active view
  (`view=`) is always shown. Missing names (deleted pages) are skipped.
  Custom views also work outside blocks — on type pages and in guide examples: running a query from source with a view
  (`Core::query_source`), with handler events targeting `ViewTarget::Source { source, view }`.

  Without `view=`: grouped → kanban, objects with properties → table, otherwise list. Lua errors and plain text
  results (`return "…"`) are displayed as-is. Clicking "Query" opens the editor; clicking a name opens
  the object (Shift opens it in the right sidebar). Results recompute on any graph change.
- **Diagrams:** a ```` ```mermaid ```` block is rendered by Mermaid (lazy-loaded in a separate chunk) with
  `securityLevel: "strict"` — diagram text cannot inject HTML or scripts. Theme follows the system theme;
  on error, the source remains visible with a red bar and the error message in a tooltip.
- **On the board:** object references (`card`) and query cards (any collection view).
- **Inline links** in text (`inline`).

### Lua Views (Current Implementation)
- **View page** — `kind: view`: the first ```` ```lua ```` block is the code, the first ```` ```css ```` block is the stylesheet.
  Edited right inside the app and synced with the graph via git.
- **Type card:** `views: { card: BookCard }` on a type (inherited, overridden by own) — a function
  `function(obj, ctx)` called per object; rendered in gallery and kanban instead of the default card.
  Both this and declarative `card:` are configured on the type page ("Card" under properties, `TypeSchema.tsx`;
  `set_type_card` writes `card:` and `views.card` without touching other roles in `views`).
- **Collection view:** `view=Shelf` on a query block when `Shelf` is a view page: `function(q, ctx)`
  receives the whole query (can call `q:sort()`, `q:group()`); add to the switcher via "⋯".
- **A view page** shows what it is used for (which types use it as a card, or as a query view) and
  links to the "Views" guide; blocks can be inserted via `/Lua code` and `/CSS`.
- Primitives: `card stack row grid text title md image icon badge prop link progress divider checkbox button`;
  options: `class`, `muted`, `gap`, `columns`, `h`, `fit`, `color`, `page`/`item`/`url` on links.
  `ui.prop(obj, "rating")` renders and edits a property using its schema renderer. `ui.checkbox{ item = obj, bind = "read" }`
  updates a property directly; `on_click` / `on_change` are Lua handlers. `cond and ui.badge(x)` with a false
  or nil condition renders nothing and does not cut off subsequent children (`view.lua` iterates all numeric
  keys; `false` in the tree is treated as empty).
- **Handlers:** functions never leave Lua; in the tree they are represented by indices. An event re-renders the view
  (for that object only) with mutation functions enabled, invokes the handler, and applies its edits as a single
  undo step. Mutating during render is forbidden — only inside handlers.
- **Isolation:** each view gets its own shadow root; app styles are copied in, while the view's CSS
  cannot leak out. CSS is sanitized in the core: declarations and rules containing `url(`, `@import`,
  `expression(`, `image-set(`, `src:`, or `position: fixed` are stripped. No raw HTML from the graph — only
  known primitives; Markdown goes through the same safe renderer. Tree limits: up to 5000 elements, max depth 32.

### View Sources (Registry)
built-in → from plugins → from `.ntpd/views/` in the graph → from the type definition (most specific wins).

### Pipeline
Lua runs in the core → output is cached by `(object version, view)` →
serialized tree is sent to the frontend → Solid renders it. Changing a property re-renders only what is affected.

---

## 7. Board

A board is a standalone document for thinking. **Nothing is written back to the graph from it automatically.**

### Elements
| Element | Storage |
|---|---|
| Graph object reference (rendered via `card`) | in the graph; on the board — position, size, view override |
| Local card (may have a type and properties) | on the board |
| Query card (table / list / kanban / gallery / custom) | query on the board, live results |
| Shapes: rectangle, ellipse, diamond, line, text, sticky note | on the board |
| Arrows — visual, anchored to elements by id | on the board |
| Frames — groups/regions | on the board |
| Stylus strokes | `*.ink` |

- **"Save to graph":** local card → page / journal block / block on a page;
  the element is replaced by a reference with the same id (arrows and groups are preserved). Single transaction.
- **From a query card**, an object can be dragged onto the board as a reference.
- **The index reads boards:** search across text on boards; in a page's sidebar — "On boards: …".

### Drawing (Target: Notability / Freeform Quality on iPad)

A plain WebView cannot reach this bar (latency, no predicted touches, no Pencil gestures).
Therefore ink is split into two layers:

- **"Wet ink"** — the stroke currently being drawn:
  - iOS: native layer above the WebView (Tauri mobile plugin, Swift): `coalescedTouches` +
    `predictedTouches`, rendered via Metal / CoreAnimation, Pencil gestures (double tap / squeeze → switch tool, hover preview).
  - Android: native layer on `androidx.graphics.lowlatency` / Jetpack Ink.
  - Desktop/web: canvas with `desynchronized: true`, `getCoalescedEvents` / `getPredictedEvents`.
- **"Dry ink"** — finished strokes: sent to the core (`crates/ink`) and drawn by the shared
  canvas renderer, cached in tiles.
- Stroke geometry (smoothing, pressure, tilt, outline) is computed by **the same Rust code**,
  so strokes look identical on every platform and across both layers.

Features:
- pencil draws, fingers pan/zoom (palm rejection); optional "draw with finger" mode;
- pen, highlighter, eraser (whole-stroke and partial), lasso (select → move/scale/recolor);
- "hold at the end" → snap to line / shape (shape recognition);
- smooth zoom on an infinite canvas.

Storage: `*.board` — JSON Lines, one element per line, sorted by id (readable diffs, easy merges).

### Current Implementation (`crates/board`, boards in `crates/model`, `Board.tsx` screen)
- **Link from a note:** `[[board:Board Name]]` opens the board; after `[[board:`, the editor
  autocompletes existing boards. This is a distinct link kind, not a page: it does not appear in
  missing pages or page backlinks, and is unaffected by page renames.
- **Board list:** a responsive grid of cards showing the name and element count,
  without loading board contents or thumbnails. Filtering, creation, and two-click confirmed deletion
  stay in the list; long names wrap inside the card.
- **File:** `boards/<name>.board` (`/` in the name creates a folder; characters invalid in paths are
  stripped on creation). Element format: `{"id","type","x","y","w","h","z",…}`: id is 6 chars
  `[a-z0-9]`; keys in fixed order, zero/empty fields omitted; integer coordinates.
  Fields: `shape` (`rect`/`ellipse`/`diamond`), `color` (palette name or `#rrggbb`), `text` (card
  markdown, label, frame title), `tag`/`props` (type and properties of a local card), `page`/`block`
  (reference to a page or block `^id`), `query`/`view`, `from`/`to` (arrow endpoints — element ids;
  a free endpoint uses `(x, y)` → `(x + w, y + h)`). Unknown fields are preserved as-is; lines that
  fail to parse as an element (corrupt JSON, duplicate id) are kept at the end of the file with a warning. An empty board is an empty file.
- **Operations** share the same transaction and undo layer as pages: `CreateBoard`, `DeleteBoard`, `PutElement`
  (insert or replace), `RemoveElement`. That makes "save to graph" a single step. External file edits
  (git, external editor) are applied as an element-level diff; unsaved edits win.
- **API commands:** `create_board`, `delete_board`, `add_elements` (empty/colliding ids are replaced, arrows
  within a pasted group follow along), `put_elements` (`typing` — text edits to a single element within 3 s
  coalesce into one undo step), `remove_elements` (along with attached arrows). `board(name)` returns elements and
  the pages/blocks referenced by `ref` elements.
- **Screen:** boxes are DOM nodes in a transformed layer, arrows and lines are a single SVG overlay, strokes are a tiled
  canvas on top of everything (see "Ink" below). Tools: V select, H hand, P pen, M highlighter, E eraser, K lasso,
  C card, S sticky, T text, R/O/D shapes, A arrow, L line, F frame, G graph page. Dragging keeps a UI draft and commits
  a command on release; a frame drags everything fully inside it; an arrow to a shape clips to its contour (rectangle, ellipse, diamond).
  Double-click edits text or creates a new card; Delete, mod+C/X/V/D, arrow keys (Shift moves by 10),
  mod+]/[ bring forward/send backward, mod+A. Pan via wheel/two fingers, Space, or middle mouse button; zoom via pinch
  (WebKit sends `gesturechange`, Chromium sends ctrl+wheel), mod+wheel, mod+=/−, mod+0 for 100%, mod+1 to
  fit everything on screen. Board camera is stored locally (like collapsed state), not in the file. The board has its own keys;
  outliner normal mode is inactive there.
  Zoom buttons and commands use a shared 1.1 factor and its reciprocal for zooming out;
  mod+wheel sensitivity is reduced by 3×, large wheel events are clamped to the same 1.1 step,
  fine movements stay smooth, and the point under the pointer stays fixed. Native WebKit pinch
  and unmodified panning are unchanged.
- **Images from clipboard:** on the board, mod+V passes through to native `paste`: image files
  are saved via `save_asset` into `assets/` and added as Markdown cards at the center of the viewport,
  multiple images in a single undo step. Initial size is taken from the image without upscaling,
  capped at 640×480 and 75% of the viewport accounting for zoom. Single-image cards (including
  existing ones) fit the image within their bounds via `object-fit: contain` without cropping or distortion;
  native image dragging inside the board is disabled so grabbing the image moves the card itself.
  Markdown with text keeps normal layout. Inside text inputs, paste remains native.
  Copying/cutting elements stores them in an internal clipboard and replaces the system clipboard
  with a text marker (so an old image isn't pasted by mistake); when no image is present, `paste` inserts the elements.
  When invoked from the command palette, paste tries the Clipboard API and falls back to the internal clipboard if unavailable.
- **Query card** (Q): `query` is the same Lua as in query blocks; results are computed alongside the
  board and rendered with the same collection views; `view` can be switched inside the card. Inside the results area,
  pointer events are not intercepted (clicks, kanban, scrolling work just like on a page); drag the card by its
  header. Dragging an object out of the results onto the board creates a reference; a block receives an `^id`
  in the same step (`block_key` in `add_elements`).
- **"Save to graph"** (`save_card`): a card, sticky note, or text → a page (default name is the first line;
  if the first line equals the name, it is omitted from the body; `- …` lists become blocks, other text becomes one block
  per paragraph; `tag` → `tags`, `props` → frontmatter) or a block at the end of a page / today's journal (`tag`,
  `props` become block properties). The element turns into a `ref` with the same id, position, color, and arrows. Single transaction.
- **Search and "On boards":** boards live fully in memory, so no SQLite is needed: `search_boards` matches all
  query words in element text (in mod+K under the "Board · …" group), `boards_with(page)` finds references to
  the page or its blocks as well as `[[…]]`/`#…` in card text; on a page, an "On boards" line jumps straight
  to the board with the matching element selected and centered.
- **Merge** (`ntpd_board::merge_board`): by element id; when the same element is edited on both sides, merged
  field-by-field (if the same field changed differently, ours wins); deleted on one side and edited on the other keeps
  the edited version. Boards never produce conflicts requiring manual resolution.

### Ink (`crates/board/src/ink.rs`, `crates/model/src/ink.rs`, `crates/api/src/ink.rs`, `ink.ts`)

Strokes are **binary**, compressed, stored in a directory next to the board:
```
boards/reading-plan.ink/
  1761900000000-k3x9.ink   — segment: <write ms>-<4 random chars>, immutable once written
  1761900420000-a0q2.ink
```
- **Segment format:** `NTPI`, version `1`, records. Stroke (`1`): u64 id, tool (pen/highlighter), flags (has
  pressure / tilt), color `0xRRGGBB`, width f32, point count (varint), points — x, y in 1/16 board units,
  first absolute, rest deltas (zigzag varint, typically 2 bytes per coordinate), then one pressure byte
  and one tilt byte per point. Tombstone (`2`): id. Roughly 3–4 bytes per point.
- **Strokes are immutable:** moving, scaling, recoloring, or partial erasing writes new strokes + tombstones.
  Id = milliseconds << 20 | 20 random bits: sorting by id yields draw order (moved strokes move to the top).
- **Live set** = all strokes across all segments minus all tombstones — independent of file order.
  Therefore merge is simply the union of files (filenames from different devices never collide): ink has no git conflicts.
- **Writing** happens alongside the board (same save debounce): unsaved additions and deletions flush as a single
  new segment; old files are untouched, so git only grows by the size of new strokes. **Compaction** triggers when
  segment count ≥ 24 or total records exceed 2 × live + 64: all live strokes are rewritten into one segment and old ones deleted.
- **External changes** (pull, another device): live set from files, minus our unsaved
  deletions, plus our unsaved additions — conflict-free.
- **No Git LFS:** files are small (KB to a few hundred KB), and libgit2 does not support LFS.
- **Operations:** `AddStrokes`, `RemoveStrokes` (with inverses — undo works like everything else). **API commands:** `add_stroke`
  (points `[x, y, pressure (<0 = none), tilt]`), `remove_strokes`, `transform_ink` (translate, scale around a
  point, recolor → new ids in `Outcome.elements`), `erase` (path and radius; `partial` splits strokes along
  the erased path), all in a single undo step and composable in `batch`. `recognize_shape(points)` runs without touching the core.
- **Outlines** are computed in Rust (`crates/ink`, a port of perfect-freehand; pen and highlighter presets live in
  `crates/api/src/ink.rs`, cached by id): `board()` returns `strokes` — `{id (hex), tool, color, size,
  outline, bounds}`. The app fetches the board without outlines (`board_view(name, false)`) and requests
  `stroke_outlines(board, ids)` only for strokes it has not seen yet, since a stroke under a given id never changes.
  Tilt widens the highlighter (`tilt_width`), pressure (or simulated pressure for mouse) modulates the pen.
- **Shape recognition** (`crates/ink/src/shapes.rs`): checks ellipse first (mean radial error ≤ 7%),
  otherwise extracts corners via RDP → line segment, triangle, rectangle (axis-aligned if nearly straight), quadrilateral.
- **UI (desktop):** dry strokes render on a full-screen canvas above elements, composited from cached tiles
  (`inkTiles.ts`): 256 CSS px at a zoom "bucket" (next power of two ≥ zoom, ⅛…4), so a tile is only ever
  downscaled, by at most 2×. Panning and zooming blit a few dozen bitmaps instead of rasterizing every
  path (3000 strokes at 60 fps). Strokes are indexed in a spatial grid by bounds, with `Path2D` cached by id; highlighters
  draw underneath pens, semi-transparent. Tiles touched by an edit repaint immediately (no flicker); tiles newly
  revealed by the camera paint within a ~6 ms per-frame budget while adjacent-bucket tiles fill in; 96-tile LRU. Selected,
  being-erased, and being-moved strokes leave the tile cache for an SVG overlay (highlight, transform). Wet stroke renders on a
  full-screen canvas with `desynchronized: true`, points from `getCoalescedEvents`, tail from `getPredictedEvents`, outline via
  perfect-freehand JS with the same presets; a finished stroke stays on the wet canvas until the core returns it on the board (no flicker).
  Holding the pen ~0.6 s in place triggers `recognize_shape` and replaces the stroke with a shape. Eraser: whole-stroke mode highlights
  touched strokes and deletes exactly those (`remove_strokes`); pressing E again switches to partial (`erase`). Lasso selects strokes
  with more than half their outline inside and elements whose center is inside; dragging the bounding box moves (corner scales),
  updating strokes and elements in one `batch`; the toolbar offers recolor and delete. Color `#000000` is "ink":
  rendered in the theme's text color. Tool color and thickness are stored locally. Mouse and touch do not report pressure (simulated).
- **Touch:** two fingers pinch and pan (via pointer events; WebKit `gesture*` events on touchscreens
  are ignored to avoid double-zooming); a second finger cancels whatever the first started. Once a pen has been seen
  (or on iPad with "Apple Pencil only" enabled in settings), a finger on drawing tools pans the board;
  "Draw with finger" in the tool bar allows finger drawing. On `pointer: coarse`, buttons are larger and zoom sits at the top.
- **iPad** (`apps/app/plugins/ink`, Swift; benchmarked in a spike): while pen or highlighter is active, Pencil input within
  the board (excluding its toolbars — JS sends their rects) is intercepted by a custom `UIGestureRecognizer` over WKWebView while fingers
  pass through to the webview — giving native palm rejection. Wet stroke uses a `CAShapeLayer` in a layer synced with the board camera
  (`set_camera` in webview coordinates, one call in flight, latest kept), points from `coalescedTouches`,
  tail from `predictedTouches`, outline from `crates/ink` over a C ABI with the same presets (`set_tool` from `ink.ts`).
  Hold ~0.6 s → `ntpd_ink_recognize` (same recognizer) plus light haptic feedback. Finished stroke →
  `strokeEnded` → `add_stroke`; once the dry stroke is on the board and 2 frames have elapsed → `ink_committed`, clearing the wet stroke.
  Eraser and lasso stay in the web layer (Pencil arrives as `pointerType: pen`). Pencil double tap / squeeze is configurable in
  Settings: "toggle eraser" switches eraser ↔ previous tool, "last tool" switches to the previous tool, palette options jump to drawing.
  Hover shows a brush-size circle. `Info.ios.plist` enables 120 Hz for CADisplayLink. libgit2 on iOS/Android links
  vendored OpenSSL (no system OpenSSL is available there).

---

## 8. Lua

- **Queries:** ` ```query ` blocks, rendered via a collection view.
  Hybrid API: `where` / `sort` / `limit` are declarative and compile to SQL against the index;
  `filter` / `map` with arbitrary functions run on the already-narrowed result.
  ```lua
  objects("Book")
    :where{ status = "reading", rating = { gte = 4 } }   -- SQL
    :sort("-rating")
    :filter(function(b) return #b.name > 10 end)          -- Lua
  ```

### Query API

**Sources**
| Function | Returns |
|---|---|
| `objects("Book")` | objects of the type, **including subtypes**; `objects("Book", { exact = true })` excludes subtypes |
| `pages()`, `blocks()` | all pages / blocks |
| `tasks()` | blocks with a task marker (`TODO`/`DOING`/`DONE`… — built-in `Task` type) |
| `search("text")` | full-text search (FTS) |
| `this` | current page/block where the query is running |

**`where` filters** — table of conditions; keys are combined with AND:
```lua
:where{
  status  = "reading",                       -- equals
  rating  = { gte = 4 },                     -- eq ne gt gte lt lte
  genre   = { any = { "sf", "fantasy" } },   -- in
  tags    = { has = "favorite" },            -- contains
  cover   = { exists = true },
  created = { after = "-7d" },               -- relative dates: today, -7d, +1w, start_of_month
  ["author.country"] = "UK",                 -- path through ref property → JOIN
}
:where(any{ { status = "done" }, { rating = 5 } })   -- OR
:where(none{ { status = "want" } })                  -- NOT
```

**Graph traversal:** `:children()`, `:parent()`, `:refs()` (what it links to), `:backlinks()` (what links to it).
Start from a single object: `from(this)`, `from(page("Orwell"))`. Each object appears in the result at most once.

**Dates** in `where`: `after`, `before`, `on`; values are `2026-10-30` or `[[2026-10-30]]`, compared
by day; relative values: `today`, `yesterday`, `tomorrow`, `-7d`, `+2w`, `-1m`, `+1y`, `start_of_week`,
`start_of_month`, `start_of_year`.

**Current implementation:** `where` executes in memory over collected objects; SQL compilation is a future
optimization (in-memory is fast enough for a personal graph). Paths through refs look up the page by value name.

**Sorting:** `:sort("-rating", "name")`; ref paths work too: `:sort("author.name")`.
Ref path depth is up to 3 levels.

**Aggregations**
```lua
:count()                    -- number
:sum("pages") :avg("rating") :min("created") :max("created")
:group("status")            -- groups { key, items } → used by kanban view
:group("author"):count()    -- per group
```

**Laziness:** a query is a builder and executes nothing until a terminal operation
(`:collect()`, `:count()`, `:first()`, iterating `for b in q do`). If a query block returns
a builder, the core executes it automatically.

**Reactivity:** the core records a query's dependencies (types, properties, pages used in the SQL portion)
and re-runs it when those change, with debounce. If a query uses `filter`/`map`,
it re-runs on any change to the affected types.

**Query block output:** a builder / list of objects → collection view;
a string / table / UI tree → rendered as-is (making it possible to build reports and mermaid diagrams from data).

**Limits:** query block — 200 ms and 64 MB by default (configurable in graph config);
exceeding the limit shows an error in the block instead of freezing the app.

**Code completion** (`queryComplete.ts`): inside ```` ```query ```` / ```` ```transform ````, the editor
suggests API functions, methods after `:`, types in `objects("…")`, keys (object fields and properties) in
`where{ … }`, `sort("…")`, `b.…`, property values and statuses inside quotes, operators, and relative dates.
After `:` and inside strings, Enter accepts the top match; for words, only ↓ or Tab accepts (Enter stays a newline).

**Guides** (`guides.ts`, `Guide.tsx`): built-in guides, not stored in the graph — covering what isn't obvious from the UI.
Guides: "Types and Properties" (frontmatter, `kind`, `extends`, workflow), "Queries", "Views". Accessible from the left sidebar ("Help"), command palette ("Help: Queries"),
"?" in a query header, a view page, and a type's "Card" section.
Written in Markdown; ```` ```query ```` in a guide is a live example: "Run" executes it against the open graph
(`run_query`) and renders it with the same collection view, "Copy" copies the query block; ```` ```transform ```` offers
"Copy" only (edits always go through preview in your own block); ```` ```view name=X ```` contains view-page
code (CSS after a `/* css */` line), and "Create page" creates it with `kind: view`.
Example code wraps rather than scrolling. Adding a new guide is a single entry in `GUIDES`.
- **Transforms** — a ```` ```transform ```` block: a script with the same query API plus mutation functions.
  Mutation functions do not modify anything immediately; they record changes (`crates/query/src/transform.rs`), and multiple edits
  to the same block merge into its final text. "Preview" shows each change as a line-by-line
  diff; "Apply" commits everything in one transaction: a single Ctrl+Z undoes it all, and any error midway
  rolls back everything done so far. Only what was previewed can be applied: the core re-runs the script and
  verifies the change token, otherwise asks to preview again. A script from another graph never runs automatically —
  only via explicit button click, and only after preview. Limit: 2 s.
  ```lua
  for b in objects("Book"):where{ status = "read" } do
    set(b, "finished", true)          -- block property or page frontmatter (nil removes)
    add_tag(b, "archive")             -- remove_tag; on pages, updates frontmatter tags
  end
  replace(item, "colour", "color")    -- Lua pattern over block text; set_content(item, text), content(item)
  set_status(task, "DONE")            -- marker validated against type workflow; nil removes
  delete(block)  append("Inbox", "text")  insert_after(block, "text")
  create_page("Name")  rename(page, "New name")
  return "what to show in preview"
  ```
- **Plugins** (in `.ntpd/plugins/<id>/`, synced with the repository) can extend:
  item and collection views, property renderers, code block renderers, commands, and hotkeys.
  Plugin UI is declarative (UI tree, the same `ui.*` primitives as Lua views, with the same CSS sanitization).

  ```toml
  # .ntpd/plugins/reading/plugin.toml
  name = "Reading"
  version = "1.0"
  description = "Books: start, finish"
  permissions = ["read", "write"]   # also "fs", "net"
  hosts = ["api.example.com"]       # for "net"; empty = anywhere; "*.example.com" = with subdomains
  [keymap.editing]
  "mod+shift+r" = "reading.start"
  ```
  ```lua
  -- .ntpd/plugins/reading/main.lua
  plugin.command{ id = "start", title = "Start reading", context = "editing", label = "📖",
    run = function(ctx)                -- ctx.context, ctx.block, ctx.selection, ctx.page
      set(ctx.block, "status", "reading")
      return "Reading"                 -- shown as a brief toast message
    end }
  ```
  ```lua
  plugin.view{ name = "Shelf", render = function(q, ctx) … end, css = "…" }   -- view=Shelf on a query
  plugin.view{ name = "Tile", kind = "card", render = function(obj, ctx) … end } -- views: { card: Tile }
  plugin.code_block{ lang = "chart", render = function(src, ctx) … end }      -- ```chart block
  plugin.property{ name = "dots", render = function(value, ctx) … end }      -- display: <id>.dots
  ```
  A view page with the same name takes precedence over a plugin. Plugin collection views appear in the query view
  switcher. Code block renderers support handlers (`this` is the block itself; mutations require `write`); property
  renderers are currently display-only (clicking opens normal editing). Files and network are closed during rendering.
  `main.lua` runs fresh on every invocation (manifest registration and each command run) — there is no state between
  calls except in files. Command id is `<folder>.<id>`; contexts are `global`, `editing`, `selection`.
  Command edits commit as a single undo step (like transforms). Plugin hotkeys apply only to the plugin's own commands and only on
  keys free in its context and in `global` (taken keys are reported in the palette); graph and user keymap layers
  can bind anything. Commands with a `label` in `editing` can be placed on the toolbar above the on-screen keyboard.
- **Permissions** (`crates/query/src/plugin.rs`): `read` — query API over the entire graph (without it, only what
  is passed in `ctx`); `write` — transform mutation functions; `fs` — `fs.read`/`fs.list` inside the graph folder
  (excluding `.git`, no `..` traversal or symlinks escaping the graph), `fs.write` — only inside `.ntpd/plugin-data/<id>/`;
  `net` — `http.request{ url, method, headers, body }` → `{ status, headers, body }` to allowed hosts.
  For missing permissions, the function exists but returns an error explaining the denial. At the top level of `main.lua`, files and network
  are unavailable. Limits: manifest load 500 ms, command 2 s (with `net`: 15 s, requests bounded by remaining time);
  memory 64 MB. Network requests currently hold the core lock, so a slow request delays other commands.
- **Trust** is stored per device, not in the graph (`<app config>/trust.json`: graph folder → plugin id →
  SHA-256 of its files). The core runs a plugin only while its files match the trusted hash, re-verifying on
  every command invocation. A new plugin or one modified after `pull` is disabled and prompts the user
  (`PluginsDialog.tsx`: plain-language permissions, "modified" badge); "Not now" defers until next open. "Graph plugins…"
  (palette, graph menu) toggles them on and off. After sync, plugins and keymaps are reloaded.

---

## 8a. Commands and Hotkeys

- **Everything is a command** with an id (`block.indent`, `nav.journals`, `board.tool.lasso`). Hotkeys, command palette,
  menus, touch toolbars, and plugins all go through a single command registry (`src/commands.ts`):
  `registerCommands([{id, context, title, label?, enabled?, hidden?, run}])` returns a disposer (each screen
  registers its own on mount). One id can exist in multiple contexts (`block.indent` in both
  `editing` and `selection`). A keypress routes to the first active context where it is bound and the command
  is `enabled`; otherwise it falls through. Active contexts: while editing a block — `editing` (handled by
  `Block.tsx` itself before structural Enter/Backspace/arrows), on a board — `ink` (when drawing), `board`, otherwise —
  `selection`; `global` is always last. Inside a text input, only global chords with a modifier fire.
- **Command palette** (`mod+shift+p`, `Palette.tsx`): lists commands available here with their bindings, word-filtered;
  invoked from an edited block, it restores focus to the block first. Keymap issues appear at the bottom.
- **Default keymap** follows Logseq.
- **Contexts:** `global`, `editing` (editing a block), `selection` (blocks selected),
  `board`, `ink` (a drawing tool is active).
- **Keyboard accessory bar** (touchscreens, `EditorBar.tsx`): outliner actions — indent/outdent, move,
  task, `[[ ]]`, `(( ))`, `#`, `/`, undo/redo, "done". Actions live in the command registry, where plugins
  can also contribute theirs (new ones start disabled until enabled); button set and order are per-device (⋯).
  Bar actions are `editing` commands that have a `label`, identical to their hotkey counterparts.
  The bar tracks the on-screen keyboard via `visualViewport` without stealing focus from the block.
- **Pasting** multiple lines into a block runs the `paste` command, converting Markdown to outline (`ntpd_syntax::from_markdown`;
  MCP writes the same way): content following a heading nests under it by level; lists become blocks as written
  (`*`, `+` → `-`, `[ ]`/`[x]` → TODO/DONE, numbers stay in text); each paragraph, code block, quote, table, or `---` becomes a block;
  our own outline passes through as-is; a single line is plain text. The first block continues the current one, text after the cursor
  moves to the end of the last pasted block, while a heading, code block, or table mid-text starts its own block; single undo step.
  An image without text (screenshot) is saved into the graph's `assets/` (`Core::save_asset`, timestamped: `image-20261108-153012.png`)
  and inserted as `![](assets/…)` at the cursor; if the clipboard also contains text (spreadsheet cells carry both text and an image), text is pasted.
- **Printing** — "Print" in the command palette and page title menu, with no default hotkey or on-screen button: native system
  dialog via the webview (`print_page`), printing only the page in light theme (`@media print`).
  Default margins are 15 mm on every side of each sheet (`@page`, plus `GtkPageSetup` on Linux);
  long code wraps, and tables and images fit within the printable width.
- **Key sequences** like Logseq: `g j`, `t w`. `mod` = Cmd on macOS, Ctrl elsewhere
  (`platform.ts`); on macOS, Ctrl stays available to text inputs (Emacs keys Ctrl+A/E/K), "back" is
  ⌘[ (since Option+← moves by word there), Alt+← elsewhere; "forward" is ⌘] / Alt+→. Mouse side buttons
  (DOM `button` 3 and 4) also navigate back and forward; a new navigation clears forward history, like in a browser.
  Hints display ⌘K / Ctrl+K.
- **Layers:** defaults → graph (`.ntpd/keymap.toml`) → user (`~/.config/ntpd/keymap.toml`).
  User always wins (muscle memory beats another graph's preferences);
  the graph layer is mainly for binding its plugins' commands.

```toml
[global]
"g j"         = "nav.journals"
"mod+k"       = "search.open"

[editing]
"tab"         = "block.indent"
"alt+shift+up" = "block.move-up"
"mod+enter"   = "task.cycle"

[board]
"p"           = "board.tool.pen"
"mod+k"       = false            # unbind
```

- Layers are loaded by the app core (`src-tauri/src/keymap.rs`, `keymap` command): reloaded on opening a graph,
  after sync, and via "Reload keymap". Plugin hotkeys form a layer underneath
  defaults (§8). Bindings use
  `mod+shift+k`, `alt+up`, `g j` (a sequence waits 1.5 s for the next key; if none arrives, the key
  fires on its own); aliases `cmd`, `option`, `esc`.
- Issues — unreadable file, invalid key, unknown command, a key shadowing a sequence in
  the same context (`g` and `g j`) — are shown at the bottom of the command palette.

**Normal mode (vim-like, `selection` context)** — active when no block is being edited.
Keys match by physical position (`code`), so they work in any keyboard layout;
uppercase letters match with Shift or Caps Lock, as in vim.

| Keys | Action |
|---|---|
| `j` / `k`, ↓ / ↑ | next / previous visible block (Shift+↑↓ extends selection) |
| `h` / `l`, ← / → | collapse or go to parent / expand or go to first child |
| `gg` / `G` | first / last block |
| `i` / `a`, Enter | edit, cursor at start / at end |
| `o` / `O` | new block below / above and edit |
| `v` | range selection (`j`/`k` extend) |
| `dd`, Delete, Backspace | delete selection |
| `y`, mod+C | yank: copy selected blocks with children to clipboard (selection stays); mouse-selected text copies natively |
| mod+X | cut: yank and delete |
| `>` / `<`, Tab / Shift+Tab | indent / outdent selection (single undo step) |
| `J` / `K`, Alt+Shift+↓↑ | move selection down / up |
| mod+Enter | cycle task status (TODO → DOING → DONE → none) |
| `t l` / `t r` | toggle left / right sidebar |
| `zc` / `zo` / `za`, mod+↑ / mod+↓ | collapse / expand / toggle |
| `u`, mod+Z / mod+R, mod+Shift+Z | undo / redo |
| Esc | in editor — select block; otherwise clear selection |

There is no vim mode inside block text. Collapsed state is UI state: stored locally (by block positions
on the page), never in files. Clicking a bullet "zooms" into that block with breadcrumbs. A bullet can be dragged with a mouse (or stylus): top half of a row inserts before the block, bottom half after, to the right of text nests inside; selected blocks move together in a single undo step.

**Clipboard** (`clipboard.ts`): everything copied as blocks or a page (yank `y`/mod+C, cut,
bullet menu, "Copy page" in the title menu) is placed in two formats — canonical
markdown outline as `text/plain` and rendered HTML as `text/html`; Word and browsers paste
formatted content, while text editors paste Markdown. HTML uses the same safe renderer as an idle
block: raw HTML stays text, links allow only http(s)/mailto, and `((ref))`, `[[page]]`, and
`#tag` stay as written in the file. If dual-format clipboard fails (older webview, permission denied), it falls back to plain Markdown.

**In the block editor:** `/` at the start or after a space opens the searchable command menu (statuses,
links, dates, headings, quote, code, link/image, property, query, diagram; matches by word prefix
or English name, like in Logseq). `[[` and `((` auto-close and open autocomplete (pages / blocks
from full-text search; selecting a block assigns it an `^id` if it didn't have one). Pressing Enter at the end of a
`key:: value` line turns it into a block property. Properties below a block are edited by clicking the key or
value; clearing the key deletes the property.
- On iPad with a hardware keyboard, the same hotkeys apply; without one, a contextual toolbar sits above the on-screen keyboard
  (indent/outdent, move, link, task) — its buttons are also commands and configurable.

## 8b. Appearance

Logseq-inspired: left sidebar (graph switcher, "Journals", "All Pages", "Recent"), right sidebar (Shift+click on a
link or bullet opens the page or block there, editable; a block can appear on screen
twice, so the editor tracks which pane it belongs to), header with sidebar toggles, search, and "back",
task statuses as icons (○ ◐ ✓ ⊗, click completes / reopens), ~760px content column, bullets with guide lines, properties in a subtle
pill, task checkboxes. There are no theme settings: light/dark mode and accent color come from the OS.
On Linux — via the XDG desktop portal (`org.freedesktop.appearance`: `color-scheme`, `accent-color`),
with live updates (`src-tauri/src/appearance.rs` → `appearance` event → `theme.ts`);
without the portal, webview `prefers-color-scheme` and a default accent are used. On macOS, the webview handles light/dark
automatically, and accent comes from `NSColor.controlAccentColor` (re-read on
`NSSystemColorsDidChangeNotification`). Other colors are derived from the accent via `color-mix`
so links remain legible on any background.

## 9. Sync

`crates/vcs` (git2), orchestration in `crates/api/src/git.rs`, "Sync" screen in the app.

- **Graphs.** A graph is a folder (typically a git repository). Menu under the graph name: recent graphs,
  "Open folder…", "Clone repository…" (into a new folder inside the chosen one). The list lives in the app
  config, not in the graph. For a folder without git, the Sync screen offers to initialize a repository.
- **Modes** (`[sync]` in `.ntpd/config.toml`, shared across devices):
  - **manual** (default) — list of changed files with diffs, checkboxes, commit message
    (empty uses the template), "Sync" button;
  - **auto** — commits everything after an editing pause (`idle`, 30 s), syncs every `interval` (5 min) and
    on opening a graph. Template `{{date}} {{device}}: {{pages}}`; device defaults to hostname (`NTPD_DEVICE`).
- **Sync** = commit (auto) → fetch → merge → push. The core is locked only for local steps
  (saving, committing, merging + reloading pages); network I/O runs unlocked so typing never stalls.
  The working tree is updated with a safe checkout: files with uncommitted edits are not overwritten
  (merge is deferred, in auto mode until the next commit). If push is rejected, the next sync pulls first.
- **In-memory merge, always finishes with a commit** — the repository is never left "mid-merge":
  - pages modified on both sides are merged **at the block level**: all three versions are parsed into a flat list
    of blocks with depth, diff3 over blocks (edits to different blocks never conflict regardless of which lines they touch);
    insertions at the same spot on both sides keep both (ours first); edits to the same block merge properties
    (by key) and text (by line); frontmatter merges by key;
  - unresolvable conflicts keep both versions side-by-side tagged with `conflict:: N ours` / `conflict:: N theirs`. In the app,
    these blocks show a "Merge conflict… — Keep this one" bar: deletes the other version in the group, strips
    the marker, and restores the `^id` yielded by the copy (single undo step). Pages with conflicts are listed
    on the Sync screen, with a badge count in the sidebar;
  - deleted on one side, edited on the other keeps the edited version; other files use git's line-based
    merge, and on conflict keep our version alongside their copy `name.conflict-<commit>.ext`.
- **Secrets.** SSH: ssh-agent, then `~/.ssh/id_ed25519|id_ecdsa|id_rsa` (key passphrase from the
  system keychain). HTTPS: token stored in the system keychain (Secret Service/KWallet, Keychain, Windows);
  on auth failure the screen prompts for it and saves it. No credentials are stored in graph files or app config.
- **Secret scanning in notes:** changed files are scanned for passwords in URLs,
  GitHub/GitLab/Slack tokens, API/AWS keys, and private keys — warning shown next to the file and above the commit;
  auto mode refuses to commit flagged files (manual button only).
- Header indicator: all pushed / unpushed changes / syncing / error or conflict.
- Boards: merged by element and field (§7).

## 10. Collaboration (Planned Foundation, Not Near-Term)

The host opens a session → documents switch to CRDT (Loro) over the same operation layer →
sync server relays updates → changes materialize into `.md` on the host, and the host commits.
The web client works through the session, without git.

---

## 11. Milestones

0. **Spikes (risk reduction):**
   - stylus latency: native wet-ink layer on iPad above WebView in Tauri, camera synchronization;
   - Tauri cold start on iOS/Android;
   - Luau (`mlua`) in WASM;
   - `git2` on iOS/Android (SSH, HTTPS);
   - parser + canonical serializer on a real Logseq graph (import → write → re-read with zero data loss).
1. **Outliner MVP (desktop):** pages, journals, blocks, links, backlinks, properties, search, hotkeys, undo, Logseq import.
2. **Types and views:** type schema, inheritance, property renderers, item/collection views, query blocks, mermaid.
3. **Lua:** transforms with preview, view API.
4. **Git:** multiple graphs, secrets, auto/manual sync, block-level merge.
5. **Board:** elements, cards, queries, shapes, arrows, frames, "save to graph".
6. **Ink and mobile:** native layer on iPad, tools, lasso, shape recognition, touch adaptation, Android.
   Done: desktop ink (6a), Pencil layer and touch on iPad (6b), dry-ink tile cache. Remaining: Android (`androidx.graphics.lowlatency`).
7. **Plugins:** manifest, permissions, trust. Done: commands, hotkeys, keyboard accessory bar (7a); views,
   code blocks, and property renderers (7b). Remaining: interactive property renderers, network I/O outside the core lock.
8. **Collaboration and web.**

---

## 12. Open Questions

None for now — new ones will surface during spikes.

### Settled Decisions
- Block id `^xxxxxx`, properties `key:: value` (§4).
- Outline-only pages; canonical serialization instead of a lossless parser (§4).
- Strokes as binary append-only segments, no LFS (§7).
- Hybrid query API: declarative → SQL, functions → Lua (§8).
- UI primitives with interactivity via operations; CSS in Shadow DOM with restrictions (§6).
- Query API: sources, `where` tables with ref paths, aggregations, laziness, reactivity, limits (§8).
- Unified command registry; TOML keymap per context; user > graph > defaults (§8a).
- Tasks: a task = any object with a workflow property (inheritance not required); `Task` is the default type;
  workflows can be declared on a type or on a standalone page in `properties/` and reused (§5).
