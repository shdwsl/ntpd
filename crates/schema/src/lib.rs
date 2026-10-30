//! Types and properties (ARCHITECTURE §5), read from page frontmatter.
//!
//! - A **type** is a page with `kind: type`: `extends`, `icon`, `properties: { key: spec }`.
//! - A **property** page (`kind: property`) defines a property once: its spec applies to that key
//!   everywhere and types can `use:` it. The key is the page name, or `key:` when given.
//! - An **object** is a block tagged with a type (`#Book`, or `tags:: Book`), or a page whose
//!   frontmatter `tags` name a type. It gets the properties of its types and their ancestors.
//!
//! Where a definition is broken the schema keeps what it can and reports a warning; files are edited
//! by hand too, so nothing here refuses to load.

use ntpd_model::{BlockKey, Frontmatter, Graph, PageKey};
use ntpd_syntax::{Mapping, RefKind, Value};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PropType {
    #[default]
    Text,
    Number,
    Enum,
    Date,
    Ref,
    Image,
    Url,
    Bool,
}

impl PropType {
    fn parse(s: &str) -> Option<Self> {
        Some(match s.trim().to_lowercase().as_str() {
            "text" | "string" | "default" => Self::Text,
            "number" | "int" | "float" => Self::Number,
            "enum" | "select" | "choice" => Self::Enum,
            "date" | "datetime" => Self::Date,
            "ref" | "node" | "page" => Self::Ref,
            "image" => Self::Image,
            "url" | "link" => Self::Url,
            "bool" | "boolean" | "checkbox" => Self::Bool,
            _ => return None,
        })
    }
}

