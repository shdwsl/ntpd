//! The core as clients see it (ARCHITECTURE §1.2): one [`Core`] per open graph, with queries
//! returning serializable views and edit commands returning an [`Outcome`]. Clients (Tauri,
//! CLI) hold it behind a mutex, call [`Core::tick`] periodically for autosave, and feed
//! [`watch`] events to [`Core::files_changed`].
//!
//! Text offsets at this boundary are UTF-16 code units, as in JS editors.

mod board;
mod config;
mod conflict;
pub mod git;
pub mod ink;
mod plugins;
mod rename;
mod tasks;
mod templates;
pub mod typedef;
mod views;
pub mod voice;
mod watch;

pub use board::{BoardHit, BoardSummary, BoardView, OnBoard};
pub use ink::{NewStroke, StrokeView};
pub use ntpd_model::Element;
pub use ntpd_model::edit::Placement;
pub use ntpd_model::{BlockId, BlockKey, LoadWarning, PageKind, SaveReport};
pub use ntpd_schema::{PropSpec, PropType, Schema, TypeDef};
pub use plugins::{PluginCtx, PluginInfo, PluginRun};
pub use templates::TemplateInfo;
pub use views::{
    BlockView, ChangeView, FileReport, Focus, ItemView, Outcome, PageSummary, PageView,
    QueryResult, QueryView, RefGroup, SearchResult, TransformPreview, UiCard, UiView,
};
pub use voice::{
    AUDIO_EXTS, TranscribeResult, VoiceConfig, audio_ext_from_path, collect_audio_asset_refs,
    detect_transcribe_backend, format_duration, is_audio_asset_path, is_audio_ext,
};
pub use watch::{Watcher, watch};

use ntpd_index::Index;
use ntpd_model::{Frontmatter, Graph, Op, Position, Tree, edit};
use ntpd_syntax::{Mapping, Value};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Unsaved changes are written this long after the last edit.
pub const AUTOSAVE_DELAY: Duration = Duration::from_millis(1000);
/// Edits of one block's text closer than this are one undo step.
/// The built-in task type's page: it lists all tasks.
pub const TASK_PAGE: &str = "Task";

const TYPING_GROUP: Duration = Duration::from_secs(3);

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Model(#[from] ntpd_model::Error),
    #[error(transparent)]
    Index(#[from] ntpd_index::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("no page named {0:?}")]
    NoPage(String),
    #[error("no board named {0:?}")]
    NoBoard(String),
    #[error("no template named {0:?}")]
    NoTemplate(String),
    #[error("invalid date {0:?}")]
    BadDate(String),
    #[error("frontmatter must be a YAML mapping: {0}")]
    BadFrontmatter(String),
    #[error("transformation: {0}")]
    Transform(String),
    #[error("plugin: {0}")]
    Plugin(String),
    #[error(".ntpd/config.toml: {0}")]
    Config(String),
    #[error(transparent)]
    Git(ntpd_vcs::Error),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Edit commands, as sent by the UI.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum EditCmd {
    CreatePage {
        name: String,
    },
    DeletePage {
        name: String,
    },
    /// New block at the end of the page; creates the page if needed (a journal if the
    /// name is a date).
    Append {
        page: String,
        content: String,
    },
    /// Markdown or an outline as blocks (see [`ntpd_syntax::from_markdown`]): at the end of
    /// `page`, created if needed with the text's frontmatter, or the last under the block `under`.
    AddText {
        page: String,
        under: Option<BlockKey>,
        text: String,
    },
    InsertAfter {
        block: BlockKey,
        content: String,
    },
    InsertBefore {
        block: BlockKey,
        content: String,
    },
    /// Pasted text with `[at, end)` selected (UTF-16 offsets): an outline or several paragraphs
    /// become blocks (see `edit::paste`); anything else is inserted as text.
    Paste {
        block: BlockKey,
        at: usize,
        #[serde(default)]
        end: Option<usize>,
        text: String,
    },
    /// Drag and drop.
    Move {
        block: BlockKey,
        target: BlockKey,
        placement: edit::Placement,
    },
    Split {
        block: BlockKey,
        at: usize,
    },
    Indent {
        block: BlockKey,
    },
    Outdent {
        block: BlockKey,
    },
    MoveUp {
        block: BlockKey,
    },
    MoveDown {
        block: BlockKey,
    },
    Join {
        block: BlockKey,
    },
    Delete {
        blocks: Vec<BlockKey>,
    },
    SetContent {
        block: BlockKey,
        content: String,
    },
    SetProperties {
        block: BlockKey,
        properties: Vec<(String, String)>,
    },
    /// Sets one block property in place (`None` removes it).
    SetProperty {
        block: BlockKey,
        key: String,
        value: Option<String>,
    },
    /// Enables or disables checklist container mode on `block` (`checklist:: true`).
    /// Enabling on a childless block also creates and focuses its first empty item.
    SetChecklist {
        block: BlockKey,
        enabled: bool,
    },
    /// Unchecks every `[x]` checklist item under `block` in one undo step.
    ResetChecklist {
        block: BlockKey,
    },
    /// Inserts a clean copy of the template named `name` into/under `block`.
    InsertTemplate {
        block: BlockKey,
        name: String,
    },
    /// Gives the block an id (for `((id))`), returned in [`Outcome::block_id`].
    RefBlock {
        block: BlockKey,
    },
    /// Renames the page and rewrites references to it.
    RenamePage {
        from: String,
        to: String,
    },
    /// Replaces the page's frontmatter (YAML text; empty removes it). Creates the page if needed.
    SetFrontmatter {
        page: String,
        frontmatter: String,
    },
    /// Sets one frontmatter key (`None` removes it). The value is read as a YAML scalar, so
    /// `1965` stays a number; `tags` takes a comma-separated list.
    SetPageProperty {
        page: String,
        key: String,
        value: Option<String>,
    },
    /// Sets, renames (`from`) or removes (`def: None`) one property of the type whose page is
    /// `page` (`properties:` in its frontmatter); creates the page as `kind: type` if needed.
    SetTypeProperty {
        page: String,
        key: String,
        #[serde(default)]
        from: Option<String>,
        def: Option<typedef::PropDef>,
    },
    /// How the type's objects look as cards (`card:` and `views: { card }` of the type `page`).
    SetTypeCard {
        page: String,
        card: typedef::CardDef,
    },
    /// Keeps the version of a merge conflict that `block` belongs to (`conflict:: N side`).
    ResolveConflict {
        block: BlockKey,
    },
    /// An empty board; its final name (cleaned up for the file path) is in [`Outcome::boards`].
    CreateBoard {
        name: String,
    },
    DeleteBoard {
        name: String,
    },
    RenameBoard {
        from: String,
        to: String,
    },
    /// New elements; their ids (fresh where needed) are in [`Outcome::elements`].
    AddElements {
        board: String,
        elements: Vec<Element>,
    },
    /// Replaces existing elements. `typing`: text edits of one element within a few seconds
    /// are one undo step, like typing in a block.
    PutElements {
        board: String,
        elements: Vec<Element>,
        #[serde(default)]
        typing: bool,
    },
    /// Removes elements and the arrows attached to them.
    RemoveElements {
        board: String,
        ids: Vec<String>,
    },
    /// A local card becomes a page named `page` or (`as_block`) a block at the end of `page`,
    /// today's journal by default; the element becomes a ref to it. One undo step.
    SaveCard {
        board: String,
        id: String,
        #[serde(default)]
        page: Option<String>,
        #[serde(default)]
        as_block: bool,
    },
    /// A stylus stroke; its id is in [`Outcome::elements`]. If `attach_to` is set, the stroke's id
    /// is also appended to that element's `strokes` list in the same undo step.
    AddStroke {
        board: String,
        stroke: NewStroke,
        #[serde(default)]
        attach_to: Option<String>,
    },
    RemoveStrokes {
        board: String,
        ids: Vec<String>,
    },
    /// Lasso: strokes scaled by `scale` around `origin`, moved by `(dx, dy)`, maybe recoloured.
    /// They get new ids ([`Outcome::elements`]).
    TransformInk {
        board: String,
        ids: Vec<String>,
        #[serde(default)]
        dx: f64,
        #[serde(default)]
        dy: f64,
        #[serde(default = "one")]
        scale: f64,
        #[serde(default)]
        origin: [f64; 2],
        #[serde(default)]
        color: Option<String>,
    },
    /// Eraser along a path: whole strokes, or (`partial`) just the parts it touched.
    Erase {
        board: String,
        path: Vec<[f64; 2]>,
        radius: f64,
        #[serde(default)]
        partial: bool,
    },
    /// Several commands as one undo step, each seeing the result of the previous ones
    /// (e.g. indenting a selection). Stops at the first error; earlier ones stay applied.
    Batch {
        cmds: Vec<EditCmd>,
    },
}

fn one() -> f64 {
    1.0
}

/// What a Lua view's handler belongs to.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ViewTarget {
    /// A query block with `view=` naming a view page.
    Query { block: BlockKey },
    /// An object's card drawn by `view`.
    Card {
        item: ntpd_query::ItemRef,
        view: String,
    },
    /// A fenced code block drawn by a plugin.
    Code { block: BlockKey },
    /// A query given as its source with a view, not a block (a type page's objects).
    Source { source: String, view: String },
}

/// The items of a query's output (groups flattened).
fn refs_of(out: &std::result::Result<ntpd_query::Output, String>) -> Vec<ntpd_query::ItemRef> {
    match out {
        Ok(ntpd_query::Output::Items { items }) => items.clone(),
        Ok(ntpd_query::Output::Groups { groups, .. }) => {
            groups.iter().flat_map(|(_, x)| x.iter().copied()).collect()
        }
        _ => vec![],
    }
}

/// Names a list of changes (for checking that what is applied is what was previewed).
fn token(changes: &[ntpd_query::Change]) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    format!("{changes:?}").hash(&mut h);
    format!("{:016x}", h.finish())
}

