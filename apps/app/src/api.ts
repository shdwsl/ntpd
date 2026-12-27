// Typed wrappers over the Tauri commands in src-tauri/src/lib.rs (views from crates/api).

import type { KeymapLayer } from "./commands";
import { invoke } from "@tauri-apps/api/core";

export type BlockKey = number;
export type PageKind = "page" | "journal";

export interface BlockView {
  key: BlockKey;
  id: string | null;
  content: string;
  properties: [string, string][];
  children: BlockView[];
  /** Tags that are types. */
  types: string[];
}

export interface PageView {
  name: string;
  kind: PageKind;
  exists: boolean;
  blocks: BlockView[];
  /** Types from frontmatter `tags`. */
  types: string[];
  /** Frontmatter scalars as text. */
  properties: [string, string][];
}

export type PropType = "text" | "number" | "enum" | "date" | "ref" | "image" | "url" | "bool";

export interface EnumValue {
  name: string;
  color: string | null;
  category: "todo" | "active" | "done" | "canceled" | null;
}

export interface PropSpec {
  key: string;
  type: PropType;
  values: EnumValue[];
  min: number | null;
  max: number | null;
  display: string | null;
  to: string | null;
  many: boolean;
  workflow: boolean;
  /** Order `mod+enter` steps through. */
  cycle: string[];
  /** `false`: markers work, but objects aren't tasks. */
  task: boolean;
  description: string | null;
  source: string;
  /** Built into `Task` and not redefined by a page: overridden, never removed. */
  builtin: boolean;
  /** On objects: even empty / once filled / only when the block is opened up. */
  show: Show;
}

export type Show = "always" | "filled" | "hidden";

/** A property of a type as its page's editor writes it (crates/api typedef.rs). */
export interface PropDef {
  type: PropType;
  values: { name: string; color: string | null; category: EnumValue["category"] }[];
  many: boolean;
  min: number | null;
  max: number | null;
  display: string | null;
  to: string | null;
  description: string | null;
  show?: Show | null;
  /** The key's property page defines it. */
  inherit?: boolean;
}

export interface TypeDef {
  name: string;
  page: string;
  extends: string[];
  icon: string | null;
  properties: PropSpec[];
  ancestors: string[];
  card: CardSpec | null;
  /** Lua views by role (`card`), own over inherited: names of view pages or plugins' views. */
  views: Record<string, string>;
}

/** A type's card as its page's editor writes it: `card:` and `views: { card }`. */
export interface CardDef {
  cover: string | null;
  title: string | null;
  subtitle: string | null;
  badges: string[];
  accent: string | null;
  view: string | null;
}

/** Property names for the parts of an object's card. */
export interface CardSpec {
  cover: string | null;
  title: string | null;
  subtitle: string | null;
  badges: string[];
  accent: string | null;
}

export interface Schema {
  /** By lowercased name. */
  types: Record<string, TypeDef>;
  /** Property pages by key. */
  properties: Record<string, PropSpec>;
  /** View pages (`kind: view`) by lowercased name. */
  views: Record<string, string>;
  /** Workflow of markers without a typed tag (the `Task` type's, or the built-in one). */
  task: PropSpec;
  warnings: string[];
}

/** One change of a transformation: the text before and after. */
export interface ChangeView {
  kind: "edit" | "delete" | "add" | "page" | "create" | "rename";
  page: string;
  before: string;
  after: string;
}

export interface TransformPreview {
  changes: ChangeView[];
  message: string;
  error: string | null;
  token: string;
}

export interface PageSummary {
  name: string;
  kind: PageKind;
}

export interface RefGroup {
  page: string;
  blocks: BlockView[];
}

export interface TemplateInfo {
  name: string;
  source: string;
  checklist: boolean;
}

export interface SearchResult {
  page: string;
  block: BlockKey;
  snippet: [string, boolean][];
}

export interface Focus {
  block: BlockKey;
  /** UTF-16 offset, like textarea selection. */
  offset: number;
}

export interface Outcome {
  focus: Focus | null;
  changed: string[];
  removed: string[];
  block_id: string | null;
  /** Ids of the elements `add_elements` added. */
  elements: string[];
  /** Boards whose elements changed. */
  boards: string[];
  removed_boards: string[];
}