/// Workflow category of an enum value (§5: todo / active / done / canceled).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Todo,
    Active,
    Done,
    Canceled,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EnumValue {
    pub name: String,
    pub color: Option<String>,
    pub category: Option<Category>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct PropSpec {
    pub key: String,
    #[serde(rename = "type")]
    pub ty: PropType,
    /// Enum values, in order.
    pub values: Vec<EnumValue>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// Renderer: `stars`, `progress`, `badge`, …
    pub display: Option<String>,
    /// For `ref`: the type values should have.
    pub to: Option<String>,
    /// Several values (comma-separated in the file).
    pub many: bool,
    pub workflow: bool,
    pub description: Option<String>,
    /// The type or property page that defined it.
    pub source: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct TypeDef {
    pub name: String,
    pub page: String,
    pub extends: Vec<String>,
    pub icon: Option<String>,
    /// Own and inherited properties: own first, then each ancestor's (nearest first); a key
    /// appears once, the most specific definition wins.
    pub properties: Vec<PropSpec>,
    /// All ancestors, nearest first (without itself).
    pub ancestors: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct Schema {
    /// By lowercased name.
    types: BTreeMap<String, TypeDef>,
    /// Property pages by key.
    properties: BTreeMap<String, PropSpec>,
    pub warnings: Vec<String>,
}

struct RawType {
    name: String,
    extends: Vec<String>,
    icon: Option<String>,
    props: Vec<(String, Value)>,
}

impl Schema {
    pub fn build(g: &Graph) -> Schema {
        let mut s = Schema::default();
        let mut raw: Vec<RawType> = Vec::new();
        let mut pages: Vec<(PageKey, &ntpd_model::Page)> = g.pages().collect();
        pages.sort_by(|a, b| a.1.name.cmp(&b.1.name));
        for (_, p) in &pages {
            let Some(Frontmatter::Map(m)) = &p.frontmatter else {
                continue;
            };
            match str_of(m, "kind").as_deref() {
                Some("type") => raw.push(RawType {
                    name: p.name.clone(),
                    extends: names_of(m.get("extends")),
                    icon: str_of(m, "icon"),
                    props: match m.get("properties") {
                        Some(Value::Mapping(pm)) => pm
                            .iter()
                            .filter_map(|(k, v)| Some((k.as_str()?.to_owned(), v.clone())))
                            .collect(),
                        Some(Value::Sequence(l)) => l
                            .iter()
                            .filter_map(|k| Some((k.as_str()?.to_owned(), Value::Null)))
                            .collect(),
                        _ => vec![],
                    },
                }),
                Some("property") => {
                    let key = str_of(m, "key").unwrap_or_else(|| p.name.clone());
                    let spec = s.spec(&key, &Value::Mapping(m.clone()), &p.name);
                    s.properties.insert(key, spec);
                }
                _ => {}
            }
        }
        // Own properties first, then inheritance.
        let mut own: HashMap<String, Vec<PropSpec>> = HashMap::new();
        for t in &raw {
            let specs = t.props.iter().map(|(k, v)| s.spec(k, v, &t.name)).collect();
            own.insert(t.name.to_lowercase(), specs);
        }
        let parents: HashMap<String, Vec<String>> = raw
            .iter()
            .map(|t| (t.name.to_lowercase(), t.extends.clone()))
            .collect();
        for t in &raw {
            let ancestors = s.ancestors(&t.name, &parents);
            let mut props: Vec<PropSpec> = Vec::new();
            for name in std::iter::once(t.name.clone()).chain(ancestors.iter().cloned()) {
                for p in own.get(&name.to_lowercase()).into_iter().flatten() {
                    if !props.iter().any(|q| q.key == p.key) {
                        props.push(p.clone());
                    }
                }
            }
            s.types.insert(
                t.name.to_lowercase(),
                TypeDef {
                    name: t.name.clone(),
                    page: t.name.clone(),
                    extends: t.extends.clone(),
                    icon: t.icon.clone(),
                    properties: props,
                    ancestors,
                },
            );
        }
        s
    }

    /// Ancestors nearest first, breadth-first; cycles and unknown parents are reported and cut.
    fn ancestors(&mut self, name: &str, parents: &HashMap<String, Vec<String>>) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = HashSet::from([name.to_lowercase()]);
        let mut queue: Vec<String> = parents
            .get(&name.to_lowercase())
            .cloned()
            .unwrap_or_default();
        while !queue.is_empty() {
            let mut next = Vec::new();
            for p in queue {
                let k = p.to_lowercase();
                if !seen.insert(k.clone()) {
                    if k == name.to_lowercase() {
                        self.warnings
                            .push(format!("type {name}: inheritance cycle through {p}"));
                    }
                    continue;
                }
                match parents.get(&k) {
                    Some(pp) => {
                        out.push(p);
                        next.extend(pp.iter().cloned());
                    }
                    None => self
                        .warnings
                        .push(format!("type {name}: parent type {p} doesn't exist")),
                }
            }
            queue = next;
        }
        out
    }

    /// A property spec: `number`, `{ type: number, … }`, `{ use: key }`, or nothing (text, or
    /// the property page's spec when there is one).
    fn spec(&mut self, key: &str, v: &Value, source: &str) -> PropSpec {
        let base = || PropSpec {
            key: key.to_owned(),
            source: source.to_owned(),
            ..PropSpec::default()
        };
        let m = match v {
            Value::String(t) => {
                let ty = PropType::parse(t).unwrap_or_else(|| {
                    self.warnings.push(format!(
                        "{source}: property {key}: unknown type {t:?}, using text"
                    ));
                    PropType::Text
                });
                return PropSpec { ty, ..base() };
            }
            Value::Mapping(m) => m,
            _ => {
                return self
                    .properties
                    .get(key)
                    .map(|p| PropSpec {
                        key: key.to_owned(),
                        ..p.clone()
                    })
                    .unwrap_or_else(base);
            }
        };
        if let Some(u) = str_of(m, "use") {
            return match self.properties.get(&u) {
                Some(p) => PropSpec {
                    key: key.to_owned(),
                    ..p.clone()
                },
                None => {
                    self.warnings.push(format!(
                        "{source}: property {key}: no property page {u:?} to use"
                    ));
                    base()
                }
            };
        }
        let mut p = self
            .properties
            .get(key)
            .map(|p| PropSpec {
                key: key.to_owned(),
                ..p.clone()
            })
            .unwrap_or_else(base);
        p.source = source.to_owned();
        if let Some(values) = m.get("values").or(m.get("choices")) {
            p.values = enum_values(values);
            p.ty = PropType::Enum;
        }
        if let Some(t) = str_of(m, "type") {
            match PropType::parse(&t) {
                Some(ty) => p.ty = ty,
                None => self.warnings.push(format!(
                    "{source}: property {key}: unknown type {t:?}, using text"
                )),
            }
        }
        p.min = num_of(m, "min").or(p.min);
        p.max = num_of(m, "max").or(p.max);
        p.display = str_of(m, "display").or(p.display);
        p.to = names_of(m.get("to")).into_iter().next().or(p.to);
        p.description = str_of(m, "description").or(p.description);
        if let Some(Value::Bool(b)) = m.get("many") {
            p.many = *b;
        }
        if str_of(m, "cardinality").as_deref() == Some("many") {
            p.many = true;
        }
        if let Some(Value::Bool(b)) = m.get("workflow") {
            p.workflow = *b;
        }
        p
    }

    pub fn types(&self) -> impl Iterator<Item = &TypeDef> {
        self.types.values()
    }

    pub fn get(&self, name: &str) -> Option<&TypeDef> {
        self.types.get(&clean_name(name).to_lowercase())
    }

    /// Property pages (global definitions by key).
    pub fn properties(&self) -> impl Iterator<Item = &PropSpec> {
        self.properties.values()
    }

    pub fn property(&self, key: &str) -> Option<&PropSpec> {
        self.properties.get(key)
    }

    /// `ty` is `ancestor` or inherits from it.
    pub fn is_a(&self, ty: &str, ancestor: &str) -> bool {
        let a = ancestor.to_lowercase();
        self.get(ty).is_some_and(|t| {
            t.name.to_lowercase() == a || t.ancestors.iter().any(|x| x.to_lowercase() == a)
        })
    }

    /// Types of a block: its tags (and `tags::`) that are types, in order.
    pub fn block_types(&self, content: &str, properties: &[(String, String)]) -> Vec<String> {
        let mut names: Vec<String> = ntpd_syntax::refs(content)
            .into_iter()
            .filter(|r| r.kind == RefKind::Tag)
            .map(|r| r.target.to_owned())
            .collect();
        for (k, v) in properties {
            if k == "tags" {
                names.extend(v.split(',').map(|s| clean_name(s).to_owned()));
            }
        }
        self.known(names)
    }

    /// Types of a page: frontmatter `tags` that are types.
    pub fn page_types(&self, frontmatter: Option<&Frontmatter>) -> Vec<String> {
        match frontmatter {
            Some(Frontmatter::Map(m)) => self.known(names_of(m.get("tags"))),
            _ => vec![],
        }
    }

    fn known(&self, names: Vec<String>) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for n in names {
            if let Some(t) = self.get(&n)
                && !out.contains(&t.name)
            {
                out.push(t.name.clone());
            }
        }
        out
    }

    /// Properties an object of these types has, plus property pages for its other keys.
    pub fn properties_for(&self, types: &[String], keys: &[&str]) -> Vec<PropSpec> {
        let mut out: Vec<PropSpec> = Vec::new();
        for t in types.iter().filter_map(|t| self.get(t)) {
            for p in &t.properties {
                if !out.iter().any(|q| q.key == p.key) {
                    out.push(p.clone());
                }
            }
        }
        for k in keys {
            if !out.iter().any(|q| q.key == *k)
                && let Some(p) = self.properties.get(*k)
            {
                out.push(p.clone());
            }
        }
        out
    }

    /// Blocks and pages whose types include `ty` or a subtype of it.
    pub fn objects(&self, g: &Graph, ty: &str, exact: bool) -> Vec<Object> {
        let matches = |types: &[String]| {
            types.iter().any(|t| {
                if exact {
                    t.to_lowercase() == ty.to_lowercase()
                } else {
                    self.is_a(t, ty)
                }
            })
        };
        let mut out = Vec::new();
        let mut pages: Vec<(PageKey, &ntpd_model::Page)> = g.pages().collect();
        pages.sort_by(|a, b| a.1.name.cmp(&b.1.name));
        for (pk, p) in pages {
            if matches(&self.page_types(p.frontmatter.as_ref())) {
                out.push(Object::Page(pk));
            }
            for b in g.blocks_in_order(pk).unwrap_or_default() {
                let Some(block) = g.block(b) else { continue };
                if matches(&self.block_types(&block.content, &block.properties)) {
                    out.push(Object::Block(b));
                }
            }
        }
        out
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Object {
    Page(PageKey),
    Block(BlockKey),
}

/// `[[Name]]`, `#Name`, `#[[Name]]` → `Name`.
pub fn clean_name(s: &str) -> &str {
    let s = s.trim();
    let s = s.strip_prefix('#').unwrap_or(s);
    s.strip_prefix("[[")
        .and_then(|x| x.strip_suffix("]]"))
        .unwrap_or(s)
        .trim()
}

fn str_of(m: &Mapping, key: &str) -> Option<String> {
    match m.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn num_of(m: &Mapping, key: &str) -> Option<f64> {
    match m.get(key)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

/// A name, a comma-separated string or a list of names.
fn names_of(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::String(s)) => s
            .split(',')
            .map(clean_name)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        Some(Value::Sequence(l)) => l
            .iter()
            .filter_map(Value::as_str)
            .map(clean_name)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => vec![],
    }
}

fn enum_values(v: &Value) -> Vec<EnumValue> {
    let one = |name: String, opts: Option<&Value>| {
        let m = match opts {
            Some(Value::Mapping(m)) => Some(m),
            _ => None,
        };
        EnumValue {
            name,
            color: m.and_then(|m| str_of(m, "color")),
            category: m
                .and_then(|m| str_of(m, "category"))
                .and_then(|c| match c.as_str() {
                    "todo" => Some(Category::Todo),
                    "active" => Some(Category::Active),
                    "done" => Some(Category::Done),
                    "canceled" | "cancelled" => Some(Category::Canceled),
                    _ => None,
                }),
        }
    };
    match v {
        Value::Sequence(l) => l
            .iter()
            .filter_map(|x| match x {
                Value::String(s) => Some(one(s.clone(), None)),
                Value::Number(n) => Some(one(n.to_string(), None)),
                Value::Mapping(m) if m.len() == 1 => {
                    let (k, o) = m.iter().next()?;
                    Some(one(k.as_str()?.to_owned(), Some(o)))
                }
                _ => None,
            })
            .collect(),
        Value::Mapping(m) => m
            .iter()
            .filter_map(|(k, o)| Some(one(k.as_str()?.to_owned(), Some(o))))
            .collect(),
        Value::String(s) => s
            .split(',')
            .map(|x| one(x.trim().to_owned(), None))
            .collect(),
        _ => vec![],
    }
}