/// A frontmatter value on one line, for previews.
fn yaml_inline(v: &ntpd_syntax::Value) -> String {
    use ntpd_syntax::Value as Y;
    match v {
        Y::String(s) => s.clone(),
        Y::Number(n) => n.to_string(),
        Y::Bool(b) => b.to_string(),
        Y::Sequence(l) => l.iter().map(yaml_inline).collect::<Vec<_>>().join(", "),
        Y::Null => String::new(),
        other => format!("{other:?}"),
    }
}

pub struct Core {
    graph: Graph,
    index: Index,
    /// When the oldest unsaved change was made.
    dirty_since: Option<Instant>,
    /// Block being typed in, when, and its undo group.
    typing: Option<(BlockKey, Instant, u64)>,
    /// The same for a board element's text.
    board_typing: Option<(ntpd_model::BoardKey, String, Instant, u64)>,
    /// Stroke outlines by stroke id (strokes never change, so they never go stale).
    outlines: std::cell::RefCell<std::collections::HashMap<u64, std::sync::Arc<Vec<f32>>>>,
    next_group: u64,
    /// Rebuilt after every change (cheap: only frontmatter is read).
    schema: Schema,
    /// When the graph last changed (auto sync waits for a pause).
    changed_at: Option<Instant>,
    plugins: plugins::Plugins,
}

impl Core {
    /// Opens the graph at `root` and its index (`.ntpd/cache.db`, git-ignored).
    pub fn open(root: impl Into<PathBuf>) -> Result<(Self, Vec<LoadWarning>)> {
        let root = root.into();
        let (graph, warnings) = Graph::open(&root)?;
        let ntpd = root.join(".ntpd");
        std::fs::create_dir_all(&ntpd)?;
        let ignore = ntpd.join(".gitignore");
        if !ignore.exists() {
            std::fs::write(&ignore, "cache.db*\n")?;
        }
        let mut index = Index::open(&ntpd.join("cache.db"))?;
        index.sync(&graph)?;
        let schema = Schema::build(&graph);
        let mut core = Self {
            graph,
            index,
            dirty_since: None,
            typing: None,
            board_typing: None,
            outlines: Default::default(),
            next_group: 1,
            schema,
            changed_at: None,
            plugins: Default::default(),
        };
        core.graph.take_changes();
        Ok((core, warnings))
    }

    pub fn graph(&self) -> &Graph {
        &self.graph
    }

    /// Types and property definitions of the graph.
    pub fn schema(&self) -> &Schema {
        &self.schema
    }

    pub fn root(&self) -> &Path {
        self.graph.root().expect("opened from a directory")
    }

    // --- queries ---

    pub fn pages(&self) -> Vec<PageSummary> {
        let mut out: Vec<_> = self
            .graph
            .pages()
            .map(|(_, p)| PageSummary {
                name: p.name.clone(),
                kind: p.kind,
            })
            .collect();
        out.sort_by_key(|p| p.name.to_lowercase());
        out
    }

    /// The page by name; a page that doesn't exist yet is shown empty (`exists: false`).
    pub fn page(&self, name: &str) -> Result<PageView> {
        match self.graph.page_by_name(name) {
            Some(key) => views::page(&self.graph, &self.schema, key),
            None => Ok(PageView {
                name: name.trim().to_owned(),
                kind: kind_for(name),
                exists: false,
                blocks: vec![],
                types: vec![],
                properties: vec![],
            }),
        }
    }

    /// Name of the journal page for a date (`YYYY-MM-DD`), today if `None`.
    pub fn journal_name(&self, date: Option<&str>) -> Result<String> {
        let date = match date {
            Some(d) => d
                .parse::<jiff::civil::Date>()
                .map_err(|_| Error::BadDate(d.to_owned()))?,
            None => jiff::Zoned::now().date(),
        };
        Ok(date.to_string())
    }

    /// Blocks on other pages that refer to this one, with their children, grouped by page.
    pub fn backlinks(&self, name: &str) -> Result<Vec<RefGroup>> {
        let refs = self.index.backlinks(name)?;
        let own = self.graph.page_by_name(name);
        views::ref_groups(
            &self.graph,
            &self.schema,
            refs.iter()
                .filter(|r| self.graph.page_by_name(&r.page) != own),
        )
    }

    /// The block with this id and the name of its page — for showing `((id))`.
    pub fn block_by_id(&self, id: &BlockId) -> Result<Option<(String, BlockView)>> {
        let Some(key) = self.graph.block_by_id(id) else {
            return Ok(None);
        };
        let page = self.graph.block(key).expect("indexed").page;
        let name = self.graph.page(page).expect("exists").name.clone();
        Ok(Some((name, views::block(&self.graph, &self.schema, key)?)))
    }

    pub fn block_backlinks(&self, id: &BlockId) -> Result<Vec<RefGroup>> {
        views::ref_groups(
            &self.graph,
            &self.schema,
            self.index.block_backlinks(id)?.iter(),
        )
    }

    /// Runs the query block `block` (a ```` ```query ```` fence). Script errors are part of the
    /// result, shown in the block.
    pub fn query(&self, block: BlockKey) -> Result<QueryView> {
        let b = self
            .graph
            .block(block)
            .ok_or(ntpd_model::Error::NoBlock(block))?;
        let Some((source, view)) = ntpd_query::parse_block(&b.content) else {
            return Ok(QueryView {
                view: None,
                result: QueryResult::Error {
                    message: "not a query block".into(),
                },
                custom: None,
            });
        };
        Ok(self.query_view(&source, view, Some(block)))
    }

    /// A query from its source, drawn with `view` (a view page's or a plugin's, if it names one):
    /// what a type page shows its objects with.
    pub fn query_source(&self, source: &str, view: Option<String>) -> QueryView {
        self.query_view(source, view, None)
    }

    fn query_view(&self, source: &str, view: Option<String>, this: Option<BlockKey>) -> QueryView {
        let out = self.with_env(this, |env| {
            ntpd_query::run(env, source, ntpd_query::Limits::default())
        });
        let custom = match &view {
            Some(v) if self.schema.view_page(v).is_some() || self.plugin_view(v, "collection") => {
                Some(self.render_collection(v, refs_of(&out), this))
            }
            _ => None,
        };
        QueryView {
            view,
            result: self.query_result(out),
            custom,
        }
    }

