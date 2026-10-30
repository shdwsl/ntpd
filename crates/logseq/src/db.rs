//! Reads the DataScript database Logseq keeps in `db.sqlite`: a `kvs` table holding the
//! nodes of persistent sorted sets (B-trees of datoms) as transit, plus a tail of recent
//! transactions not yet merged into the trees.

use crate::Error;
use crate::transit::{self, V};
use rusqlite::{Connection, OpenFlags};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

pub type Eid = i64;

/// Attribute → values (several for cardinality many), in datom order.
#[derive(Debug, Default)]
pub struct Entity(pub BTreeMap<String, Vec<V>>);

impl Entity {
    pub fn get(&self, attr: &str) -> Option<&V> {
        self.0.get(attr).and_then(|v| v.first())
    }

    pub fn all(&self, attr: &str) -> &[V] {
        self.0.get(attr).map_or(&[], Vec::as_slice)
    }

    pub fn str(&self, attr: &str) -> Option<&str> {
        self.get(attr).and_then(V::as_str)
    }

    pub fn int(&self, attr: &str) -> Option<i64> {
        self.get(attr).and_then(V::as_int)
    }

    pub fn has(&self, attr: &str) -> bool {
        self.0.contains_key(attr)
    }

    pub fn refs(&self, attr: &str) -> impl Iterator<Item = Eid> + '_ {
        self.all(attr).iter().filter_map(V::as_int)
    }
}

pub struct Db {
    pub entities: HashMap<Eid, Entity>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Db, Error> {
        // Read-only, and without touching Logseq's WAL: the app may be running.
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let mut rows: HashMap<i64, (String, Option<String>)> = HashMap::new();
        let mut stmt = conn.prepare("SELECT addr, content, addresses FROM kvs")?;
        for r in stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })? {
            let (addr, content, addresses) = r?;
            rows.insert(addr, (content, addresses));
        }

        let root = rows
            .get(&0)
            .ok_or_else(|| Error::Format("no root node (addr 0)".into()))?;
        let root = transit::decode(&root.0).map_err(Error::Format)?;
        let eavt = root
            .get("eavt")
            .and_then(V::as_int)
            .ok_or_else(|| Error::Format("root has no :eavt".into()))?;

        let mut datoms = Vec::new();
        collect(&rows, eavt, &mut datoms, 0)?;
        let mut facts: Vec<(Eid, String, V)> = Vec::with_capacity(datoms.len());
        for d in &datoms {
            if let Some(f) = datom(d) {
                facts.push((f.0, f.1, f.2));
            }
        }
        // The tail: transactions as lists of datoms; a negative tx retracts.
        if let Some((content, _)) = rows.get(&1) {
            let tail = transit::decode(content).map_err(Error::Format)?;
            for tx in tail.as_list().unwrap_or(&[]) {
                let ds: Vec<&V> = match tx.as_list() {
                    Some(l) if l.first().is_some_and(|d| d.as_list().is_some()) => {
                        l.iter().collect()
                    }
                    Some(_) => vec![tx],
                    None => continue,
                };
                for d in ds {
                    let Some((e, a, v, t)) = datom(d) else {
                        continue;
                    };
                    facts.retain(|(fe, fa, fv)| !(*fe == e && *fa == a && *fv == v));
                    if t > 0 {
                        facts.push((e, a, v));
                    }
                }
            }
        }

        let mut entities: HashMap<Eid, Entity> = HashMap::new();
        for (e, a, v) in facts {
            entities
                .entry(e)
                .or_default()
                .0
                .entry(a)
                .or_default()
                .push(v);
        }
        Ok(Db { entities })
    }

    pub fn get(&self, e: Eid) -> Option<&Entity> {
        self.entities.get(&e)
    }
}

/// Datoms of the subtree at `addr`, in index order.
fn collect(
    rows: &HashMap<i64, (String, Option<String>)>,
    addr: i64,
    out: &mut Vec<V>,
    depth: usize,
) -> Result<(), Error> {
    if depth > 64 {
        return Err(Error::Format("tree too deep".into()));
    }
    let (content, addresses) = rows
        .get(&addr)
        .ok_or_else(|| Error::Format(format!("missing node {addr}")))?;
    match addresses {
        Some(a) => {
            let children: Vec<i64> =
                serde_json::from_str(a).map_err(|e| Error::Format(e.to_string()))?;
            for c in children {
                collect(rows, c, out, depth + 1)?;
            }
        }
        None => {
            let node = transit::decode(content).map_err(Error::Format)?;
            out.extend(
                node.get("keys")
                    .and_then(V::as_list)
                    .unwrap_or(&[])
                    .iter()
                    .cloned(),
            );
        }
    }
    Ok(())
}

/// `[e a v tx]`.
fn datom(d: &V) -> Option<(Eid, String, V, i64)> {
    match d.as_list()? {
        [V::Int(e), V::Kw(a), v, V::Int(tx), ..] => Some((*e, a.clone(), v.clone(), *tx)),
        _ => None,
    }
}
