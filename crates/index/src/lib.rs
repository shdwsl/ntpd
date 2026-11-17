//! Derived cache of the graph in SQLite (`.ntpd/cache.db`): pages, blocks, properties,
//! references, and an FTS5 table for search. It can always be deleted and rebuilt.
//!
//! Blocks are addressed by page name and position in document order
//! ([`Graph::blocks_in_order`]) — block keys don't outlive the process, and the index does.
//! The index is kept in step with the graph by feeding it [`Graph::take_changes`] after every
//! transaction; [`Index::sync`] catches up after start using page hashes.

use ntpd_model::{BlockId, BlockKey, Changes, Graph, PageKey, PageKind};
use ntpd_syntax::RefKind;
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;

/// Also bumped when what the syntax crate finds as refs changes: pages are reindexed only
/// when their text changes, so old refs would stay.
const SCHEMA_VERSION: i64 = 4;

const SCHEMA: &str = "
CREATE TABLE pages (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    hash INTEGER NOT NULL
);
CREATE TABLE blocks (
    id INTEGER PRIMARY KEY,
    page INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    pos INTEGER NOT NULL,
    parent_pos INTEGER,
    short_id TEXT,
    content TEXT NOT NULL,
    UNIQUE (page, pos)
);
CREATE INDEX blocks_short_id ON blocks(short_id) WHERE short_id IS NOT NULL;
CREATE TABLE properties (
    block INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL
);
CREATE INDEX properties_key ON properties(key, value);
-- kind: page | board | tag | block; target: lowercased page/board name or block id; name: as written.
CREATE TABLE refs (
    block INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    name TEXT NOT NULL
);
CREATE INDEX refs_target ON refs(target, kind);
CREATE VIRTUAL TABLE blocks_fts USING fts5(content, tokenize = 'unicode61 remove_diacritics 2');
";

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Db(#[from] rusqlite::Error),
    #[error(transparent)]
    Model(#[from] ntpd_model::Error),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// A block found by a query: page name and position in document order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockRef {
    pub page: String,
    pub pos: usize,
}

impl BlockRef {
    /// The block in the graph, if the index and the graph agree.
    pub fn resolve(&self, g: &Graph) -> Option<BlockKey> {
        let page = g.page_by_name(&self.page)?;
        g.blocks_in_order(page).ok()?.get(self.pos).copied()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SearchHit {
    pub block: BlockRef,
    /// Excerpt of the content split into pieces; `true` marks matched text.
    pub snippet: Vec<(String, bool)>,
}

#[derive(Debug, Default, PartialEq)]
pub struct SyncStats {
    pub updated: usize,
    pub removed: usize,
}

pub struct Index {
    db: Connection,
}

impl Index {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        Self::init(Connection::open(path)?)
    }

    pub fn in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(db: Connection) -> Result<Self> {
        db.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
        )?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != SCHEMA_VERSION {
            // A cache: on any schema change, start over.
            db.execute_batch(
                "DROP TABLE IF EXISTS blocks_fts; DROP TABLE IF EXISTS refs; DROP TABLE IF EXISTS properties;
                 DROP TABLE IF EXISTS blocks; DROP TABLE IF EXISTS pages;",
            )?;
            db.execute_batch(SCHEMA)?;
            db.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        Ok(Self { db })
    }

    /// Brings the index in line with the whole graph: reindexes pages whose content differs
    /// from what was indexed, drops pages that are gone.
    pub fn sync(&mut self, g: &Graph) -> Result<SyncStats> {
        let tx = self.db.transaction()?;
        let mut stats = SyncStats::default();
        let mut live = std::collections::HashSet::new();
        for (key, page) in g.pages() {
            let name_key = name_key(&page.name);
            let indexed: Option<i64> = tx
                .query_row(
                    "SELECT hash FROM pages WHERE name_key = ?",
                    [&name_key],
                    |r| r.get(0),
                )
                .optional()?;
            if indexed != Some(page_hash(g, key)? as i64) {
                index_page(&tx, g, key)?;
                stats.updated += 1;
            }
            live.insert(name_key);
        }
        let all: Vec<String> = tx
            .prepare("SELECT name_key FROM pages")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        for n in all.iter().filter(|n| !live.contains(*n)) {
            remove_page(&tx, n)?;
            stats.removed += 1;
        }
        tx.commit()?;
        Ok(stats)
    }

    /// Takes the graph's changes since the last call and indexes them. If it fails, the
    /// changes are gone from the graph; call [`Index::sync`] to recover.
    pub fn update(&mut self, g: &mut Graph) -> Result<()> {
        let changes = g.take_changes();
        self.apply(g, &changes)
    }

    /// Applies what [`Graph::take_changes`] returned.
    pub fn apply(&mut self, g: &Graph, changes: &Changes) -> Result<()> {
        let tx = self.db.transaction()?;
        for n in &changes.removed {
            remove_page(&tx, n)?;
        }
        for &p in &changes.pages {
            index_page(&tx, g, p)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Blocks that refer to the page: `[[page]]`, `#page`, also inside property values.
    /// In document order within each page; pages by name.
    pub fn backlinks(&self, page: &str) -> Result<Vec<BlockRef>> {
        self.block_refs_query("kind IN ('page', 'tag')", &name_key(page))
    }

    /// Blocks that embed or link the block: `((id))`.
    pub fn block_backlinks(&self, id: &BlockId) -> Result<Vec<BlockRef>> {
        self.block_refs_query("kind = 'block'", id.as_str())
    }

    fn block_refs_query(&self, kind: &str, target: &str) -> Result<Vec<BlockRef>> {
        let sql = format!(
            "SELECT DISTINCT p.name, b.pos FROM refs r
             JOIN blocks b ON b.id = r.block JOIN pages p ON p.id = b.page
             WHERE r.target = ? AND r.{kind}
             ORDER BY p.name_key, b.pos"
        );
        let mut stmt = self.db.prepare(&sql)?;
        let rows = stmt.query_map([target], |r| {
            Ok(BlockRef {
                page: r.get(0)?,
                pos: r.get::<_, i64>(1)? as usize,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Names of pages that are referred to but don't exist (yet).
    pub fn missing_pages(&self) -> Result<Vec<String>> {
        let mut stmt = self.db.prepare(
            "SELECT DISTINCT target FROM refs WHERE kind IN ('page', 'tag')
             AND target NOT IN (SELECT name_key FROM pages) ORDER BY target",
        )?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Full-text search over block content; every word must match (as a prefix).
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        let Some(fts) = fts_query(query) else {
            return Ok(vec![]);
        };
        let mut stmt = self.db.prepare(
            "SELECT p.name, b.pos, snippet(blocks_fts, 0, char(1), char(2), '…', 16)
             FROM blocks_fts f JOIN blocks b ON b.id = f.rowid JOIN pages p ON p.id = b.page
             WHERE blocks_fts MATCH ? ORDER BY bm25(blocks_fts) LIMIT ?",
        )?;
        let rows = stmt.query_map(params![fts, limit as i64], |r| {
            Ok(SearchHit {
                block: BlockRef {
                    page: r.get(0)?,
                    pos: r.get::<_, i64>(1)? as usize,
                },
                snippet: split_snippet(&r.get::<_, String>(2)?),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Page names containing `query` (case-insensitive), names starting with it first.
    /// For `[[` autocomplete and page search. A page that is referred to but has no file
    /// yet is found too (spelled as in a reference): it exists for the user, as in Logseq.
    pub fn find_pages(&self, query: &str, limit: usize) -> Result<Vec<String>> {
        let q = name_key(query);
        let like = format!(
            "%{}%",
            q.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        let mut stmt = self.db.prepare(
            "SELECT name FROM (
                 SELECT name, name_key FROM pages
                 UNION ALL
                 SELECT min(name), target FROM refs WHERE kind IN ('page', 'tag')
                 AND target NOT IN (SELECT name_key FROM pages) GROUP BY target
             ) WHERE name_key LIKE ?1 ESCAPE '\\'
             ORDER BY instr(name_key, ?2) != 1, length(name_key), name_key LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![like, q, limit as i64], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Property keys of blocks containing `query` (any case), keys starting with it first,
    /// then the most used. For `key::` autocomplete.
    pub fn property_keys(&self, query: &str, limit: usize) -> Result<Vec<(String, usize)>> {
        let mut stmt = self.db.prepare(
            "SELECT key, count(*) AS n FROM properties GROUP BY key ORDER BY n DESC, key",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
        })?;
        let all: Vec<(String, usize)> = rows.collect::<Result<_, _>>()?;
        Ok(ranked(all, query, |(k, _)| k, limit))
    }

    /// Values the key has on blocks, containing `query` (any case), the most used first.
    pub fn property_values(&self, key: &str, query: &str, limit: usize) -> Result<Vec<String>> {
        let mut stmt = self.db.prepare(
            "SELECT value FROM properties WHERE key = ? AND value != ''
             GROUP BY value ORDER BY count(*) DESC, value",
        )?;
        let rows = stmt.query_map([key], |r| r.get::<_, String>(0))?;
        let all: Vec<String> = rows.collect::<Result<_, _>>()?;
        Ok(ranked(all, query, |v| v, limit))
    }

    /// For `#` autocomplete: as [`Self::find_pages`], without journals, plus names that are
    /// only referenced (a tag needn't have a page), lowercased as the refs keep them.
    pub fn find_tags(&self, query: &str, limit: usize) -> Result<Vec<String>> {
        let q = name_key(query);
        let like = format!(
            "%{}%",
            q.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        let mut stmt = self.db.prepare(
            "SELECT name FROM (
                 SELECT name, name_key FROM pages WHERE kind = 'page'
                 UNION
                 SELECT target, target FROM refs WHERE kind IN ('page', 'tag')
                 AND target NOT IN (SELECT name_key FROM pages)
             ) WHERE name_key LIKE ?1 ESCAPE '\\'
             ORDER BY instr(name_key, ?2) != 1, length(name_key), name_key LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![like, q, limit as i64], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn index_page(tx: &rusqlite::Transaction, g: &Graph, key: PageKey) -> Result<()> {
    let page = g.page(key).ok_or(ntpd_model::Error::NoPage(key))?;
    let nk = name_key(&page.name);
    remove_page(tx, &nk)?;
    let kind = match page.kind {
        PageKind::Page => "page",
        PageKind::Journal => "journal",
    };
    tx.execute(
        "INSERT INTO pages (name, name_key, kind, hash) VALUES (?, ?, ?, ?)",
        params![page.name, nk, kind, page_hash(g, key)? as i64],
    )?;
    let page_id = tx.last_insert_rowid();

    let order = g.blocks_in_order(key)?;
    let pos_of: std::collections::HashMap<BlockKey, usize> =
        order.iter().enumerate().map(|(i, &k)| (k, i)).collect();
    let mut insert_block = tx.prepare_cached(
        "INSERT INTO blocks (page, pos, parent_pos, short_id, content) VALUES (?, ?, ?, ?, ?)",
    )?;
    let mut insert_fts =
        tx.prepare_cached("INSERT INTO blocks_fts (rowid, content) VALUES (?, ?)")?;
    let mut insert_prop =
        tx.prepare_cached("INSERT INTO properties (block, key, value) VALUES (?, ?, ?)")?;
    let mut insert_ref =
        tx.prepare_cached("INSERT INTO refs (block, kind, target, name) VALUES (?, ?, ?, ?)")?;
    for (pos, &k) in order.iter().enumerate() {
        let b = g.block(k).expect("listed");
        let parent_pos = b.parent.map(|p| pos_of[&p] as i64);
        insert_block.execute(params![
            page_id,
            pos as i64,
            parent_pos,
            b.id.as_ref().map(|i| i.as_str()),
            b.content
        ])?;
        let id = tx.last_insert_rowid();
        insert_fts.execute(params![id, b.content])?;
        for (key, value) in &b.properties {
            insert_prop.execute(params![id, key, value])?;
        }
        let texts =
            std::iter::once(b.content.as_str()).chain(b.properties.iter().map(|(_, v)| v.as_str()));
        for r in texts.flat_map(ntpd_syntax::refs) {
            let (kind, target) = match r.kind {
                RefKind::Page => ("page", name_key(r.target)),
                RefKind::Board => ("board", name_key(r.target)),
                RefKind::Tag => ("tag", name_key(r.target)),
                RefKind::Block => ("block", r.target.to_owned()),
            };
            insert_ref.execute(params![id, kind, target, r.target.trim()])?;
        }
    }
    Ok(())
}

fn remove_page(tx: &rusqlite::Transaction, name_key: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM blocks_fts WHERE rowid IN
         (SELECT b.id FROM blocks b JOIN pages p ON p.id = b.page WHERE p.name_key = ?)",
        [name_key],
    )?;
    tx.execute("DELETE FROM pages WHERE name_key = ?", [name_key])?;
    Ok(())
}

/// What the index stores about a page, hashed: if it matches, the page needs no reindexing.
fn page_hash(g: &Graph, key: PageKey) -> Result<u64> {
    let page = g.page(key).ok_or(ntpd_model::Error::NoPage(key))?;
    let text = ntpd_syntax::serialize(&g.page_to_syntax(key)?);
    let input = format!("{}\0{:?}\0{text}", page.name, page.kind);
    // FNV-1a; SQLite integers are signed, so the top bit is dropped.
    let h = input.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ b as u64).wrapping_mul(0x100000001b3)
    });
    Ok(h >> 1)
}

/// Those containing `query` (any case, Unicode — SQLite's `lower` is ASCII only), the ones
/// starting with it first, otherwise in the given order.
fn ranked<T>(all: Vec<T>, query: &str, text: impl Fn(&T) -> &String, limit: usize) -> Vec<T> {
    let q = query.trim().to_lowercase();
    let (mut first, rest): (Vec<T>, Vec<T>) = all
        .into_iter()
        .filter(|x| text(x).to_lowercase().contains(&q))
        .partition(|x| text(x).to_lowercase().starts_with(&q));
    first.extend(rest);
    first.truncate(limit);
    first
}

fn name_key(name: &str) -> String {
    name.trim().to_lowercase()
}

/// Words as quoted FTS5 prefix terms, so user input can't form FTS syntax.
fn fts_query(query: &str) -> Option<String> {
    let terms: Vec<String> = query
        .split_whitespace()
        .map(|w| format!("\"{}\"*", w.replace('"', "\"\"")))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

fn split_snippet(s: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let mut matched = false;
    for (i, part) in s.split(['\u{1}', '\u{2}']).enumerate() {
        if i > 0 {
            matched = !matched;
        }
        if !part.is_empty() {
            out.push((part.to_owned(), matched));
        }
    }
    out
}
