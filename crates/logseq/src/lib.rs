//! Import from a Logseq DB graph (`~/logseq/graphs/<name>/db.sqlite`) into an ntpd graph.
//!
//! What maps to what:
//! - pages and journals → files; blocks keep their tree and order;
//! - `[[uuid]]` → `[[Page]]`, `((id))` for blocks (they get an ntpd id), or an image for assets;
//! - tags → `#tag` at the end of the block (`tags:` in the frontmatter for pages);
//! - task status → `TODO`/`DOING`/`DONE`/`CANCELED`; code and quote blocks → fences and `>`;
//! - user properties → `key:: value` (key from the property name); values that are pages
//!   become `[[links]]`;
//! - user tags become types (`kind: type`, `extends`, `properties`) and user properties
//!   property pages (`kind: property`, `type`, `values`, `many`), see `ntpd-schema`;
//! - asset files → `assets/` in the graph, referenced relative to the graph root.
//!
//! Existing pages are never overwritten: a page whose name is taken is skipped and reported.

mod db;
mod transit;

pub use db::{Db, Eid, Entity};

use ntpd_model::{BlockId, Frontmatter, Graph, Op, PageKind, Tree};
use ntpd_syntax::{Mapping, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use transit::V;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("unexpected Logseq database format: {0}")]
    Format(String),
}

#[derive(Debug, Default)]
pub struct Report {
    pub pages: usize,
    pub journals: usize,
    pub blocks: usize,
    pub assets: usize,
    /// Pages not imported because the graph already has a page with that name.
    pub skipped: Vec<String>,
    pub warnings: Vec<String>,
}

/// A page ready to be written.
#[derive(Debug)]
pub struct PageOut {
    pub name: String,
    pub kind: PageKind,
    pub frontmatter: Option<Mapping>,
    pub blocks: Vec<BlockOut>,
}

#[derive(Debug)]
pub struct BlockOut {
    pub id: Option<BlockId>,
    pub content: String,
    pub properties: Vec<(String, String)>,
    pub children: Vec<BlockOut>,
}

/// Converted graph: pages plus asset files to copy (`<uuid>.<ext>`).
#[derive(Debug, Default)]
pub struct Converted {
    pub pages: Vec<PageOut>,
    pub assets: Vec<String>,
    pub warnings: Vec<String>,
}

/// Imports `db_path` into the ntpd graph at `root` (created if missing) and saves it.
pub fn import(db_path: &Path, root: &Path) -> Result<Report, Error> {
    let db = Db::open(db_path)?;
    std::fs::create_dir_all(root)?;
    let (mut g, _) = Graph::open(root)?;
    let conv = convert(&db, |id| g.block_by_id(id).is_some());
    let mut report = Report {
        warnings: conv.warnings,
        ..Report::default()
    };

    for p in conv.pages {
        if g.page_by_name(&p.name).is_some() {
            report.skipped.push(p.name);
            continue;
        }
        let count = count_blocks(&p.blocks);
        let blocks = p.blocks.into_iter().map(|b| tree(&g, b)).collect();
        let op = Op::CreatePage {
            page: g.new_page_key(),
            name: p.name.clone(),
            kind: p.kind,
            frontmatter: p.frontmatter.map(Frontmatter::Map),
            blocks,
            path: None,
        };
        match g.transact_import(vec![op]) {
            Ok(()) => {
                report.blocks += count;
                match p.kind {
                    PageKind::Journal => report.journals += 1,
                    PageKind::Page => report.pages += 1,
                }
            }
            Err(e) => report
                .warnings
                .push(format!("page {:?} not imported: {e}", p.name)),
        }
    }
    g.save()?;

    let from = assets_dir(db_path);
    let to = root.join("assets");
    for file in conv.assets {
        let src = from.join(&file);
        let dst = to.join(&file);
        if dst.exists() {
            continue;
        }
        if !src.exists() {
            report
                .warnings
                .push(format!("asset {file} is missing in {}", from.display()));
            continue;
        }
        std::fs::create_dir_all(&to)?;
        std::fs::copy(&src, &dst)?;
        report.assets += 1;
    }
    Ok(report)
}

fn count_blocks(blocks: &[BlockOut]) -> usize {
    blocks.iter().map(|b| 1 + count_blocks(&b.children)).sum()
}