/** A graph's plugin (`.ntpd/plugins/<id>/`, crates/api/src/plugins.rs). */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  permissions: ("read" | "write" | "fs" | "net")[];
  hosts: string[];
  /** Of its files: what trust is given to. */
  hash: string;
  /** Trusted with these very files: it runs. */
  enabled: boolean;
  /** Trusted before with other files (a pull changed it). */
  changed: boolean;
  error: string | null;
  commands: { id: string; title: string; context: "global" | "editing" | "selection"; label: string | null }[];
  views: { name: string; kind: "collection" | "card" }[];
  /** Languages of the fenced code blocks it draws. */
  code_blocks: string[];
  /** Property renderers: `display: <id>.<name>`. */
  properties: string[];
  /** `[keymap.<context>]` of its manifest. */
  keymap: Record<string, Record<string, string | false>> | null;
}

export interface PluginCtx {
  context: string;
  block?: BlockKey;
  selection?: BlockKey[];
  page?: string;
}

/** A board element (crates/board). Zero and empty fields are left out. */
export interface BoardElement {
  id: string;
  type: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  z?: number;
  shape?: string;
  color?: string;
  text?: string;
  tag?: string;
  props?: [string, string][];
  page?: string;
  block?: string;
  query?: string;
  view?: string;
  from?: string;
  to?: string;
  /** Optional pinned card sides (`top` | `right` | `bottom` | `left`); omitted = auto-adapt. */
  fromSide?: "top" | "right" | "bottom" | "left";
  toSide?: "top" | "right" | "bottom" | "left";
  /** Connector routing style: `curve` (Obsidian-style Bézier, default), `straight`, `ortho`. */
  curve?: "curve" | "straight" | "ortho";
  locked?: boolean;
  hidden?: boolean;
  /** Group id shared by grouped elements. */
  group?: string;
  /** Grouped ink stroke ids (on `type: "group"` anchor elements). */
  strokes?: string[];
  [extra: string]: unknown;
}

export interface BoardView {
  name: string;
  elements: BoardElement[];
  /** Pages shown by refs, by the name the element uses. */
  pages: Record<string, PageView>;
  /** Blocks shown by refs, by short id: [page, block]. */
  blocks: Record<string, [string, BlockView]>;
  /** Results of query cards, by element id. */
  queries: Record<string, QueryResult>;
  /** Stylus ink, drawn over the elements. */
  strokes: StrokeView[];
}

/** A stroke of ink (crates/api/src/ink.rs): an outline to fill, computed by the core. */
export interface StrokeView {
  /** 16 hex digits. */
  id: string;
  tool: InkTool;
  /** `#rrggbb`; `#000000` is "ink", drawn in the theme's text colour. */
  color: string;
  size: number;
  /** Filled polygon `[x0, y0, x1, y1, …]` in board units. The app's `board` leaves it out
   * (`strokeOutlines` gives it once per stroke; a stroke never changes). */
  outline?: number[];
  /** `[x1, y1, x2, y2]`. */
  bounds: [number, number, number, number];
}

export type InkTool = "pen" | "marker";

/** Points as drawn: `[x, y, pressure (< 0: none), tilt (0 upright … 1 flat)]`. */
export type InkPoint = [number, number, number, number];

export interface NewStroke {
  tool: InkTool;
  color: string;
  size: number;
  points: InkPoint[];
}

export interface OnBoard {
  board: string;
  elements: string[];
}

export interface BoardHit {
  board: string;
  element: string;
  snippet: [string, boolean][];
}

export interface BoardSummary {
  name: string;
  elements: number;
}

export interface GraphInfo {
  root: string;
  warnings: string[];
}

export type Placement = "before" | "after" | "first_child" | "last_child";