    /// A Lua collection view over the query's items.
    fn render_collection(
        &self,
        name: &str,
        refs: Vec<ntpd_query::ItemRef>,
        this: Option<BlockKey>,
    ) -> UiView {
        let (nodes, css, error) = match self.view_source(name) {
            Some((code, css)) => match self.with_env(this, |env| {
                ntpd_query::render_view(
                    env,
                    &code,
                    &ntpd_query::ViewInput::Collection(refs),
                    ntpd_query::Limits::default(),
                )
            }) {
                Ok(nodes) => (nodes, css, None),
                Err(e) => (vec![], css, Some(e)),
            },
            None => {
                let input = ntpd_query::ViewInput::Collection(refs);
                if let Some((_, out)) =
                    self.plugin_draw(&ntpd_query::PluginFn::View(name.to_owned()), &input, this)
                {
                    return plugins::ui_view(name.to_owned(), out);
                }
                (
                    vec![],
                    String::new(),
                    Some(format!("view page {name:?} has no ```lua block")),
                )
            }
        };
        UiView {
            view: name.to_owned(),
            nodes,
            css,
            error,
        }
    }

    /// Code and sanitized CSS of a view page: its first ```` ```lua ```` and ```` ```css ```` blocks.
    fn view_source(&self, name: &str) -> Option<(String, String)> {
        let page = self.graph.page_by_name(self.schema.view_page(name)?)?;
        let mut code = None;
        let mut css = String::new();
        for b in self.graph.blocks_in_order(page).ok()? {
            let content = &self.graph.block(b)?.content;
            if code.is_none()
                && let Some((c, _)) = ntpd_query::parse_fence(content, "lua")
            {
                code = Some(c);
            } else if css.is_empty()
                && let Some((c, _)) = ntpd_query::parse_fence(content, "css")
            {
                css = ntpd_query::sanitize_css(&c);
            }
        }
        Some((code?, css))
    }

    /// Runs a handler of a Lua view (a button, a checkbox) and applies its edits as one undo step.
    pub fn view_event(
        &mut self,
        target: ViewTarget,
        handler: usize,
        value: serde_json::Value,
    ) -> Result<Outcome> {
        let limits = ntpd_query::Limits::default();
        let changes = match target {
            ViewTarget::Query { .. } | ViewTarget::Source { .. } => {
                let (source, view, block) = match target {
                    ViewTarget::Query { block } => {
                        let b = self
                            .graph
                            .block(block)
                            .ok_or(ntpd_model::Error::NoBlock(block))?;
                        let (source, view) = ntpd_query::parse_block(&b.content)
                            .ok_or_else(|| Error::Transform("not a query block".into()))?;
                        let view = view.ok_or_else(|| Error::Transform("no view".into()))?;
                        (source, view, Some(block))
                    }
                    ViewTarget::Source { source, view } => (source, view, None),
                    _ => unreachable!(),
                };
                let Some((code, _)) = self.view_source(&view) else {
                    let refs =
                        self.with_env(block, |env| refs_of(&ntpd_query::run(env, &source, limits)));
                    let changes = self.plugin_event(
                        &ntpd_query::PluginFn::View(view),
                        &ntpd_query::ViewInput::Collection(refs),
                        block,
                        0,
                        handler,
                        value,
                    )?;
                    return self.apply_changes(changes);
                };
                self.with_env(block, |env| {
                    let refs = refs_of(&ntpd_query::run(env, &source, limits));
                    ntpd_query::view_event(
                        env,
                        &code,
                        &ntpd_query::ViewInput::Collection(refs),
                        0,
                        handler,
                        value,
                        limits,
                    )
                })
            }
            ViewTarget::Card { item, view } => {
                let Some((code, _)) = self.view_source(&view) else {
                    let changes = self.plugin_event(
                        &ntpd_query::PluginFn::View(view),
                        &ntpd_query::ViewInput::Each(vec![item]),
                        None,
                        0,
                        handler,
                        value,
                    )?;
                    return self.apply_changes(changes);
                };
                self.with_env(None, |env| {
                    ntpd_query::view_event(
                        env,
                        &code,
                        &ntpd_query::ViewInput::Each(vec![item]),
                        0,
                        handler,
                        value,
                        limits,
                    )
                })
            }
            ViewTarget::Code { block } => {
                let b = self
                    .graph
                    .block(block)
                    .ok_or(ntpd_model::Error::NoBlock(block))?;
                let lang = b
                    .content
                    .lines()
                    .next()
                    .and_then(|l| l.trim().strip_prefix("```"))
                    .and_then(|l| l.split_whitespace().next())
                    .unwrap_or_default()
                    .to_owned();
                let (src, _) = ntpd_query::parse_fence(&b.content, &lang)
                    .ok_or_else(|| Error::Plugin("not a code block".into()))?;
                let changes = self.plugin_event(
                    &ntpd_query::PluginFn::CodeBlock(lang.to_lowercase()),
                    &ntpd_query::ViewInput::Code(src),
                    Some(block),
                    0,
                    handler,
                    value,
                )?;
                return self.apply_changes(changes);
            }
        }
        .map_err(Error::Transform)?;
        self.apply_changes(changes)
    }

    /// The environment scripts run in: this graph, its schema and the search index.
    fn with_env<T>(&self, this: Option<BlockKey>, f: impl FnOnce(&ntpd_query::Env) -> T) -> T {
        let search = |text: &str| -> Vec<BlockKey> {
            self.index
                .search(text, 200)
                .map(|hits| {
                    hits.into_iter()
                        .filter_map(|h| h.block.resolve(&self.graph))
                        .collect()
                })
                .unwrap_or_default()
        };
        f(&ntpd_query::Env {
            graph: &self.graph,
            schema: &self.schema,
            this,
            search: &search,
        })
    }

    /// Items with their Lua cards drawn (one run per card view).
    fn items(&self, refs: Vec<ntpd_query::ItemRef>) -> Vec<ItemView> {
        let mut out: Vec<(ntpd_query::ItemRef, ItemView)> = refs
            .into_iter()
            .filter_map(|r| Some((r, views::item(&self.graph, &self.schema, r)?)))
            .collect();
        let mut by_view: std::collections::BTreeMap<String, Vec<usize>> = Default::default();
        for (i, (_, v)) in out.iter().enumerate() {
            if let Some(name) = self.schema.view_for(&v.types, "card") {
                by_view.entry(name.to_owned()).or_default().push(i);
            }
        }
        for (name, idx) in by_view {
            let refs: Vec<_> = idx.iter().map(|i| out[*i].0).collect();
            let drawn = match self.view_source(&name) {
                Some((code, css)) => self
                    .with_env(None, |env| {
                        ntpd_query::render_view(
                            env,
                            &code,
                            &ntpd_query::ViewInput::Each(refs.clone()),
                            ntpd_query::Limits::default(),
                        )
                    })
                    .map(|nodes| (nodes, css)),
                None => self
                    .plugin_draw(
                        &ntpd_query::PluginFn::View(name.clone()),
                        &ntpd_query::ViewInput::Each(refs.clone()),
                        None,
                    )
                    .map(|(_, out)| out)
                    .unwrap_or_else(|| Err(format!("view page {name:?} has no ```lua block"))),
            };
            for (k, i) in idx.iter().enumerate() {
                let (r, v) = &mut out[*i];
                v.card = Some(match &drawn {
                    Ok((nodes, css)) => UiCard {
                        view: name.clone(),
                        item: *r,
                        node: nodes.get(k).cloned().unwrap_or_default(),
                        css: css.clone(),
                        error: None,
                    },
                    Err(e) => UiCard {
                        view: name.clone(),
                        item: *r,
                        node: serde_json::Value::Null,
                        css: String::new(),
                        error: Some(e.clone()),
                    },
                });
            }
        }
        out.into_iter().map(|(_, v)| v).collect()
    }

    fn query_result(&self, out: std::result::Result<ntpd_query::Output, String>) -> QueryResult {
        match out {
            Ok(ntpd_query::Output::Items { items }) => QueryResult::Items {
                items: self.items(items),
            },
            Ok(ntpd_query::Output::Groups { key, groups }) => QueryResult::Groups {
                key,
                groups: groups
                    .into_iter()
                    .map(|(k, refs)| (k, self.items(refs)))
                    .collect(),
            },
            Ok(ntpd_query::Output::Text { text }) => QueryResult::Text { text },
            Err(message) => QueryResult::Error { message },
        }
    }