fn tree(g: &Graph, b: BlockOut) -> Tree {
    Tree {
        key: g.new_block_key(),
        id: b.id,
        content: b.content,
        properties: b.properties,
        children: b.children.into_iter().map(|c| tree(g, c)).collect(),
    }
}

/// Converts the database; `id_taken` says which block ids the target graph already uses.
pub fn convert(db: &Db, id_taken: impl Fn(&BlockId) -> bool) -> Converted {
    let mut c = Conv::new(db);
    c.assign_ids(&id_taken);
    let mut pages: Vec<(Eid, &Entity)> = db
        .entities
        .iter()
        .filter(|(_, e)| c.is_page(e))
        .map(|(k, e)| (*k, e))
        .collect();
    pages.sort_by_key(|(k, _)| *k);
    let mut out = Converted::default();
    let mut at: HashMap<String, usize> = HashMap::new();
    for (eid, e) in pages {
        let mut blocks = c.children(eid);
        // Empty blocks alone are Logseq's placeholders, not content.
        if blocks.iter().all(|b| {
            b.content.is_empty()
                && b.properties.is_empty()
                && b.children.is_empty()
                && b.id.is_none()
        }) {
            blocks.clear();
        }
        let frontmatter = c.page_frontmatter(e);
        if blocks.is_empty() && frontmatter.is_none() {
            continue;
        }
        let name = c.names[&eid].clone();
        if let Some(&i) = at.get(&name) {
            let p: &mut PageOut = &mut out.pages[i];
            p.blocks.extend(blocks);
            match (&mut p.frontmatter, frontmatter) {
                (Some(m), Some(f)) => m.extend(f),
                (m @ None, f) => *m = f,
                _ => {}
            }
            continue;
        }
        let kind = if e.has("block/journal-day") {
            PageKind::Journal
        } else {
            PageKind::Page
        };
        at.insert(name.clone(), out.pages.len());
        out.pages.push(PageOut {
            name,
            kind,
            frontmatter,
            blocks,
        });
    }
    let mut unknown: Vec<_> = c.unknown.into_iter().collect();
    unknown.sort();
    out.warnings = c.warnings;
    out.warnings.extend(
        unknown
            .into_iter()
            .map(|(a, n)| format!("attribute {a} isn't imported ({n} blocks)")),
    );
    out.assets = c.assets.into_iter().collect();
    out.assets.sort();
    out
}

/// Built-in attributes that carry nothing worth keeping in text.
const IGNORED: &[&str] = &[
    "block/uuid",
    "block/name",
    "block/title",
    "block/order",
    "block/parent",
    "block/page",
    "block/refs",
    "block/tags",
    "block/tx-id",
    "block/created-at",
    "block/updated-at",
    "block/collapsed?",
    "block/journal-day",
    "block/link",
    "logseq.property/created-by-ref",
    "logseq.property/heading",
    "logseq.property/status",
    "logseq.property/icon",
    "logseq.property.node/display-type",
    "logseq.property.code/lang",
    "logseq.property/priority",
    "logseq.property/query",
];

struct Conv<'a> {
    db: &'a Db,
    by_uuid: HashMap<&'a str, Eid>,
    by_ident: HashMap<&'a str, Eid>,
    /// Page entity → page name in ntpd.
    names: HashMap<Eid, String>,
    /// Property ident (`user.property/...`) → key.
    keys: HashMap<String, String>,
    /// Blocks referred to as blocks → their new ids.
    ids: HashMap<Eid, BlockId>,
    /// Parent → visible children, in order.
    kids: HashMap<Eid, Vec<Eid>>,
    assets: HashSet<String>,
    warnings: Vec<String>,
    unknown: BTreeMap<String, usize>,
}

