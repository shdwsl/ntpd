// Typed wrappers over the Tauri commands in src-tauri/src/lib.rs (views from crates/api).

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
}

export interface TypeDef {
  name: string;
  page: string;
  extends: string[];
  icon: string | null;
  properties: PropSpec[];
  ancestors: string[];
  card: CardSpec | null;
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
  | { cmd: "insert_after"; block: BlockKey; content: string }
  | { cmd: "insert_before"; block: BlockKey; content: string }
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
  | { cmd: "ref_block"; block: BlockKey }
  | { cmd: "rename_page"; from: string; to: string }
  | { cmd: "set_frontmatter"; page: string; frontmatter: string }
  | { cmd: "set_page_property"; page: string; key: string; value: string | null }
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
}

export type QueryResult =
  | { kind: "items"; items: ItemView[] }
  | { kind: "groups"; key: string; groups: [string, ItemView[]][] }
  | { kind: "text"; text: string }
  | { kind: "error"; message: string };

export interface QueryView {
  view: string | null;
  result: QueryResult;
}

export const api = {
  query: (block: BlockKey) => invoke<QueryView>("query", { block }),
  openGraph: (path: string | null) => invoke<GraphInfo | null>("open_graph", { path }),
  pages: () => invoke<PageSummary[]>("pages"),
  page: (name: string) => invoke<PageView>("page", { name }),
  journalName: (date: string | null = null) => invoke<string>("journal_name", { date }),
  schema: () => invoke<Schema>("schema"),
  previewTransform: (block: BlockKey) => invoke<TransformPreview>("preview_transform", { block }),
  applyTransform: (block: BlockKey, token: string) => invoke<Outcome>("apply_transform", { block, token }),
  runQuery: (source: string) => invoke<QueryResult>("run_query", { source }),
  backlinks: (name: string) => invoke<RefGroup[]>("backlinks", { name }),
  blockById: (id: string) => invoke<[string, BlockView] | null>("block_by_id", { id }),
  search: (query: string, limit = 30) => invoke<SearchResult[]>("search", { query, limit }),
  findPages: (query: string, limit = 10) => invoke<string[]>("find_pages", { query, limit }),
  edit: (cmd: EditCmd) => invoke<Outcome>("edit", { cmd }),
  undo: () => invoke<Outcome>("undo"),
  redo: () => invoke<Outcome>("redo"),
};