    /// Runs the ```` ```transform ```` block's script and lists what it would change.
    pub fn preview_transform(&self, block: BlockKey) -> Result<TransformPreview> {
        Ok(match self.transform_changes(block)? {
            Ok((changes, message)) => TransformPreview {
                token: token(&changes),
                changes: changes.iter().map(|c| self.change_view(c)).collect(),
                message,
                error: None,
            },
            Err(e) => TransformPreview {
                changes: vec![],
                message: String::new(),
                error: Some(e),
                token: String::new(),
            },
        })
    }

    /// Applies the previewed changes as one undo step; all or nothing. Fails if the script now
    /// gives something else than the preview with `token` showed (the graph changed meanwhile).
    pub fn apply_transform(&mut self, block: BlockKey, token_: &str) -> Result<Outcome> {
        let (changes, _) = self.transform_changes(block)?.map_err(Error::Transform)?;
        if token(&changes) != token_ {
            return Err(Error::Transform(
                "the graph changed since the preview; look at it again".into(),
            ));
        }
        self.apply_changes(changes)
    }

    /// Recorded script changes as edit commands, applied as one undo step; all or nothing.
    fn apply_changes(&mut self, changes: Vec<ntpd_query::Change>) -> Result<Outcome> {
        let mut cmds = Vec::new();
        for c in changes {
            use ntpd_query::Change as C;
            match c {
                C::Block {
                    block,
                    content,
                    properties,
                    ..
                } => {
                    let b = self
                        .graph
                        .block(block)
                        .ok_or(ntpd_model::Error::NoBlock(block))?;
                    if b.content != content {
                        cmds.push(EditCmd::SetContent { block, content });
                    }
                    if b.properties != properties {
                        cmds.push(EditCmd::SetProperties { block, properties });
                    }
                }
                C::Delete { block, .. } => cmds.push(EditCmd::Delete {
                    blocks: vec![block],
                }),
                C::PageProperty { page, key, value } => {
                    cmds.push(EditCmd::SetPageProperty { page, key, value })
                }
                C::Append { page, content } => cmds.push(EditCmd::Append { page, content }),
                C::InsertAfter { block, content, .. } => {
                    cmds.push(EditCmd::InsertAfter { block, content })
                }
                C::CreatePage { name } => cmds.push(EditCmd::CreatePage { name }),
                C::RenamePage { from, to } => cmds.push(EditCmd::RenamePage { from, to }),
            }
        }
        let now = Instant::now();
        self.next_group += 1;
        let group = self.next_group;
        let mut out = Outcome::default();
        let mut applied = 0;
        for c in cmds {
            match self.run_grouped(c, now, Some(group)) {
                Ok(o) => {
                    applied += 1;
                    out.changed.extend(o.changed);
                    out.removed.extend(o.removed);
                }
                Err(e) => {
                    if applied > 0 {
                        self.undo()?;
                    }
                    return Err(e);
                }
            }
        }
        out.changed.sort();
        out.changed.dedup();
        out.removed.sort();
        out.removed.dedup();
        Ok(out)
    }

    #[allow(clippy::type_complexity)]
    fn transform_changes(
        &self,
        block: BlockKey,
    ) -> Result<std::result::Result<(Vec<ntpd_query::Change>, String), String>> {
        let b = self
            .graph
            .block(block)
            .ok_or(ntpd_model::Error::NoBlock(block))?;
        let Some((source, _)) = ntpd_query::parse_fence(&b.content, "transform") else {
            return Ok(Err("not a transform block".into()));
        };
        // Transformations go over the whole graph: more time than a query.
        let limits = ntpd_query::Limits {
            time: std::time::Duration::from_secs(2),
            ..ntpd_query::Limits::default()
        };
        Ok(self.with_env(Some(block), |env| {
            ntpd_query::transform(env, &source, limits)
        }))
    }