impl<'a> Conv<'a> {
    fn new(db: &'a Db) -> Self {
        let mut c = Conv {
            db,
            by_uuid: HashMap::new(),
            by_ident: HashMap::new(),
            names: HashMap::new(),
            keys: HashMap::new(),
            ids: HashMap::new(),
            kids: HashMap::new(),
            assets: HashSet::new(),
            warnings: Vec::new(),
            unknown: BTreeMap::new(),
        };
        for (k, e) in &db.entities {
            if let Some(u) = e.str("block/uuid") {
                c.by_uuid.insert(u, *k);
            }
            if let Some(i) = e.str("db/ident") {
                c.by_ident.insert(i, *k);
            }
        }
        c.assign_names();
        c.assign_keys();
        for (k, e) in &db.entities {
            if let Some(p) = e.int("block/parent")
                && e.has("block/page")
                && !hidden(e)
            {
                c.kids.entry(p).or_default().push(*k);
            }
        }
        for v in c.kids.values_mut() {
            v.sort_by(|a, b| {
                let o = |k: &Eid| db.get(*k).and_then(|e| e.str("block/order")).unwrap_or("");
                o(a).cmp(o(b)).then(a.cmp(b))
            });
        }
        c
    }

    fn is_page(&self, e: &Entity) -> bool {
        e.has("block/name") && !e.has("block/page") && !builtin(e)
    }

    fn assign_names(&mut self) {
        let mut ents: Vec<(Eid, &Entity)> = self
            .db
            .entities
            .iter()
            .filter(|(_, e)| self.is_page(e))
            .map(|(k, e)| (*k, e))
            .collect();
        // Ordinary pages first, so they keep their names when a property has the same one.
        ents.sort_by_key(|(k, e)| (is_property(e), *k));
        let mut used = HashSet::new();
        let mut used_names: HashMap<String, String> = HashMap::new();
        for (k, e) in ents {
            let base = match e.int("block/journal-day") {
                Some(d) => format!("{:04}-{:02}-{:02}", d / 10000, d / 100 % 100, d % 100),
                None => {
                    let t = e
                        .str("block/title")
                        .or(e.str("block/name"))
                        .unwrap_or("untitled");
                    let t = t.replace(['\n', '\r'], " ").trim().to_owned();
                    if t.is_empty() { "untitled".into() } else { t }
                }
            };
            // Logseq allows a page and a tag with the same name; here they are one page.
            let mut name = base.clone();
            if is_property(e) {
                if used.contains(&name.to_lowercase()) {
                    name = format!("{base} (свойство)");
                }
                let mut n = 2;
                while used.contains(&name.to_lowercase()) {
                    name = format!("{base} (свойство) {n}");
                    n += 1;
                }
            } else if let Some(first) = used_names.get(&name.to_lowercase()) {
                name = String::clone(first);
            }
            used.insert(name.to_lowercase());
            used_names
                .entry(name.to_lowercase())
                .or_insert_with(|| name.clone());
            self.names.insert(k, name);
        }
    }

    fn assign_keys(&mut self) {
        let mut props: Vec<(&str, &Entity)> = self
            .db
            .entities
            .values()
            .filter_map(|e| {
                e.str("db/ident")
                    .filter(|i| i.starts_with("user.property/"))
                    .map(|i| (i, e))
            })
            .collect();
        props.sort_by_key(|(i, _)| *i);
        let mut used = HashSet::new();
        for (ident, e) in props {
            let title = e.str("block/title").unwrap_or("");
            let mut base: String = title
                .trim()
                .to_lowercase()
                .chars()
                .map(|c| if c.is_whitespace() { '-' } else { c })
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            if base.is_empty() || base == "id" || base == "title" {
                base = format!("prop-{base}").trim_end_matches('-').to_owned();
            }
            let mut key = base.clone();
            let mut n = 2;
            while used.contains(&key) {
                key = format!("{base}-{n}");
                n += 1;
            }
            used.insert(key.clone());
            self.keys.insert(ident.to_owned(), key);
        }
    }

    /// Blocks that some text refers to as blocks get ids, derived from their uuids.
    fn assign_ids(&mut self, taken: &impl Fn(&BlockId) -> bool) {
        let mut targets = Vec::new();
        for e in self.db.entities.values() {
            let Some(t) = e.str("block/title") else {
                continue;
            };
            for (_, u) in uuid_refs(t) {
                if let Some(&k) = self.by_uuid.get(u)
                    && let Some(te) = self.db.get(k)
                    && te.has("block/page")
                    && !te.has("logseq.property.asset/type")
                {
                    targets.push((k, u.to_owned()));
                }
            }
        }
        targets.sort();
        targets.dedup();
        let mut used = HashSet::new();
        for (k, u) in targets {
            let mut salt = 0u64;
            let id = loop {
                let id = short_id(&u, salt);
                if !used.contains(&id) && !taken(&id) {
                    break id;
                }
                salt += 1;
            };
            used.insert(id.clone());
            self.ids.insert(k, id);
        }
    }

