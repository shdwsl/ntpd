//! Editing a type's schema from its page (§5): one property of `properties:` in the type page's
//! frontmatter, written the way people write it by hand — `due: date`, `genre: [sf, drama]` —
//! and a map only when there is more to say.

use crate::{Error, Result, set_frontmatter};
use ntpd_model::{Frontmatter, Graph, edit};
use ntpd_syntax::{Mapping, Value};
use serde::{Deserialize, Serialize};

/// A property of a type as the type page's editor sends it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct PropDef {
    /// `text`, `number`, `enum`, `date`, `ref`, `image`, `url`, `bool`.
    #[serde(rename = "type")]
    pub ty: String,
    pub values: Vec<ValueDef>,
    pub many: bool,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub display: Option<String>,
    pub to: Option<String>,
    pub description: Option<String>,
    /// `always` (default, not written), `filled`, `hidden`.
    pub show: Option<String>,
    /// The key's property page defines it: written as `key:` with nothing.
    pub inherit: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct ValueDef {
    pub name: String,
    pub color: Option<String>,
    /// `todo`, `active`, `done`, `canceled`: the property becomes a workflow (markers).
    pub category: Option<String>,
}

fn s(x: &str) -> Value {
    Value::String(x.to_owned())
}

/// The YAML for a property, as short as it can be.
pub fn yaml(d: &PropDef) -> Value {
    if d.inherit {
        return Value::Null;
    }
    let values: Vec<&ValueDef> = d
        .values
        .iter()
        .filter(|v| !v.name.trim().is_empty())
        .collect();
    let is_enum = d.ty == "enum" || (!values.is_empty() && d.ty.is_empty());
    let show = d
        .show
        .as_deref()
        .filter(|s| !s.is_empty() && *s != "always");
    let plain = show.is_none()
        && d.min.is_none()
        && d.max.is_none()
        && d.display.is_none()
        && d.to.is_none()
        && d.description.is_none()
        && !d.many;
    if plain && !is_enum {
        return s(if d.ty.is_empty() { "text" } else { &d.ty });
    }
    let mut m = Mapping::new();
    if is_enum {
        let rich = values
            .iter()
            .any(|v| v.color.is_some() || v.category.is_some());
        let list = if rich {
            let mut vm = Mapping::new();
            for v in &values {
                let mut o = Mapping::new();
                if let Some(c) = &v.category {
                    o.insert(s("category"), s(c));
                }
                if let Some(c) = &v.color {
                    o.insert(s("color"), s(c));
                }
                vm.insert(s(v.name.trim()), Value::Mapping(o));
            }
            Value::Mapping(vm)
        } else {
            Value::Sequence(values.iter().map(|v| s(v.name.trim())).collect())
        };
        // `values:` alone makes it an enum: no `type: enum`.
        m.insert(s("values"), list);
    } else if !d.ty.is_empty() && d.ty != "text" {
        m.insert(s("type"), s(&d.ty));
    }
    if let Some(x) = d.min {
        m.insert(s("min"), Value::from(x));
    }
    if let Some(x) = d.max {
        m.insert(s("max"), Value::from(x));
    }
    for (k, v) in [
        ("display", &d.display),
        ("to", &d.to),
        ("description", &d.description),
    ] {
        if let Some(v) = v.as_ref().filter(|v| !v.trim().is_empty()) {
            m.insert(s(k), s(v.trim()));
        }
    }
    if d.many {
        m.insert(s("many"), Value::Bool(true));
    }
    if let Some(x) = show {
        m.insert(s("show"), s(x));
    }
    if m.is_empty() {
        return s("text");
    }
    Value::Mapping(m)
}

/// Sets (`Some`), renames (`from`) or removes (`None`) property `key` of the type on `page`.
/// The page is created as `kind: type` if it isn't there (the built-in `Task`). Order is kept:
/// a renamed property stays where it was, a new one goes last.
pub fn set(
    g: &Graph,
    page: &str,
    key: &str,
    from: Option<&str>,
    def: Option<&PropDef>,
) -> Result<edit::Edit> {
    let key = key.trim();
    if def.is_some() && !valid_key(key) {
        return Err(Error::BadFrontmatter(format!("bad property name {key:?}")));
    }
    let mut fm = match g
        .page_by_name(page)
        .and_then(|p| g.page(p))
        .and_then(|p| p.frontmatter.clone())
    {
        Some(Frontmatter::Map(m)) => m,
        Some(Frontmatter::Raw(_)) => {
            return Err(Error::BadFrontmatter("it isn't a mapping".into()));
        }
        None => Mapping::new(),
    };
    if !fm.contains_key("kind") {
        fm.insert(s("kind"), s("type"));
    }
    let mut props = match fm.get("properties") {
        Some(Value::Mapping(m)) => m.clone(),
        // A list of keys: each takes its property page's spec.
        Some(Value::Sequence(l)) => l
            .iter()
            .filter_map(|k| Some((s(k.as_str()?), Value::Null)))
            .collect(),
        _ => Mapping::new(),
    };
    let old = from.unwrap_or(key).trim();
    let value = def.map(yaml);
    let mut next = Mapping::new();
    let mut placed = false;
    for (k, v) in props.iter() {
        if k.as_str() == Some(old) {
            if let Some(nv) = &value {
                next.insert(s(key), nv.clone());
            }
            placed = true;
        } else if k.as_str() != Some(key) || value.is_none() {
            next.insert(k.clone(), v.clone());
        } else if let Some(nv) = &value {
            // Renamed onto an existing key: that one is replaced.
            next.insert(k.clone(), nv.clone());
            placed = true;
        }
    }
    if !placed && let Some(nv) = value {
        next.insert(s(key), nv);
    }
    props = next;
    if props.is_empty() {
        fm.remove("properties");
    } else {
        fm.insert(s("properties"), Value::Mapping(props));
    }
    set_frontmatter(g, page, Some(Frontmatter::Map(fm)))
}