    fn change_view(&self, c: &ntpd_query::Change) -> ChangeView {
        use ntpd_query::Change as C;
        let text = |content: &str, props: &[(String, String)]| {
            std::iter::once(content.to_owned())
                .chain(props.iter().map(|(k, v)| format!("{k}:: {v}")))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let old = |b: BlockKey| {
            self.graph
                .block(b)
                .map(|b| text(&b.content, &b.properties))
                .unwrap_or_default()
        };
        let v = |kind, page: &str, before: String, after: String| ChangeView {
            kind,
            page: page.to_owned(),
            before,
            after,
        };
        match c {
            C::Block {
                block,
                page,
                content,
                properties,
            } => v("edit", page, old(*block), text(content, properties)),
            C::Delete { block, page } => v("delete", page, old(*block), String::new()),
            C::PageProperty { page, key, value } => {
                let before = self
                    .graph
                    .page_by_name(page)
                    .and_then(|p| self.graph.page(p))
                    .and_then(|p| match &p.frontmatter {
                        Some(ntpd_model::Frontmatter::Map(m)) => m.get(key.as_str()).cloned(),
                        _ => None,
                    })
                    .map(|x| format!("{key}: {}", yaml_inline(&x)))
                    .unwrap_or_default();
                let after = value
                    .as_ref()
                    .map(|x| format!("{key}: {x}"))
                    .unwrap_or_default();
                v("page", page, before, after)
            }
            C::Append { page, content } => v("add", page, String::new(), content.clone()),
            C::InsertAfter { page, content, .. } => v("add", page, String::new(), content.clone()),
            C::CreatePage { name } => v("create", name, String::new(), name.clone()),
            C::RenamePage { from, to } => v("rename", from, from.clone(), to.clone()),
        }
    }

    /// Runs Lua query source (type pages list their objects this way). `this` is the block it's in.
    pub fn run_query(&self, source: &str, this: Option<BlockKey>) -> QueryResult {
        let out = self.with_env(this, |env| {
            ntpd_query::run(env, source, ntpd_query::Limits::default())
        });
        self.query_result(out)
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchResult>> {
        Ok(self
            .index
            .search(query, limit)?
            .into_iter()
            .filter_map(|h| {
                Some(SearchResult {
                    block: h.block.resolve(&self.graph)?,
                    page: h.block.page,
                    snippet: h.snippet,
                })
            })
            .collect())
    }

    /// Pages by name, also those only referred to; `Task` is always there: its page lists
    /// every task (§5), whether or not it has a file.
    pub fn find_pages(&self, query: &str, limit: usize) -> Result<Vec<String>> {
        let mut out = self.index.find_pages(query, limit)?;
        let q = query.trim().to_lowercase();
        if !q.is_empty()
            && TASK_PAGE.to_lowercase().contains(&q)
            && !out.iter().any(|n| n.eq_ignore_ascii_case(TASK_PAGE))
        {
            let at = if TASK_PAGE.to_lowercase().starts_with(&q) {
                0
            } else {
                out.len()
            };
            out.insert(at, TASK_PAGE.to_owned());
            out.truncate(limit);
        }
        Ok(out)
    }

    pub fn find_tags(&self, query: &str, limit: usize) -> Result<Vec<String>> {
        Ok(self.index.find_tags(query, limit)?)
    }

    /// Reusable templates (blocks with `template:: Name`, or pages tagged `#Template` / with
    /// `template:` frontmatter), matching `query`.
    pub fn find_templates(&self, query: &str, limit: usize) -> Vec<TemplateInfo> {
        templates::find(&self.graph, query, limit)
    }

    /// Property keys for `key::` autocomplete: those used on blocks, of property pages and of
    /// types, containing `query`; the ones starting with it first, then the most used.
    pub fn property_keys(&self, query: &str, limit: usize) -> Result<Vec<String>> {
        let q = query.trim().to_lowercase();
        let mut out: Vec<String> = self
            .index
            .property_keys(query, usize::MAX)?
            .into_iter()
            .map(|(k, _)| k)
            .filter(|k| k != "id" && k != "conflict")
            .collect();
        let schema_keys = ["tags", "template"]
            .into_iter()
            .map(str::to_owned)
            .chain(self.schema.properties().map(|p| p.key.clone()))
            .chain(
                self.schema
                    .types()
                    .flat_map(|t| t.properties.iter().map(|p| p.key.clone())),
            );
        for k in schema_keys {
            if k.to_lowercase().contains(&q) && !out.contains(&k) {
                out.push(k);
            }
        }
        // Starting with the query first; stable, so use order stays within each group.
        out.sort_by_key(|k| !k.to_lowercase().starts_with(&q));
        out.truncate(limit);
        Ok(out)
    }

    /// Values for `key`: for `tags`, types, existing tags and pages; otherwise an enum's own
    /// (any type's or the property page's) first, then those used on blocks; containing `query`.
    pub fn property_values(&self, key: &str, query: &str, limit: usize) -> Result<Vec<String>> {
        let q = ntpd_schema::clean_name(query).to_lowercase();
        let mut out: Vec<String> = Vec::new();
        let mut seen = std::collections::HashSet::<String>::new();
        let mut push_unique = |val: String| {
            let norm = ntpd_schema::clean_name(&val).to_lowercase();
            if !norm.is_empty() && seen.insert(norm) {
                out.push(val);
            }
        };
        if key == "tags" {
            let mut type_names: Vec<String> = self
                .schema
                .types()
                .map(|t| t.name.clone())
                .filter(|n| n.to_lowercase().contains(&q))
                .collect();
            type_names.sort_by_key(|n| (!n.to_lowercase().starts_with(&q), n.to_lowercase()));
            for name in type_names {
                push_unique(name);
            }
            for name in self.index.find_tags(&q, limit.saturating_mul(2).max(16))? {
                push_unique(name);
            }
            let mut extra_tags: Vec<String> = Vec::new();
            for (_, page) in self.graph.pages() {
                let Some(Frontmatter::Map(m)) = &page.frontmatter else {
                    continue;
                };
                match m.get("tags") {
                    Some(Value::Sequence(l)) => {
                        for x in l {
                            if let Some(s) = x.as_str() {
                                let clean = ntpd_schema::clean_name(s);
                                if !clean.is_empty() && clean.to_lowercase().contains(&q) {
                                    extra_tags.push(clean.to_owned());
                                }
                            }
                        }
                    }
                    Some(Value::String(s)) => {
                        for part in s.split(',') {
                            let clean = ntpd_schema::clean_name(part);
                            if !clean.is_empty() && clean.to_lowercase().contains(&q) {
                                extra_tags.push(clean.to_owned());
                            }
                        }
                    }
                    _ => {}
                }
            }
            for raw in self.index.property_values("tags", "", usize::MAX)? {
                for part in raw.split(',') {
                    let clean = ntpd_schema::clean_name(part);
                    if !clean.is_empty() && clean.to_lowercase().contains(&q) {
                        extra_tags.push(clean.to_owned());
                    }
                }
            }
            extra_tags.sort_by_key(|n| (!n.to_lowercase().starts_with(&q), n.to_lowercase()));
            for name in extra_tags {
                push_unique(name);
            }
            out.sort_by_key(|n| !n.to_lowercase().starts_with(&q));
            out.truncate(limit);
            return Ok(out);
        }
        let specs: Vec<_> = self
            .schema
            .property(key)
            .into_iter()
            .chain(
                self.schema
                    .types()
                    .flat_map(|t| t.properties.iter())
                    .filter(|p| p.key == key),
            )
            .collect();
        for p in &specs {
            for v in &p.values {
                if v.name.to_lowercase().contains(&q) {
                    push_unique(v.name.clone());
                }
            }
            // Typed ref (`to: Project`): suggest all pages of that type (including subtypes).
            if let Some(target) = &p.to {
                let mut matched: Vec<String> = self
                    .graph
                    .pages()
                    .filter_map(|(_, page)| {
                        let types = self.schema.page_types(page.frontmatter.as_ref());
                        let is_target = types.iter().any(|t| self.schema.is_a(t, target));
                        if is_target && page.name.to_lowercase().contains(&q) {
                            Some(page.name.clone())
                        } else {
                            None
                        }
                    })
                    .collect();
                matched.sort_by_key(|n| (!n.to_lowercase().starts_with(&q), n.to_lowercase()));
                for name in matched {
                    push_unique(format!("[[{name}]]"));
                }
            }
        }
        for v in self.index.property_values(key, query, limit)? {
            push_unique(v);
        }
        out.truncate(limit);
        Ok(out)
    }

    pub fn missing_pages(&self) -> Result<Vec<String>> {
        Ok(self.index.missing_pages()?)
    }

    // --- changes ---

    /// A file for the graph's `assets/` (a pasted image), named by the time with `ext` as
    /// given if it is a plain extension. Deduplicates identical bytes against existing files
    /// in `assets/` via SHA-256. Returns its path from the graph root: `assets/image-....png`.
    pub fn save_asset(&self, ext: &str, data: &[u8]) -> Result<String> {
        self.save_asset_named("image", ext, data)
    }

    /// Saves a file into the graph's `assets/` as `<prefix>-YYYYMMDD-HHMMSS.<ext>` (e.g.
    /// `voice-20261227-190512.m4a`), deduplicating identical bytes against existing files in
    /// `assets/` via SHA-256.
    pub fn save_asset_named(&self, prefix: &str, ext: &str, data: &[u8]) -> Result<String> {
        use sha2::Digest;
        let prefix = if !prefix.is_empty()
            && prefix.len() <= 16
            && prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            prefix.to_ascii_lowercase()
        } else {
            "asset".to_owned()
        };
        let ext = if !ext.is_empty()
            && ext.len() <= 8
            && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            ext.to_ascii_lowercase()
        } else {
            "bin".to_owned()
        };
        let dir = self.root().join("assets");
        std::fs::create_dir_all(&dir)?;

        // Deduplicate: check existing files with the same byte length via SHA-256.
        let target_len = data.len() as u64;
        let target_hash = sha2::Sha256::digest(data);
        if let Ok(entries) = std::fs::read_dir(&dir) {
            let mut candidates: Vec<(String, PathBuf)> = entries
                .flatten()
                .filter_map(|e| {
                    let meta = e.metadata().ok()?;
                    if !meta.is_file() || meta.len() != target_len {
                        return None;
                    }
                    let name = e.file_name().to_str()?.to_owned();
                    if name.starts_with('.') {
                        return None;
                    }
                    Some((name, e.path()))
                })
                .collect();
            candidates.sort_by(|a, b| a.0.cmp(&b.0));
            for (name, path) in candidates {
                if let Ok(existing) = std::fs::read(&path) {
                    if sha2::Sha256::digest(&existing) == target_hash {
                        return Ok(format!("assets/{name}"));
                    }
                }
            }
        }

        let stem = format!("{prefix}-{}", jiff::Zoned::now().strftime("%Y%m%d-%H%M%S"));
        for n in 1.. {
            let name = match n {
                1 => format!("{stem}.{ext}"),
                _ => format!("{stem}-{n}.{ext}"),
            };
            // `create_new`: another paste in the same second takes the next name.
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(dir.join(&name))
            {
                Ok(mut f) => {
                    std::io::Write::write_all(&mut f, data)?;
                    return Ok(format!("assets/{name}"));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
        unreachable!()
    }

    /// Lists all files in `assets/` with size, mtime (unix secs), and pages/boards referencing them.
    pub fn assets(&self) -> Result<Vec<AssetInfo>> {
        let dir = self.root().join("assets");
        if !dir.is_dir() {
            return Ok(Vec::new());
        }
        let mut refs: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        let mut add_ref = |file: String, source: &str| {
            let entry = refs.entry(file).or_default();
            if !entry.iter().any(|s| s == source) {
                entry.push(source.to_owned());
            }
        };
        for (pk, page) in self.graph.pages() {
            let mut found = std::collections::HashSet::new();
            if let Some(fm) = &page.frontmatter {
                match fm {
                    ntpd_model::Frontmatter::Map(m) => {
                        if let Ok(s) = serde_yaml_ng::to_string(m) {
                            collect_asset_refs(&s, &mut found);
                        }
                    }
                    ntpd_model::Frontmatter::Raw(s) => collect_asset_refs(s, &mut found),
                }
            }
            if let Ok(blocks) = self.graph.blocks_in_order(pk) {
                for bk in blocks {
                    if let Some(b) = self.graph.block(bk) {
                        collect_asset_refs(&b.content, &mut found);
                        for (_, v) in &b.properties {
                            collect_asset_refs(v, &mut found);
                        }
                    }
                }
            }
            for f in found {
                add_ref(f, &page.name);
            }
        }
        for (_, board) in self.graph.boards() {
            let mut found = std::collections::HashSet::new();
            for el in board.elements.values() {
                collect_asset_refs(&el.text, &mut found);
                for (_, v) in &el.props {
                    collect_asset_refs(v, &mut found);
                }
                for v in el.extra.values() {
                    collect_json_asset_refs(v, &mut found);
                }
            }
            let label = format!("Доска: {}", board.name);
            for f in found {
                add_ref(f, &label);
            }
        }

        let mut list = Vec::new();
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if !meta.is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let mut used_in = refs.remove(&name).unwrap_or_default();
            used_in.sort();
            list.push(AssetInfo {
                path: format!("assets/{name}"),
                bytes: meta.len(),
                modified,
                used_in,
            });
        }
        list.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| b.path.cmp(&a.path)));
        Ok(list)
    }