    fn children(&mut self, parent: Eid) -> Vec<BlockOut> {
        let kids = self.kids.get(&parent).cloned().unwrap_or_default();
        kids.into_iter().map(|k| self.block(k)).collect()
    }

    fn block(&mut self, k: Eid) -> BlockOut {
        let e = &self.db.entities[&k];
        for a in e.0.keys() {
            if !IGNORED.contains(&a.as_str()) && !a.starts_with("user.property/") {
                *self.unknown.entry(a.clone()).or_default() += 1;
            }
        }
        let content = self.content(e);
        let properties = self.properties(e);
        BlockOut {
            id: self.ids.get(&k).cloned(),
            content,
            properties,
            children: self.children(k),
        }
    }

    fn content(&mut self, e: &Entity) -> String {
        let title = e.str("block/title").unwrap_or("");
        let mut text = self.text(title);
        match e.str("logseq.property.node/display-type") {
            Some("code") => {
                let lang = e
                    .str("logseq.property.code/lang")
                    .unwrap_or("")
                    .to_lowercase();
                let fence = if title.contains("```") { "````" } else { "```" };
                text = format!("{fence}{lang}\n{}\n{fence}", text.trim_end_matches('\n'));
            }
            Some("quote") => {
                text = text
                    .lines()
                    .map(|l| format!("> {l}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            }
            _ => {}
        }
        if let Some(m) = e
            .int("logseq.property/status")
            .and_then(|s| self.db.get(s))
            .and_then(|s| s.str("db/ident"))
        {
            let marker = match m.rsplit('.').next().unwrap_or("") {
                "doing" | "in-review" => "DOING",
                "done" => "DONE",
                "canceled" => "CANCELED",
                _ => "TODO",
            };
            // Logseq's LATER / NOW are TODO / DOING here.
            if let Some(rest) = text.strip_prefix("LATER ") {
                text = format!("TODO {rest}");
            } else if let Some(rest) = text.strip_prefix("NOW ") {
                text = format!("DOING {rest}");
            }
            let has = ["TODO ", "DOING ", "DONE ", "CANCELED "]
                .iter()
                .any(|p| text.starts_with(p));
            if !has {
                text = format!("{marker} {text}");
            }
        }
        for t in e.refs("block/tags") {
            let Some(te) = self.db.get(t) else { continue };
            if builtin(te) {
                continue;
            }
            let uuid = te.str("block/uuid").unwrap_or("");
            if title.contains(&format!("[[{uuid}]]")) {
                continue;
            }
            if let Some(name) = self.names.get(&t) {
                text = format!("{} {}", text.trim_end(), tag(name));
            }
        }
        ntpd_syntax::normalize_content(text.trim_start_matches('\n'))
    }

    /// Title text with uuid references replaced by names.
    fn text(&mut self, title: &str) -> String {
        let mut out = String::with_capacity(title.len());
        let mut last = 0;
        for (range, u) in uuid_refs(title) {
            out.push_str(&title[last..range.start]);
            let whole = &title[range.clone()];
            out.push_str(&self.reference(whole, u));
            last = range.end;
        }
        out.push_str(&title[last..]);
        out
    }

    fn reference(&mut self, whole: &str, uuid: &str) -> String {
        let Some(&k) = self.by_uuid.get(uuid) else {
            self.warnings
                .push(format!("reference to unknown {uuid} kept as is"));
            return whole.to_owned();
        };
        let e = &self.db.entities[&k];
        if let Some(ext) = e.str("logseq.property.asset/type") {
            let file = format!("{uuid}.{ext}");
            self.assets.insert(file.clone());
            let alt = e.str("block/title").unwrap_or("").replace(['[', ']'], "");
            return format!("![{alt}](assets/{file})");
        }
        if let Some(id) = self.ids.get(&k) {
            return format!("(({id}))");
        }
        let name = self
            .names
            .get(&k)
            .cloned()
            .or_else(|| e.str("block/title").map(str::to_owned))
            .unwrap_or_default();
        if whole.starts_with('#') {
            tag(&name)
        } else {
            format!("[[{name}]]")
        }
    }

    fn properties(&mut self, e: &Entity) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if let Some(p) = e
            .int("logseq.property/priority")
            .and_then(|p| self.db.get(p))
            .and_then(|p| p.str("db/ident"))
        {
            out.push((
                "priority".into(),
                p.rsplit('.').next().unwrap_or("").to_owned(),
            ));
        }
        if let Some(q) = e
            .int("logseq.property/query")
            .and_then(|q| self.db.get(q))
            .and_then(|q| q.str("block/title"))
            && !q.trim().is_empty()
        {
            let q = self.text(q);
            out.push(("query".into(), q.replace('\n', " ")));
        }
        for (attr, vals) in &e.0 {
            let Some(key) = self.keys.get(attr).cloned() else {
                continue;
            };
            let value = self.values(attr, vals);
            if !value.is_empty() {
                out.push((key, value));
            }
        }
        out
    }

    fn values(&mut self, attr: &str, vals: &[V]) -> String {
        let is_ref = self
            .by_ident
            .get(attr)
            .and_then(|p| self.db.get(*p))
            .and_then(|p| p.str("db/valueType"))
            .is_some_and(|t| t == "db.type/ref");
        let parts: Vec<String> = vals
            .iter()
            .map(|v| match v {
                V::Int(k) if is_ref => match self.db.get(*k) {
                    Some(_) if self.names.contains_key(k) => format!("[[{}]]", self.names[k]),
                    Some(t) => {
                        let title = t.str("block/title").unwrap_or("").to_owned();
                        self.text(&title).replace('\n', " ")
                    }
                    None => String::new(),
                },
                other => scalar_text(other),
            })
            .filter(|s| !s.is_empty())
            .collect();
        parts.join(", ")
    }

    fn page_frontmatter(&mut self, e: &Entity) -> Option<Mapping> {
        let mut m = Mapping::new();
        let tags: Vec<Value> = e
            .refs("block/tags")
            .filter(|t| self.db.get(*t).is_some_and(|te| !builtin(te)))
            .filter_map(|t| self.names.get(&t).cloned().map(Value::String))
            .collect();
        if !tags.is_empty() {
            m.insert("tags".into(), Value::Sequence(tags));
        }
        for (k, v) in self.properties(e) {
            m.insert(Value::String(k), Value::String(v));
        }
        // User tags become types and user properties property pages (ARCHITECTURE §5).
        let ident = e.str("db/ident").unwrap_or("");
        if ident.starts_with("user.class/") {
            m.insert("kind".into(), "type".into());
            let parents: Vec<Value> = e
                .refs("logseq.property.class/extends")
                .filter(|p| self.db.get(*p).is_some_and(|pe| !builtin(pe)))
                .filter_map(|p| self.names.get(&p).map(|n| Value::String(n.clone())))
                .collect();
            if !parents.is_empty() {
                m.insert("extends".into(), Value::Sequence(parents));
            }
            // Keys only: their definitions are on the property pages.
            let props: Vec<Value> = e
                .refs("logseq.property.class/properties")
                .filter_map(|p| self.db.get(p).and_then(|pe| pe.str("db/ident")))
                .filter_map(|i| self.keys.get(i).cloned().map(Value::String))
                .collect();
            if !props.is_empty() {
                m.insert("properties".into(), Value::Sequence(props));
            }
        } else if ident.starts_with("user.property/") {
            m.insert("kind".into(), "property".into());
            m.insert(
                "key".into(),
                self.keys.get(ident).cloned().unwrap_or_default().into(),
            );
            let me = self.by_ident.get(ident).copied();
            let mut choices: Vec<(&str, &str)> = self
                .db
                .entities
                .values()
                .filter(|c| me.is_some() && c.int("block/closed-value-property") == me)
                .map(|c| {
                    (
                        c.str("block/order").unwrap_or(""),
                        c.str("block/title").unwrap_or(""),
                    )
                })
                .collect();
            choices.sort();
            let ty = match e.str("logseq.property/type").unwrap_or("default") {
                _ if !choices.is_empty() => "enum",
                "url" => "url",
                "node" | "page" => "ref",
                "date" | "datetime" => "date",
                "number" => "number",
                "checkbox" => "bool",
                _ => "text",
            };
            m.insert("type".into(), ty.into());
            if e.str("db/cardinality") == Some("db.cardinality/many") {
                m.insert("many".into(), Value::Bool(true));
            }
            if !choices.is_empty() {
                let list = choices
                    .into_iter()
                    .map(|(_, t)| Value::String(t.to_owned()))
                    .collect();
                m.insert("values".into(), Value::Sequence(list));
            }
        }
        (!m.is_empty()).then_some(m)
    }
}

fn builtin(e: &Entity) -> bool {
    e.str("db/ident")
        .is_some_and(|i| i.starts_with("logseq.") || i.starts_with("db/"))
        || matches!(e.get("logseq.property/built-in?"), Some(V::Bool(true)))
}

fn is_property(e: &Entity) -> bool {
    e.str("db/ident")
        .is_some_and(|i| i.starts_with("user.property/"))
}

/// Blocks that are values, choices, assets or UI state rather than outline content.
fn hidden(e: &Entity) -> bool {
    [
        "block/closed-value-property",
        "logseq.property/created-from-property",
        "logseq.property.asset/type",
        "logseq.property.history/block",
        "logseq.property/view-for",
    ]
    .iter()
    .any(|a| e.has(a))
}

fn scalar_text(v: &V) -> String {
    match v {
        V::Nil => String::new(),
        V::Bool(b) => b.to_string(),
        V::Int(i) => i.to_string(),
        V::Float(f) => f.to_string(),
        V::Str(s) | V::Kw(s) | V::Uuid(s) => s.replace('\n', " "),
        V::List(l) => l.iter().map(scalar_text).collect::<Vec<_>>().join(", "),
        V::Map(_) | V::Tagged(..) => String::new(),
    }
}

/// `#name`, or `#[[name]]` when the name wouldn't survive as a bare tag.
fn tag(name: &str) -> String {
    let bare = !name.is_empty()
        && !name
            .chars()
            .any(|c| c.is_whitespace() || ",;!?\"'()[]{}<>`".contains(c))
        && !name.ends_with(['.', ':']);
    if bare {
        format!("#{name}")
    } else {
        format!("#[[{name}]]")
    }
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

/// `[[uuid]]`, `#[[uuid]]` and `((uuid))` in text: (byte range of the whole thing, uuid).
fn uuid_refs(s: &str) -> Vec<(std::ops::Range<usize>, &str)> {
    let mut out = Vec::new();
    let b = s.as_bytes();
    let mut i = 0;
    while i + 40 <= b.len() {
        let close = match &b[i..i + 2] {
            b"[[" => "]]",
            b"((" => "))",
            _ => {
                i += 1;
                continue;
            }
        };
        if s.is_char_boundary(i + 2)
            && s.is_char_boundary(i + 38)
            && is_uuid(&s[i + 2..i + 38])
            && &s[i + 38..i + 40] == close
        {
            let start = if close == "]]" && i > 0 && b[i - 1] == b'#' {
                i - 1
            } else {
                i
            };
            out.push((start..i + 40, &s[i + 2..i + 38]));
            i += 40;
        } else {
            i += 1;
        }
    }
    out
}

fn short_id(uuid: &str, salt: u64) -> BlockId {
    let mut h: u64 = 0xcbf29ce484222325 ^ salt.wrapping_mul(0x9e3779b97f4a7c15);
    for b in uuid.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    let mut s = String::new();
    for _ in 0..BlockId::LEN {
        let d = (h % 36) as u32;
        s.push(char::from_digit(d, 36).unwrap());
        h /= 36;
    }
    BlockId::new(&s).expect("6 base36 chars")
}

/// Logseq keeps asset files next to the database.
fn assets_dir(db_path: &Path) -> PathBuf {
    db_path.parent().unwrap_or(Path::new(".")).join("assets")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_uuid_refs() {
        let u = "6ab3c172-138e-4986-bccc-e93de1279a19";
        let s = format!("a [[{u}]] b #[[{u}]] (({u})) [[short]]");
        let r = uuid_refs(&s);
        assert_eq!(r.len(), 3);
        assert_eq!(&s[r[1].0.clone()], format!("#[[{u}]]"));
    }

    #[test]
    fn tags() {
        assert_eq!(tag("idea"), "#idea");
        assert_eq!(tag("Saber Task"), "#[[Saber Task]]");
        assert_eq!(
            tag("running-programs-across-logout)"),
            "#[[running-programs-across-logout)]]"
        );
    }
}
