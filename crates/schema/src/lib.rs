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

/// When an object shows the property (`show:`, as Logseq's "hide by default" / "hide empty"):
/// `always` — even empty, to fill in; `filled` — once it has a value; `hidden` — only when the
/// block is opened up (or edited).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Show {
    #[default]
    Always,
    Filled,
    Hidden,
}

impl Show {
    fn parse(s: &str) -> Option<Self> {
        Some(match s.trim().to_lowercase().as_str() {
            "always" | "yes" | "true" => Self::Always,
            "filled" | "set" | "nonempty" | "hide-empty" | "hide_empty" => Self::Filled,
            "hidden" | "hide" | "never" | "no" | "false" => Self::Hidden,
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

#[derive(Clone, Debug, PartialEq, Serialize)]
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
    /// Values are markers at the start of a block (`- DOING …`), see [`Schema::marker`]. Set by
    /// `workflow: true`, or when values have categories.
    pub workflow: bool,
    /// Order `mod+enter` steps through; by default every value but the canceled ones.
    pub cycle: Vec<String>,
    /// `task: false`: markers work, but objects aren't tasks (`tasks()`, counters).
    pub task: bool,
    pub description: Option<String>,
    /// The type or property page that defined it.
    pub source: String,
    /// Built into `Task` (its status, priority, deadline, scheduled) and not redefined by a
    /// page: there is nothing to remove, only to override.
    pub builtin: bool,
    pub show: Show,
}

impl Default for PropSpec {
    fn default() -> Self {
        PropSpec {
            key: String::new(),
            ty: PropType::Text,
            values: vec![],
            min: None,
            max: None,
            display: None,
            to: None,
            many: false,
            workflow: false,
            cycle: vec![],
            task: true,
            description: None,
            source: String::new(),
            builtin: false,
            show: Show::Always,
        }
    }
}

/// A workflow marker found at the start of a block.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Marker {
    pub word: String,
    pub category: Category,
    pub color: Option<String>,
    /// Counts as a task (the workflow doesn't say `task: false`).
    pub task: bool,
}

/// How objects of a type look as cards (gallery, kanban, board): property names for each part.
/// Declared as `card: { cover: cover, subtitle: author, badges: [status], accent: status }`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct CardSpec {
    /// Image property shown on top.
    pub cover: Option<String>,
    /// Property shown instead of the name.
    pub title: Option<String>,
    /// Property shown muted under the title.
    pub subtitle: Option<String>,
    /// Properties shown as badges.
    pub badges: Vec<String>,
    /// Enum property whose colour tints the card.
    pub accent: Option<String>,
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
    /// Own, or the nearest ancestor's.
    pub card: Option<CardSpec>,
    /// Lua views by role (`card`), own over inherited: names of view pages.
    pub views: BTreeMap<String, String>,
}

#[derive(Debug, Default, Serialize)]
pub struct Schema {
    /// By lowercased name.
    types: BTreeMap<String, TypeDef>,
    /// Property pages by key.
    properties: BTreeMap<String, PropSpec>,
    /// View pages (`kind: view`) by lowercased name.
    pub views: BTreeMap<String, String>,
    /// Workflow of untagged markers: the `Task` type's when it declares one, else the built-in
    /// TODO / DOING / DONE / CANCELED.
    pub task: PropSpec,
    pub warnings: Vec<String>,
}

fn builtin_task() -> PropSpec {
    let v = |name: &str, category, color: Option<&str>| EnumValue {
        name: name.to_owned(),
        color: color.map(str::to_owned),
        category: Some(category),
    };
    PropSpec {
        key: "status".to_owned(),
        ty: PropType::Enum,
        values: vec![
            v("TODO", Category::Todo, None),
            v("DOING", Category::Active, Some("blue")),
            v("DONE", Category::Done, None),
            v("CANCELED", Category::Canceled, None),
        ],
        workflow: true,
        cycle: vec!["TODO".into(), "DOING".into(), "DONE".into()],
        source: "Task".to_owned(),
        builtin: true,
        ..PropSpec::default()
    }
}

/// The built-in `Task` type's other properties, as Logseq's: priority (the values its import
/// writes), deadline, scheduled. A `Task` page may redefine or add to them.
fn builtin_task_props(properties: &BTreeMap<String, PropSpec>) -> Vec<PropSpec> {
    let v = |name: &str, color: &str| EnumValue {
        name: name.to_owned(),
        color: Some(color.to_owned()),
        category: None,
    };
    let spec = |key: &str, ty, values| {
        // A property page for the key wins.
        properties.get(key).cloned().unwrap_or(PropSpec {
            key: key.to_owned(),
            ty,
            values,
            source: TASK.to_owned(),
            builtin: true,
            // A task's own fields don't wait to be filled under every TODO.
            show: Show::Filled,
            ..PropSpec::default()
        })
    };
    vec![
        spec(
            "priority",
            PropType::Enum,
            vec![
                v("urgent", "red"),
                v("high", "orange"),
                v("medium", "yellow"),
                v("low", "gray"),
            ],
        ),
        spec("deadline", PropType::Date, vec![]),
        spec("scheduled", PropType::Date, vec![]),
    ]
}

/// The built-in type of tasks (§5).
pub const TASK: &str = "Task";

/// The built-in type of tickets, extending [`TASK`].
pub const TICKET: &str = "Ticket";

/// The built-in type of voice notes (`#voice`). Does not extend `Task`: voice notes are plain
/// notes unless the user explicitly adds a task marker (`TODO`, …).
pub const VOICE: &str = "voice";

/// The built-in `Ticket` type's properties (used by the intake bot). A `Ticket` page may
/// redefine or add to them.
fn builtin_ticket_props(properties: &BTreeMap<String, PropSpec>) -> Vec<PropSpec> {
    let spec = |key: &str, ty, to: Option<&str>, show| {
        properties.get(key).cloned().unwrap_or(PropSpec {
            key: key.to_owned(),
            ty,
            to: to.map(str::to_owned),
            source: TICKET.to_owned(),
            builtin: true,
            show,
            ..PropSpec::default()
        })
    };
    vec![
        spec("project", PropType::Ref, Some("Project"), Show::Filled),
        spec("author", PropType::Text, None, Show::Filled),
        spec("intake_id", PropType::Text, None, Show::Hidden),
    ]
}

/// The built-in `voice` type's properties, hidden by default so voice note blocks stay
/// uncluttered. A `voice` type page or property page may override any of them.
fn builtin_voice_props(properties: &BTreeMap<String, PropSpec>) -> Vec<PropSpec> {
    let spec = |key: &str, ty| {
        properties.get(key).cloned().unwrap_or(PropSpec {
            key: key.to_owned(),
            ty,
            source: VOICE.to_owned(),
            builtin: true,
            show: Show::Hidden,
            ..PropSpec::default()
        })
    };
    vec![
        spec("duration", PropType::Text),
        spec("source", PropType::Text),
        spec("participants", PropType::Text),
        spec("recorded", PropType::Text),
        spec("voicememo_id", PropType::Text),
        spec("audio", PropType::Text),
    ]
}

struct RawType {
    name: String,
    extends: Vec<String>,
    icon: Option<String>,
    props: Vec<(String, Value)>,
    card: Option<CardSpec>,
    views: BTreeMap<String, String>,
}

impl Schema {
    pub fn build(g: &Graph) -> Schema {
        let mut s = Schema {
            task: builtin_task(),
            ..Schema::default()
        };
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
                    views: match m.get("views") {
                        Some(Value::Mapping(v)) => v
                            .iter()
                            .filter_map(|(k, x)| {
                                Some((k.as_str()?.to_owned(), clean_name(x.as_str()?).to_owned()))
                            })
                            .collect(),
                        _ => BTreeMap::new(),
                    },
                    card: match m.get("card") {
                        Some(Value::Mapping(c)) => Some(CardSpec {
                            cover: str_of(c, "cover"),
                            title: str_of(c, "title"),
                            subtitle: str_of(c, "subtitle"),
                            badges: names_of(c.get("badges")),
                            accent: str_of(c, "accent"),
                        }),
                        _ => None,
                    },
                }),
                Some("view") => {
                    s.views.insert(p.name.to_lowercase(), p.name.clone());
                }
                Some("property") => {
                    let key = str_of(m, "key").unwrap_or_else(|| p.name.clone());
                    let spec = s.spec(&key, &Value::Mapping(m.clone()), &p.name);
                    s.properties.insert(key, spec);
                }
                _ => {}
            }
        }
        // `Task` is a type without a page too: every task is one (see `block_types`).
        if !raw.iter().any(|t| t.name.eq_ignore_ascii_case(TASK)) {
            raw.push(RawType {
                name: TASK.to_owned(),
                extends: vec![],
                icon: None,
                props: vec![],
                card: None,
                views: BTreeMap::new(),
            });
        }
        // `Ticket` is a built-in subtype of `Task` without needing a page too.
        match raw.iter_mut().find(|t| t.name.eq_ignore_ascii_case(TICKET)) {
            Some(t) => {
                if t.extends.is_empty() {
                    t.extends.push(TASK.to_owned());
                }
            }
            None => raw.push(RawType {
                name: TICKET.to_owned(),
                extends: vec![TASK.to_owned()],
                icon: None,
                props: vec![],
                card: None,
                views: BTreeMap::new(),
            }),
        }
        // `voice` is a built-in type with voice metadata hidden by default (not a `Task`).
        if !raw.iter().any(|t| t.name.eq_ignore_ascii_case(VOICE)) {
            raw.push(RawType {
                name: VOICE.to_owned(),
                extends: vec![],
                icon: None,
                props: vec![],
                card: None,
                views: BTreeMap::new(),
            });
        }
        // Own properties first, then inheritance.
        let mut own: HashMap<String, Vec<PropSpec>> = HashMap::new();
        for t in &raw {
            let mut specs: Vec<PropSpec> =
                t.props.iter().map(|(k, v)| s.spec(k, v, &t.name)).collect();
            if t.name.eq_ignore_ascii_case(TASK) {
                if !specs.iter().any(|p| p.workflow) {
                    specs.insert(0, builtin_task());
                }
                for p in builtin_task_props(&s.properties) {
                    if !specs.iter().any(|q| q.key == p.key) {
                        specs.push(p);
                    }
                }
            } else if t.name.eq_ignore_ascii_case(TICKET) {
                for p in builtin_ticket_props(&s.properties) {
                    if !specs.iter().any(|q| q.key == p.key) {
                        specs.push(p);
                    }
                }
            } else if t.name.eq_ignore_ascii_case(VOICE) {
                for p in builtin_voice_props(&s.properties) {
                    if !specs.iter().any(|q| q.key == p.key) {
                        specs.push(p);
                    }
                }
            }
            own.insert(t.name.to_lowercase(), specs);
        }
        let parents: HashMap<String, Vec<String>> = raw
            .iter()
            .map(|t| (t.name.to_lowercase(), t.extends.clone()))
            .collect();
        let cards: HashMap<String, CardSpec> = raw
            .iter()
            .filter_map(|t| Some((t.name.to_lowercase(), t.card.clone()?)))
            .collect();
        for t in &raw {
            let ancestors = s.ancestors(&t.name, &parents);
            let card = std::iter::once(&t.name)
                .chain(&ancestors)
                .find_map(|n| cards.get(&n.to_lowercase()).cloned());
            let mut views = BTreeMap::new();
            for n in ancestors.iter().rev().chain(std::iter::once(&t.name)) {
                if let Some(r) = raw.iter().find(|r| r.name.eq_ignore_ascii_case(n)) {
                    views.extend(r.views.clone());
                }
            }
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
                    card,
                    views,
                },
            );
        }
        if let Some(w) = s
            .get("Task")
            .and_then(|t| t.properties.iter().find(|p| p.workflow))
        {
            s.task = w.clone();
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
        if let Some(v) = str_of(m, "show") {
            match Show::parse(&v) {
                Some(x) => p.show = x,
                None => self.warnings.push(format!(
                    "{source}: property {key}: show: {v:?} isn't always, filled or hidden"
                )),
            }
        }
        if let Some(Value::Bool(b)) = m.get("many") {
            p.many = *b;
        }
        if str_of(m, "cardinality").as_deref() == Some("many") {
            p.many = true;
        }
        if let Some(Value::Bool(b)) = m.get("workflow") {
            p.workflow = *b;
        } else if p.values.iter().any(|v| v.category.is_some()) {
            p.workflow = true;
        }
        if let Some(Value::Bool(b)) = m.get("task") {
            p.task = *b;
        }
        if m.contains_key("cycle") {
            p.cycle = names_of(m.get("cycle"));
        }
        if p.workflow && p.cycle.is_empty() {
            p.cycle = p
                .values
                .iter()
                .filter(|v| v.category != Some(Category::Canceled))
                .map(|v| v.name.clone())
                .collect();
        }
        p
    }

    /// The workflow of an object with these types: the first one (or its ancestors) that declares
    /// a workflow property, else `Task`'s.
    pub fn workflow_for(&self, types: &[String]) -> &PropSpec {
        types
            .iter()
            .filter_map(|t| self.get(t))
            .find_map(|t| t.properties.iter().find(|p| p.workflow))
            .unwrap_or(&self.task)
    }

    /// The workflow marker a block starts with, resolved in its types' workflow (§5).
    pub fn marker(&self, content: &str, properties: &[(String, String)]) -> Option<Marker> {
        let word = content
            .split([' ', '\n'])
            .next()
            .filter(|w| !w.is_empty())?;
        let w = self.workflow_for(&self.block_types(content, properties));
        let i = w.values.iter().position(|v| v.name == word)?;
        let v = &w.values[i];
        Some(Marker {
            word: v.name.clone(),
            category: v.category.unwrap_or(if i + 1 == w.values.len() {
                Category::Done
            } else {
                Category::Todo
            }),
            color: v.color.clone(),
            task: w.task,
        })
    }

    /// The view page for `role` of an object with these types (first type that has one).
    pub fn view_for(&self, types: &[String], role: &str) -> Option<&str> {
        types
            .iter()
            .filter_map(|t| self.get(t))
            .find_map(|t| t.views.get(role))
            .map(String::as_str)
    }

    /// The name of a view page, if `name` is one.
    pub fn view_page(&self, name: &str) -> Option<&str> {
        self.views
            .get(&clean_name(name).to_lowercase())
            .map(String::as_str)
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
        // A tag without a type page is its own type and extends nothing.
        self.get(ty).map_or(ty.to_lowercase() == a, |t| {
            t.name.to_lowercase() == a || t.ancestors.iter().any(|x| x.to_lowercase() == a)
        })
    }

    /// Types of a block: its tags (and `tags::`), in order; a block starting with a marker of
    /// `Task`'s workflow, which none of its types replaces, is a `Task` too, as in Logseq —
    /// without `#Task` in the file.
    pub fn block_types(&self, content: &str, properties: &[(String, String)]) -> Vec<String> {
        let mut types = self.tagged_types(content, properties);
        let own_workflow = types
            .iter()
            .filter_map(|t| self.get(t))
            .any(|t| t.properties.iter().any(|p| p.workflow));
        if !own_workflow && !types.iter().any(|t| t.eq_ignore_ascii_case(TASK)) {
            let word = content.split([' ', '\n']).next().unwrap_or("");
            if self.task.values.iter().any(|v| v.name == word) {
                types.push(self.get(TASK).map_or(TASK.to_owned(), |t| t.name.clone()));
            }
        }
        types
    }

    /// Types a block is tagged with (`#Book`, `tags:: Book`).
    pub fn tagged_types(&self, content: &str, properties: &[(String, String)]) -> Vec<String> {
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

    /// Types of a page: its frontmatter `tags`.
    pub fn page_types(&self, frontmatter: Option<&Frontmatter>) -> Vec<String> {
        match frontmatter {
            Some(Frontmatter::Map(m)) => self.known(names_of(m.get("tags"))),
            _ => vec![],
        }
    }

    /// Every tag is a type, as in Logseq: one with a type page has its properties, workflow and
    /// icon (and the page's spelling of the name); any other is a type with nothing declared.
    fn known(&self, names: Vec<String>) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for n in names {
            let name = self.get(&n).map_or(n, |t| t.name.clone());
            if !name.is_empty() && !out.iter().any(|o| o.to_lowercase() == name.to_lowercase()) {
                out.push(name);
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