    /// Files in `assets/` that are not referenced by any page, property, or board.
    pub fn unused_assets(&self) -> Result<Vec<UnusedAsset>> {
        let dir = self.root().join("assets");
        if !dir.is_dir() {
            return Ok(Vec::new());
        }
        let mut referenced = std::collections::HashSet::new();
        for (pk, page) in self.graph.pages() {
            if let Some(fm) = &page.frontmatter {
                match fm {
                    ntpd_model::Frontmatter::Map(m) => {
                        if let Ok(s) = serde_yaml_ng::to_string(m) {
                            collect_asset_refs(&s, &mut referenced);
                        }
                    }
                    ntpd_model::Frontmatter::Raw(s) => collect_asset_refs(s, &mut referenced),
                }
            }
            if let Ok(blocks) = self.graph.blocks_in_order(pk) {
                for bk in blocks {
                    if let Some(b) = self.graph.block(bk) {
                        collect_asset_refs(&b.content, &mut referenced);
                        for (_, v) in &b.properties {
                            collect_asset_refs(v, &mut referenced);
                        }
                    }
                }
            }
        }
        for (_, board) in self.graph.boards() {
            for el in board.elements.values() {
                collect_asset_refs(&el.text, &mut referenced);
                for (_, v) in &el.props {
                    collect_asset_refs(v, &mut referenced);
                }
                for v in el.extra.values() {
                    collect_json_asset_refs(v, &mut referenced);
                }
            }
        }

        let mut unused = Vec::new();
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if !meta.is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            if !referenced.contains(&name) {
                unused.push(UnusedAsset {
                    path: format!("assets/{name}"),
                    bytes: meta.len(),
                });
            }
        }
        unused.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(unused)
    }

    /// Deletes the given `assets/<name>` files from the graph's `assets/` folder.
    pub fn delete_assets(&self, paths: &[String]) -> Result<usize> {
        let dir = self.root().join("assets");
        let mut deleted = 0;
        for raw in paths {
            let Some(name) = raw.strip_prefix("assets/") else {
                continue;
            };
            if name.is_empty()
                || name.starts_with('.')
                || name.contains('/')
                || name.contains('\\')
                || name.contains("..")
            {
                continue;
            }
            let p = dir.join(name);
            if p.is_file() {
                std::fs::remove_file(&p)?;
                deleted += 1;
            }
        }
        Ok(deleted)
    }

    pub fn run(&mut self, cmd: EditCmd) -> Result<Outcome> {
        self.run_at(cmd, Instant::now())
    }

    pub fn run_at(&mut self, cmd: EditCmd, now: Instant) -> Result<Outcome> {
        if let EditCmd::Batch { cmds } = cmd {
            self.next_group += 1;
            let group = self.next_group;
            let mut out = Outcome::default();
            for c in cmds {
                let o = self.run_grouped(c, now, Some(group))?;
                out.focus = o.focus.or(out.focus);
                out.block_id = o.block_id.or(out.block_id);
                out.changed.extend(o.changed);
                out.removed.extend(o.removed);
                out.elements.extend(o.elements);
                out.boards.extend(o.boards);
                out.removed_boards.extend(o.removed_boards);
            }
            for v in [
                &mut out.changed,
                &mut out.removed,
                &mut out.boards,
                &mut out.removed_boards,
            ] {
                v.sort();
                v.dedup();
            }
            return Ok(out);
        }
        self.run_grouped(cmd, now, None)
    }

    /// `forced_group` puts the command into that undo step.
    fn run_grouped(
        &mut self,
        cmd: EditCmd,
        now: Instant,
        forced_group: Option<u64>,
    ) -> Result<Outcome> {
        let g = &self.graph;
        let mut group = None;
        let mut block_id = None;
        let mut element_ids = vec![];
        let mut board_typing = None;
        let e = match cmd {
            EditCmd::CreatePage { name } => edit::create_page(g, &name, kind_for(&name))?.1,
            EditCmd::DeletePage { name } => {
                let page = g.page_by_name(&name).ok_or(Error::NoPage(name))?;
                edit::Edit {
                    ops: vec![Op::DeletePage { page }],
                    focus: None,
                }
            }
            EditCmd::Append { page, content } => match g.page_by_name(&page) {
                Some(p) => edit::append(g, p, &content)?,
                None => {
                    let (p, mut e) = edit::create_page(g, &page, kind_for(&page))?;
                    let key = g.new_block_key();
                    let tree = Tree::leaf(key, content.as_str());
                    e.ops.push(Op::InsertBlock {
                        at: Position {
                            page: p,
                            parent: None,
                            index: 0,
                        },
                        tree,
                    });
                    e.focus = Some((key, content.len()));
                    e
                }
            },
            EditCmd::AddText { page, under, text } => add_text(g, &page, under, &text)?,
            EditCmd::InsertAfter { block, content } => edit::insert_after(g, block, &content)?,
            EditCmd::InsertBefore { block, content } => edit::insert_before(g, block, &content)?,
            EditCmd::Paste {
                block,
                at,
                end,
                text,
            } => {
                let content = &g
                    .block(block)
                    .ok_or(ntpd_model::Error::NoBlock(block))?
                    .content;
                let (a, b) = (
                    utf16_to_byte(content, at),
                    utf16_to_byte(content, end.unwrap_or(at)),
                );
                let mut trees = text_blocks(g, &text);
                // Not blocks: the text as it is, in place.
                if trees.len() == 1 && trees[0].children.is_empty() {
                    trees[0].content = text.clone();
                }
                edit::paste(g, block, a, b, trees)?
            }
            EditCmd::Move {
                block,
                target,
                placement,
            } => edit::move_to(g, block, target, placement)?,
            EditCmd::Split { block, at } => {
                let content = &g
                    .block(block)
                    .ok_or(ntpd_model::Error::NoBlock(block))?
                    .content;
                edit::split(g, block, utf16_to_byte(content, at))?
            }
            EditCmd::Indent { block } => edit::indent(g, block)?,
            EditCmd::Outdent { block } => edit::outdent(g, block)?,
            EditCmd::MoveUp { block } => edit::move_up(g, block)?,
            EditCmd::MoveDown { block } => edit::move_down(g, block)?,
            EditCmd::Join { block } => edit::join_with_previous(g, block)?,
            EditCmd::Delete { blocks } => edit::delete(g, &blocks)?,
            EditCmd::SetContent { block, content } => {
                group = Some(match self.typing {
                    Some((b, at, grp)) if b == block && now.duration_since(at) < TYPING_GROUP => {
                        grp
                    }
                    _ => {
                        self.next_group += 1;
                        self.next_group
                    }
                });
                edit::Edit {
                    ops: vec![Op::SetContent { block, content }],
                    focus: None,
                }
            }
            EditCmd::SetProperties { block, properties } => edit::Edit {
                ops: vec![Op::SetProperties { block, properties }],
                focus: None,
            },
            EditCmd::SetProperty { block, key, value } => {
                let mut properties = g
                    .block(block)
                    .ok_or(ntpd_model::Error::NoBlock(block))?
                    .properties
                    .clone();
                match (properties.iter().position(|(k, _)| *k == key), value) {
                    (Some(i), Some(v)) => properties[i].1 = v,
                    (Some(i), None) => {
                        properties.remove(i);
                    }
                    (None, Some(v)) => properties.push((key, v)),
                    (None, None) => {}
                }
                edit::Edit {
                    ops: vec![Op::SetProperties { block, properties }],
                    focus: None,
                }
            }
            EditCmd::SetChecklist { block, enabled } => {
                tasks::set_checklist(g, &self.schema, block, enabled)?
            }
            EditCmd::ResetChecklist { block } => tasks::reset_checklist(g, block)?,
            EditCmd::InsertTemplate { block, name } => templates::insert(g, block, &name)?,
            EditCmd::RefBlock { block } => {
                let (id, op) = g.ensure_id(block)?;
                block_id = Some(id);
                edit::Edit {
                    ops: op.into_iter().collect(),
                    focus: None,
                }
            }
            EditCmd::RenamePage { from, to } => rename::rename(g, &self.index, &from, &to)?,
            EditCmd::SetFrontmatter { page, frontmatter } => {
                let fm = if frontmatter.trim().is_empty() {
                    None
                } else {
                    match serde_yaml_ng::from_str::<Value>(&frontmatter) {
                        Ok(Value::Mapping(m)) => Some(Frontmatter::Map(m)),
                        Ok(_) => return Err(Error::BadFrontmatter("not a mapping".into())),
                        Err(e) => return Err(Error::BadFrontmatter(e.to_string())),
                    }
                };
                set_frontmatter(g, &page, fm)?
            }
            EditCmd::SetPageProperty { page, key, value } => {
                let mut m = match g
                    .page_by_name(&page)
                    .and_then(|p| g.page(p))
                    .and_then(|p| p.frontmatter.clone())
                {
                    Some(Frontmatter::Map(m)) => m,
                    Some(Frontmatter::Raw(_)) => {
                        return Err(Error::BadFrontmatter("it isn't a mapping".into()));
                    }
                    None => Mapping::new(),
                };
                match value {
                    None => {
                        m.remove(key.as_str());
                    }
                    Some(v) => {
                        let value = if key == "tags" {
                            Value::Sequence(
                                v.split(',')
                                    .map(|t| t.trim())
                                    .filter(|t| !t.is_empty())
                                    .map(Value::from)
                                    .collect(),
                            )
                        } else {
                            match serde_yaml_ng::from_str::<Value>(&v) {
                                Ok(x @ (Value::Number(_) | Value::Bool(_))) => x,
                                _ => Value::String(v),
                            }
                        };
                        m.insert(Value::String(key), value);
                    }
                }
                set_frontmatter(g, &page, (!m.is_empty()).then_some(Frontmatter::Map(m)))?
            }
            EditCmd::SetTypeProperty {
                page,
                key,
                from,
                def,
            } => typedef::set(g, &page, &key, from.as_deref(), def.as_ref())?,
            EditCmd::SetTypeCard { page, card } => typedef::set_card(g, &page, &card)?,
            EditCmd::ResolveConflict { block } => self.resolve_edit(block)?,
            EditCmd::CreateBoard { name } => board::create(g, &name)?.0,
            EditCmd::DeleteBoard { name } => edit::Edit {
                ops: vec![Op::DeleteBoard {
                    board: self.board_key(&name)?,
                }],
                focus: None,
            },
            EditCmd::RenameBoard { from, to } => {
                let board = self.board_key(&from)?;
                board::rename(g, board, &to)?.0
            }
            EditCmd::AddElements { board, elements } => {
                let (e, ids) = board::add(g, self.board_key(&board)?, elements)?;
                element_ids = ids;
                e
            }
            EditCmd::PutElements {
                board,
                elements,
                typing,
            } => {
                let key = self.board_key(&board)?;
                if typing && let [one] = &elements[..] {
                    let grp = match &self.board_typing {
                        Some((b, id, at, grp))
                            if *b == key
                                && *id == one.id
                                && now.duration_since(*at) < TYPING_GROUP =>
                        {
                            *grp
                        }
                        _ => {
                            self.next_group += 1;
                            self.next_group
                        }
                    };
                    group = Some(grp);
                    board_typing = Some((key, one.id.clone(), now, grp));
                }
                board::put(&self.graph, key, elements)?
            }
            EditCmd::SaveCard {
                board,
                id,
                page,
                as_block,
            } => self.save_card(&board, &id, page, as_block)?,
            EditCmd::AddStroke {
                board,
                stroke,
                attach_to,
            } => {
                let (e, id) = ink::add(g, self.board_key(&board)?, stroke, attach_to.as_deref())?;
                element_ids = vec![id];
                e
            }
            EditCmd::RemoveStrokes { board, ids } => ink::remove(self.board_key(&board)?, &ids)?,
            EditCmd::TransformInk {
                board,
                ids,
                dx,
                dy,
                scale,
                origin,
                color,
            } => {
                let (e, ids) = ink::transform(
                    g,
                    self.board_key(&board)?,
                    &ids,
                    dx,
                    dy,
                    scale,
                    origin,
                    color.as_deref(),
                )?;
                element_ids = ids;
                e
            }
            EditCmd::Erase {
                board,
                path,
                radius,
                partial,
            } => ink::erase(g, self.board_key(&board)?, &path, radius, partial),
            EditCmd::RemoveElements { board, ids } => {
                board::remove(g, self.board_key(&board)?, &ids)
            }
            EditCmd::Batch { cmds } => return self.run_at(EditCmd::Batch { cmds }, now),
        };
        let parents = tasks::affected_parents(&self.graph, &self.schema, &e.ops);
        let group = forced_group.or(group).or_else(|| {
            if parents.is_empty() {
                None
            } else {
                self.next_group += 1;
                Some(self.next_group)
            }
        });
        let typing = match (group, &e.ops[..]) {
            (Some(grp), [Op::SetContent { block, .. }]) if forced_group.is_none() => {
                Some((*block, now, grp))
            }
            _ => None,
        };
        self.graph.transact_grouped(e.ops, group)?;
        if !parents.is_empty() {
            tasks::propagate(&mut self.graph, &self.schema, parents, group)?;
        }
        self.typing = typing;
        self.board_typing = board_typing.filter(|_| forced_group.is_none());
        let focus = e.focus.map(|(block, at)| self.focus(block, at));
        let mut out = self.after_change(now)?;
        out.focus = focus;
        out.block_id = block_id;
        out.elements = element_ids;
        Ok(out)
    }

    pub fn undo(&mut self) -> Result<Outcome> {
        self.typing = None;
        self.board_typing = None;
        self.graph.undo()?;
        self.after_change(Instant::now())
    }

    pub fn redo(&mut self) -> Result<Outcome> {
        self.typing = None;
        self.board_typing = None;
        self.graph.redo()?;
        self.after_change(Instant::now())
    }

    pub fn can_undo(&self) -> bool {
        self.graph.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.graph.can_redo()
    }

    /// Writes unsaved changes now.
    pub fn save(&mut self) -> Result<SaveReport> {
        let report = self.graph.save()?;
        self.dirty_since = None;
        Ok(report)
    }

    /// Autosave: writes changes once [`AUTOSAVE_DELAY`] has passed since they were made.
    pub fn tick(&mut self, now: Instant) -> Result<Option<SaveReport>> {
        match self.dirty_since {
            Some(t) if now.duration_since(t) >= AUTOSAVE_DELAY => self.save().map(Some),
            _ => Ok(None),
        }
    }

    /// When the graph last changed (by an edit or on disk).
    pub fn changed_at(&self) -> Option<Instant> {
        self.changed_at
    }

    pub fn has_unsaved(&self) -> bool {
        self.dirty_since.is_some()
    }

    /// Files changed on disk (paths relative to the graph root), e.g. from [`watch`].
    pub fn files_changed(&mut self, paths: &[PathBuf]) -> Result<FileReport> {
        let mut report = FileReport::default();
        for rel in paths {
            let (r, warnings) = self.graph.reload_file(rel)?;
            report.warnings.extend(warnings);
            match r {
                ntpd_model::Reload::Conflict(p) => report
                    .conflicts
                    .push(self.graph.page(p).expect("exists").name.clone()),
                ntpd_model::Reload::BoardConflict(b) => report
                    .conflicts
                    .push(self.graph.board(b).expect("exists").name.clone()),
                _ => {}
            }
        }
        let out = self.after_change(Instant::now())?;
        report.changed = out.changed;
        report.removed = out.removed;
        report.boards = out.boards;
        report.removed_boards = out.removed_boards;
        Ok(report)
    }

    fn after_change(&mut self, now: Instant) -> Result<Outcome> {
        let changes = self.graph.take_changes();
        if !changes.pages.is_empty() || !changes.removed.is_empty() {
            self.schema = Schema::build(&self.graph);
            self.changed_at = Some(now);
        }
        if !changes.boards.is_empty() || !changes.removed_boards.is_empty() {
            self.changed_at = Some(now);
        }
        self.index.apply(&self.graph, &changes)?;
        if self.graph.has_unsaved() {
            self.dirty_since.get_or_insert(now);
        }
        let changed = changes
            .pages
            .iter()
            .filter_map(|&p| self.graph.page(p))
            .map(|p| p.name.clone())
            .collect();
        let boards = changes
            .boards
            .iter()
            .filter_map(|&b| self.graph.board(b))
            .map(|b| b.name.clone())
            .collect();
        Ok(Outcome {
            focus: None,
            changed,
            removed: changes.removed,
            block_id: None,
            elements: vec![],
            boards,
            removed_boards: changes.removed_boards,
        })
    }

    fn focus(&self, block: BlockKey, byte_offset: usize) -> Focus {
        let content = self.graph.block(block).map_or("", |b| b.content.as_str());
        Focus {
            block,
            offset: byte_to_utf16(content, byte_offset),
        }
    }
}