export type EditCmd =
  | { cmd: "create_page"; name: string }
  | { cmd: "delete_page"; name: string }
  | { cmd: "append"; page: string; content: string }
  | { cmd: "add_text"; page: string; under?: BlockKey | null; text: string }
  | { cmd: "insert_after"; block: BlockKey; content: string }
  | { cmd: "insert_before"; block: BlockKey; content: string }
  | { cmd: "paste"; block: BlockKey; at: number; end?: number; text: string }
  | { cmd: "move"; block: BlockKey; target: BlockKey; placement: Placement }
  | { cmd: "split"; block: BlockKey; at: number }
  | { cmd: "indent"; block: BlockKey }
  | { cmd: "outdent"; block: BlockKey }
  | { cmd: "move_up"; block: BlockKey }
  | { cmd: "move_down"; block: BlockKey }
  | { cmd: "join"; block: BlockKey }
  | { cmd: "delete"; blocks: BlockKey[] }
  | { cmd: "set_content"; block: BlockKey; content: string }
  | { cmd: "set_properties"; block: BlockKey; properties: [string, string][] }
  | { cmd: "set_property"; block: BlockKey; key: string; value: string | null }
  | { cmd: "set_checklist"; block: BlockKey; enabled: boolean }
  | { cmd: "reset_checklist"; block: BlockKey }
  | { cmd: "insert_template"; block: BlockKey; name: string }
  | { cmd: "ref_block"; block: BlockKey }
  | { cmd: "rename_page"; from: string; to: string }
  | { cmd: "set_frontmatter"; page: string; frontmatter: string }
  | { cmd: "set_page_property"; page: string; key: string; value: string | null }
  | { cmd: "set_type_property"; page: string; key: string; from?: string | null; def: PropDef | null }
  | { cmd: "set_type_card"; page: string; card: CardDef }
  | { cmd: "resolve_conflict"; block: BlockKey }
  | { cmd: "create_board"; name: string }
  | { cmd: "delete_board"; name: string }
  | { cmd: "rename_board"; from: string; to: string }
  | { cmd: "add_elements"; board: string; elements: BoardElement[] }
  | { cmd: "put_elements"; board: string; elements: BoardElement[]; typing?: boolean }
  | { cmd: "remove_elements"; board: string; ids: string[] }
  | { cmd: "add_stroke"; board: string; stroke: NewStroke; attach_to?: string }
  | { cmd: "remove_strokes"; board: string; ids: string[] }
  | { cmd: "transform_ink"; board: string; ids: string[]; dx?: number; dy?: number; scale?: number; origin?: [number, number]; color?: string | null }
  | { cmd: "erase"; board: string; path: [number, number][]; radius: number; partial?: boolean }
  | { cmd: "save_card"; board: string; id: string; page?: string | null; as_block?: boolean }
  | { cmd: "batch"; cmds: EditCmd[] };

export interface ItemView {
  kind: "page" | "block";
  page: string;
  block: BlockKey | null;
  name: string;
  content: string;
  status: string | null;
  types: string[];
  properties: [string, string][];
  /** Direct child task progress `[done, total]`, excluding canceled subtasks. */
  progress?: [number, number] | null;
  /** Drawn by the type's Lua card view. */
  card: UiCard | null;
}

export type QueryResult =
  | { kind: "items"; items: ItemView[] }
  | { kind: "groups"; key: string; groups: [string, ItemView[]][] }
  | { kind: "text"; text: string }
  | { kind: "error"; message: string };

/** An object as Lua views refer to it. */
export interface UiItem {
  kind: "page" | "block";
  key: number;
  page: string;
  types: string[];
}

/** A Lua view's output for one object. */
export interface UiCard {
  view: string;
  item: { kind: "page" | "block"; key: number };
  node: unknown;
  css: string;
  error: string | null;
}

export interface UiView {
  view: string;
  nodes: unknown[];
  css: string;
  error: string | null;
}

export type ViewTarget =
  | { kind: "query"; block: BlockKey }
  | { kind: "card"; item: { kind: "page" | "block"; key: number }; view: string }
  /** A fenced code block drawn by a plugin. */
  | { kind: "code"; block: BlockKey }
  /** A query given as its source (a type page's objects). */
  | { kind: "source"; source: string; view: string };

export interface QueryView {
  view: string | null;
  result: QueryResult;
  /** When `view=` names a view page. */
  custom: UiView | null;
}

export interface AssetInfo {
  path: string;
  bytes: number;
  modified: number;
  used_in: string[];
}

export interface UnusedAsset {
  path: string;
  bytes: number;
}

export type CaptureSource = "mic" | "system" | "mic+system";

export interface VoiceCapabilities {
  native_mic: boolean;
  native_system: boolean;
  transcribe_backend: string | null;
  tag: string;
}

export interface RecordedVoice {
  path: string;
  duration_secs: number;
  bytes: number;
  source: string;
}

export interface TranscribeResult {
  text: string;
  backend: string;
}

export interface VoiceMemoItem {
  id: string;
  title: string;
  date: string;
  time: string;
  timestamp: number;
  duration_secs: number | null;
  bytes: number;
  file_path: string;
  imported: boolean;
}

export interface VoiceMemosScan {
  directory: string | null;
  items: VoiceMemoItem[];
  permission_denied: boolean;
  message: string | null;
}

export interface ImportedVoiceMemo {
  id: string;
  title: string;
  page: string;
  asset_path: string | null;
  original_bytes: number;
  saved_bytes: number;
  skipped_duplicate: boolean;
}