/// How a type's objects look as cards, as the type page's editor sends it: property names for
/// `card:` and the Lua card view (`views: { card: … }`). Empty parts aren't written.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct CardDef {
    pub cover: Option<String>,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub badges: Vec<String>,
    pub accent: Option<String>,
    /// A view page (`kind: view`) or a plugin's card view.
    pub view: Option<String>,
}

/// Writes `card:` and `views.card` of the type on `page` (other `views` roles are kept); a part
/// left empty is removed, and so is `card:` / `views:` with nothing left in it.
pub fn set_card(g: &Graph, page: &str, def: &CardDef) -> Result<edit::Edit> {
    let mut fm = match g
        .page_by_name(page)
        .and_then(|p| g.page(p))
        .and_then(|p| p.frontmatter.clone())
    {
        Some(Frontmatter::Map(m)) => m,
        Some(Frontmatter::Raw(_)) => {
            return Err(Error::BadFrontmatter("it isn't a mapping".into()));
        }
        None => Mapping::new(),
    };
    if !fm.contains_key("kind") {
        fm.insert(s("kind"), s("type"));
    }
    let given = |v: &Option<String>| v.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(s);
    let mut card = Mapping::new();
    for (k, v) in [
        ("cover", &def.cover),
        ("title", &def.title),
        ("subtitle", &def.subtitle),
    ] {
        if let Some(v) = given(v) {
            card.insert(s(k), v);
        }
    }
    let badges: Vec<Value> = def
        .badges
        .iter()
        .map(|b| b.trim())
        .filter(|b| !b.is_empty())
        .map(s)
        .collect();
    if !badges.is_empty() {
        card.insert(s("badges"), Value::Sequence(badges));
    }
    if let Some(v) = given(&def.accent) {
        card.insert(s("accent"), v);
    }
    if card.is_empty() {
        fm.remove("card");
    } else {
        fm.insert(s("card"), Value::Mapping(card));
    }
    let mut views = match fm.get("views") {
        Some(Value::Mapping(m)) => m.clone(),
        _ => Mapping::new(),
    };
    match given(&def.view) {
        Some(v) => {
            views.insert(s("card"), v);
        }
        None => {
            views.remove("card");
        }
    }
    if views.is_empty() {
        fm.remove("views");
    } else {
        fm.insert(s("views"), Value::Mapping(views));
    }
    set_frontmatter(g, page, Some(Frontmatter::Map(fm)))
}

fn valid_key(k: &str) -> bool {
    !k.is_empty()
        && k.chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(v: &Value) -> String {
        serde_yaml_ng::to_string(v).unwrap()
    }

    #[test]
    fn short_forms() {
        let d = |ty: &str| PropDef {
            ty: ty.into(),
            ..PropDef::default()
        };
        assert_eq!(yaml(&d("date")), s("date"));
        assert_eq!(yaml(&d("")), s("text"));
        assert_eq!(
            yaml(&PropDef {
                inherit: true,
                ..d("date")
            }),
            Value::Null
        );
        let e = PropDef {
            ty: "enum".into(),
            values: vec![
                ValueDef {
                    name: "sf".into(),
                    ..Default::default()
                },
                ValueDef {
                    name: "drama".into(),
                    ..Default::default()
                },
            ],
            ..PropDef::default()
        };
        assert_eq!(text(&yaml(&e)), "values:\n- sf\n- drama\n");
        let w = PropDef {
            values: vec![ValueDef {
                name: "NEW".into(),
                category: Some("todo".into()),
                color: None,
            }],
            ..e.clone()
        };
        assert_eq!(text(&yaml(&w)), "values:\n  NEW:\n    category: todo\n");
        let n = PropDef {
            ty: "number".into(),
            max: Some(5.0),
            display: Some("stars".into()),
            ..PropDef::default()
        };
        assert_eq!(text(&yaml(&n)), "type: number\nmax: 5.0\ndisplay: stars\n");
        let h = PropDef {
            ty: "date".into(),
            show: Some("filled".into()),
            ..PropDef::default()
        };
        assert_eq!(text(&yaml(&h)), "type: date\nshow: filled\n");
        let a = PropDef {
            show: Some("always".into()),
            ..d("date")
        };
        assert_eq!(yaml(&a), s("date"));
    }
}