/// Sets the frontmatter of a page, creating the page (in the same step) if it doesn't exist.
pub(crate) fn set_frontmatter(
    g: &Graph,
    name: &str,
    fm: Option<Frontmatter>,
) -> Result<edit::Edit> {
    if let Some(page) = g.page_by_name(name) {
        return Ok(edit::Edit {
            ops: vec![Op::SetFrontmatter {
                page,
                frontmatter: fm,
            }],
            focus: None,
        });
    }
    let (_, mut e) = edit::create_page(g, name, kind_for(name))?;
    if let Some(Op::CreatePage { frontmatter, .. }) = e.ops.first_mut() {
        *frontmatter = fm;
    }
    Ok(e)
}

/// Dates are journals.
pub(crate) fn kind_for(name: &str) -> PageKind {
    let n = name.trim();
    if n.len() == 10 && n.parse::<jiff::civil::Date>().is_ok() {
        PageKind::Journal
    } else {
        PageKind::Page
    }
}

/// Text as blocks (see [`ntpd_syntax::from_markdown`]), for pasting and for board cards saved as
/// pages. A frontmatter has no page to go to here, so it stays as a code block.
pub(crate) fn text_blocks(g: &Graph, text: &str) -> Vec<Tree> {
    let mut page = ntpd_syntax::from_markdown(text);
    if let Some(fm) = page.frontmatter.take() {
        let yaml = ntpd_syntax::serialize(&ntpd_syntax::Page {
            frontmatter: Some(fm),
            blocks: vec![],
        });
        let yaml = yaml.trim().trim_matches('-').trim();
        page.blocks.insert(
            0,
            ntpd_syntax::Block {
                content: format!("```yaml\n{yaml}\n```"),
                ..Default::default()
            },
        );
    }
    page.blocks.into_iter().map(|b| tree(g, b)).collect()
}