export interface SyncConfig {
  mode: "auto" | "manual";
  interval: number;
  idle: number;
  commit: string;
}

export interface FileChange {
  path: string;
  state: "new" | "modified" | "deleted";
  secrets: { line: number; kind: string }[];
}

export interface GitStatus {
  repo: boolean;
  branch: string;
  remote: string | null;
  files: FileChange[];
  ahead: number;
  behind: number;
  config: SyncConfig;
  conflicts: { page: string; count: number }[];
  device: string;
}

export interface SyncReport {
  committed: boolean;
  merge: { changed: string[]; conflicts: string[]; kind: "up_to_date" | "fast_forward" | "merged" };
  pushed: boolean;
  changed: string[];
  removed: string[];
}

export type SyncEvent = { state: "running" } | { state: "done"; report: SyncReport } | { state: "error"; error: string };

export const api = {
  query: (block: BlockKey) => invoke<QueryView>("query", { block }),
  /** The system's print dialog for what's on screen (styles.css `@media print`). */
  print: () => invoke<void>("print_page"),
  openGraph: (path: string | null) => invoke<GraphInfo | null>("open_graph", { path }),
  pages: () => invoke<PageSummary[]>("pages"),
  page: (name: string) => invoke<PageView>("page", { name }),
  boards: () => invoke<BoardSummary[]>("boards"),
  board: (name: string) => invoke<BoardView>("board", { name }),
  keymap: () => invoke<{ layers: KeymapLayer[]; errors: string[] }>("keymap"),
  plugins: () => invoke<PluginInfo[]>("plugins"),
  /** Trusts plugins with the files they have now: `[id, hash]` as listed. */
  trustPlugins: (plugins: [string, string][]) => invoke<PluginInfo[]>("trust_plugins", { plugins }),
  distrustPlugin: (id: string) => invoke<PluginInfo[]>("distrust_plugin", { id }),
  codeBlock: (block: BlockKey) => invoke<UiView | null>("code_block", { block }),
  renderProperty: (display: string, key: string, value: string | null) => invoke<UiView | null>("render_property", { display, key, value }),
  runPluginCommand: (id: string, ctx: PluginCtx) => invoke<{ outcome: Outcome; message: string | null }>("run_plugin_command", { id, ctx }),
  strokeOutlines: (board: string, ids: string[]) => invoke<Record<string, number[]>>("stroke_outlines", { board, ids }),
  boardsWith: (page: string) => invoke<OnBoard[]>("boards_with", { page }),
  searchBoards: (query: string, limit = 20) => invoke<BoardHit[]>("search_boards", { query, limit }),
  /** A stroke held still at its end: `[shape, its points]` if it looks like one. */
  recognizeShape: (points: InkPoint[]) => invoke<[string, InkPoint[]] | null>("recognize_shape", { points }),
  journalName: (date: string | null = null) => invoke<string>("journal_name", { date }),
  /** A pasted image or recorded voice note into the graph's `assets/`; the path to link it by. */
  saveAsset: async (file: Blob, ext: string, prefix?: string) =>
    invoke<string>("save_asset", new Uint8Array(await file.arrayBuffer()), {
      headers: prefix ? { ext, prefix } : { ext },
    }),
  /** Copies a local image or audio file (or `file://` URI) into the graph's `assets/`. */
  saveAssetFromPath: (path: string) => invoke<string>("save_asset_from_path", { path }),
  /** Reads copied image files or raw image data directly from the native clipboard (Linux/Wayland fallback). */
  saveClipboardImages: () => invoke<string[]>("save_clipboard_images"),
  /** All files in `assets/` with where they are referenced (newest first). */
  assets: () => invoke<AssetInfo[]>("assets"),
  /** Files in `assets/` not referenced by any page, property, or board. */
  unusedAssets: () => invoke<UnusedAsset[]>("unused_assets"),
  /** Deletes the given `assets/<name>` files. */
  deleteAssets: (paths: string[]) => invoke<number>("delete_assets", { paths }),
  /** Native voice recording and transcription capabilities on this platform. */
  voiceCapabilities: () => invoke<VoiceCapabilities>("voice_capabilities"),
  /** Starts native desktop audio recording (`mic`, `system`, or `mic+system`). */
  voiceStart: (source: CaptureSource) => invoke<void>("voice_start", { source }),
  /** Pauses or resumes native desktop audio recording. */
  voicePause: (paused: boolean) => invoke<void>("voice_pause", { paused }),
  /** Stops native recording, compresses to speech bitrate, and saves into `assets/`. */
  voiceStop: () => invoke<RecordedVoice>("voice_stop"),
  /** Cancels native recording and discards temp buffers. */
  voiceCancel: () => invoke<void>("voice_cancel"),
  /** Transcribes an audio asset via the configured local CLI or STT API. */
  transcribeVoice: (assetPath: string, language?: string) =>
    invoke<TranscribeResult>("transcribe_voice", { assetPath, language: language ?? null }),
  /** Scans iPhone / macOS iCloud Voice Memos recordings (or a custom folder). */
  voiceMemosList: (dir?: string | null) =>
    invoke<VoiceMemosScan>("voice_memos_list", { dir: dir ?? null }),
  /** Imports selected iPhone Voice Memos into `assets/voice-*` and journal/page `#voice` blocks. */
  voiceMemosImport: (items: VoiceMemoItem[], targetPage: string | null, compress: boolean) =>
    invoke<ImportedVoiceMemo[]>("voice_memos_import", { items, targetPage, compress }),
  /** On iOS, imports any audio files shared into `Documents/Inbox` from Apple Voice Memos. */
  voiceInboxImport: () => invoke<ImportedVoiceMemo[]>("voice_inbox_import"),
  schema: () => invoke<Schema>("schema"),
  previewTransform: (block: BlockKey) => invoke<TransformPreview>("preview_transform", { block }),
  applyTransform: (block: BlockKey, token: string) => invoke<Outcome>("apply_transform", { block, token }),
  viewEvent: (target: ViewTarget, handler: number, value: unknown) => invoke<Outcome>("view_event", { target, handler, value }),
  runQuery: (source: string) => invoke<QueryResult>("run_query", { source }),
  /** A query from its source, drawn with `view` when that's a view page's or a plugin's. */
  querySource: (source: string, view: string | null) => invoke<QueryView>("query_source", { source, view }),
  backlinks: (name: string) => invoke<RefGroup[]>("backlinks", { name }),
  blockById: (id: string) => invoke<[string, BlockView] | null>("block_by_id", { id }),
  search: (query: string, limit = 30) => invoke<SearchResult[]>("search", { query, limit }),
  findPages: (query: string, limit = 10) => invoke<string[]>("find_pages", { query, limit }),
  findTags: (query: string, limit = 10) => invoke<string[]>("find_tags", { query, limit }),
  findTemplates: (query: string, limit = 10) => invoke<TemplateInfo[]>("find_templates", { query, limit }),
  /** Keys for `key::`: used on blocks, of property pages and types. */
  propertyKeys: (query: string, limit = 10) => invoke<string[]>("property_keys", { query, limit }),
  /** Values for a key: an enum's own first, then those used. */
  propertyValues: (key: string, query: string, limit = 10) => invoke<string[]>("property_values", { key, query, limit }),
  edit: (cmd: EditCmd) => invoke<Outcome>("edit", { cmd }),
  undo: () => invoke<Outcome>("undo"),
  redo: () => invoke<Outcome>("redo"),
  recentGraphs: () => invoke<{ path: string; exists: boolean }[]>("recent_graphs"),
  graphLocation: () => invoke<{ dir: string; mobile: boolean }>("graph_location"),
  createGraph: (path: string) => invoke<void>("create_graph", { path }),
  forgetGraph: (path: string) => invoke<void>("forget_graph", { path }),
  cloneGraph: (url: string, path: string) => invoke<void>("clone_graph", { url, path }),
  gitStatus: () => invoke<GitStatus>("git_status"),
  gitInit: () => invoke<void>("git_init"),
  gitSetRemote: (url: string | null) => invoke<void>("git_set_remote", { url }),
  gitSetConfig: (config: SyncConfig) => invoke<void>("git_set_config", { config }),
  /** `[views] switcher` of the graph's config; `null` when not set. */
  viewSwitcher: () => invoke<string[] | null>("view_switcher"),
  setViewSwitcher: (views: string[] | null) => invoke<void>("set_view_switcher", { views }),
  gitFile: (path: string) => invoke<[string | null, string | null]>("git_file", { path }),
  gitCommit: (paths: string[] | null, message: string) => invoke<boolean>("git_commit", { paths, message }),
  gitSync: () => invoke<SyncReport>("git_sync"),
  save: () => invoke<void>("save"),
  gitSetToken: (host: string, user: string, token: string) => invoke<void>("git_set_token", { host, user, token }),
};