fn tree(g: &Graph, b: ntpd_syntax::Block) -> Tree {
    Tree {
        key: g.new_block_key(),
        // Ids could clash with blocks elsewhere; references come later anyway.
        id: None,
        content: b.content,
        // Pasting a raw outline copies user properties, not the original block's dates.
        properties: b
            .properties
            .into_iter()
            .filter(|(key, _)| {
                !matches!(
                    key.as_str(),
                    ntpd_syntax::CREATED_KEY | ntpd_syntax::UPDATED_KEY
                )
            })
            .collect(),
        children: b.children.into_iter().map(|c| tree(g, c)).collect(),
    }
}

fn add_text(g: &Graph, page: &str, under: Option<BlockKey>, text: &str) -> Result<edit::Edit> {
    let target = match under {
        Some(b) => Some(g.block(b).ok_or(ntpd_model::Error::NoBlock(b))?.page),
        None => g.page_by_name(page),
    };
    let Some(target) = target else {
        let md = ntpd_syntax::from_markdown(text);
        let (_, mut e) = edit::create_page(g, page, kind_for(page))?;
        if let Some(Op::CreatePage {
            blocks,
            frontmatter,
            ..
        }) = e.ops.first_mut()
        {
            *blocks = md.blocks.into_iter().map(|b| tree(g, b)).collect();
            *frontmatter = md.frontmatter;
        }
        return Ok(e);
    };
    let index = g.children(target, under)?.len();
    let ops = text_blocks(g, text)
        .into_iter()
        .enumerate()
        .map(|(i, tree)| Op::InsertBlock {
            at: Position {
                page: target,
                parent: under,
                index: index + i,
            },
            tree,
        })
        .collect();
    Ok(edit::Edit { ops, focus: None })
}

pub(crate) fn utf16_to_byte(s: &str, units: usize) -> usize {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        if n >= units {
            return i;
        }
        n += c.len_utf16();
    }
    s.len()
}

pub(crate) fn byte_to_utf16(s: &str, byte: usize) -> usize {
    s[..byte.min(s.len())].encode_utf16().count()
}

/// An image/file in `assets/` with metadata and where it is referenced.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetInfo {
    pub path: String,
    pub bytes: u64,
    pub modified: u64,
    pub used_in: Vec<String>,
}

/// An image/file in `assets/` that no page or board references.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnusedAsset {
    pub path: String,
    pub bytes: u64,
}

/// Scans `text` for `assets/<filename>` references and inserts decoded filenames into `out`.
fn collect_asset_refs(text: &str, out: &mut std::collections::HashSet<String>) {
    let mut rest = text;
    while let Some(pos) = rest.find("assets/") {
        rest = &rest[pos + "assets/".len()..];
        let end = rest
            .find(|c: char| {
                c.is_whitespace() || matches!(c, ')' | ']' | '"' | '\'' | '<' | '>' | '#' | '?' | '\\' | '/')
            })
            .unwrap_or(rest.len());
        let raw = &rest[..end];
        if !raw.is_empty() {
            out.insert(raw.to_owned());
            if raw.contains('%') {
                let bytes = raw.as_bytes();
                let mut decoded = Vec::with_capacity(bytes.len());
                let mut i = 0;
                while i < bytes.len() {
                    if bytes[i] == b'%' && i + 2 < bytes.len() {
                        if let (Some(h), Some(l)) = (
                            (bytes[i + 1] as char).to_digit(16),
                            (bytes[i + 2] as char).to_digit(16),
                        ) {
                            decoded.push(((h << 4) | l) as u8);
                            i += 3;
                            continue;
                        }
                    }
                    decoded.push(bytes[i]);
                    i += 1;
                }
                if let Ok(s) = String::from_utf8(decoded) {
                    out.insert(s);
                }
            }
        }
        rest = &rest[end..];
    }
}

fn collect_json_asset_refs(v: &serde_json::Value, out: &mut std::collections::HashSet<String>) {
    match v {
        serde_json::Value::String(s) => collect_asset_refs(s, out),
        serde_json::Value::Array(arr) => arr.iter().for_each(|x| collect_json_asset_refs(x, out)),
        serde_json::Value::Object(map) => map.values().for_each(|x| collect_json_asset_refs(x, out)),
        _ => {}
    }
}
