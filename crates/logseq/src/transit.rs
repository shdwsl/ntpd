//! Just enough of transit+json (https://github.com/cognitect/transit-format) to read
//! DataScript storage: maps, keywords, uuids, tagged values and the key cache.

use serde_json::Value as Json;

#[derive(Clone, Debug, PartialEq)]
pub enum V {
    Nil,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Kw(String),
    Uuid(String),
    List(Vec<V>),
    Map(Vec<(V, V)>),
    Tagged(String, Box<V>),
}

impl V {
    pub fn as_int(&self) -> Option<i64> {
        match self {
            V::Int(i) => Some(*i),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            V::Str(s) | V::Kw(s) | V::Uuid(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&[V]> {
        match self {
            V::List(l) => Some(l),
            _ => None,
        }
    }

    /// Value of a keyword key in a map.
    pub fn get(&self, key: &str) -> Option<&V> {
        match self {
            V::Map(m) => m
                .iter()
                .find(|(k, _)| matches!(k, V::Kw(s) if s == key))
                .map(|(_, v)| v),
            _ => None,
        }
    }
}

const CACHE_SIZE: usize = 44 * 44;

pub fn decode(text: &str) -> Result<V, String> {
    let json: Json = serde_json::from_str(text).map_err(|e| e.to_string())?;
    Reader { cache: Vec::new() }.read(&json, false)
}

struct Reader {
    cache: Vec<String>,
}

impl Reader {
    fn read(&mut self, j: &Json, key: bool) -> Result<V, String> {
        Ok(match j {
            Json::Null => V::Nil,
            Json::Bool(b) => V::Bool(*b),
            Json::Number(n) => n
                .as_i64()
                .map(V::Int)
                .unwrap_or_else(|| V::Float(n.as_f64().unwrap_or(0.0))),
            Json::String(s) => {
                let raw = self.string(s, key)?;
                scalar(&raw)
            }
            Json::Array(a) => {
                if a.first().and_then(Json::as_str) == Some("^ ") {
                    let mut m = Vec::with_capacity(a.len() / 2);
                    let mut it = a[1..].iter();
                    while let (Some(k), Some(v)) = (it.next(), it.next()) {
                        let k = self.read(k, true)?;
                        m.push((k, self.read(v, false)?));
                    }
                    return Ok(V::Map(m));
                }
                if let [Json::String(t), value] = a.as_slice() {
                    // A tagged value is a two-element array whose first element is "~#tag".
                    if t.starts_with("~#")
                        || (t.starts_with('^') && self.lookup(t).is_ok_and(|s| s.starts_with("~#")))
                    {
                        let tag = self.string(t, false)?;
                        return Ok(V::Tagged(
                            tag[2..].to_owned(),
                            Box::new(self.read(value, false)?),
                        ));
                    }
                }
                V::List(
                    a.iter()
                        .map(|e| self.read(e, false))
                        .collect::<Result<_, _>>()?,
                )
            }
            Json::Object(o) => V::Map(
                o.iter()
                    .map(|(k, v)| Ok((scalar(&self.string(k, true)?), self.read(v, false)?)))
                    .collect::<Result<_, String>>()?,
            ),
        })
    }

    /// Resolves cache references and remembers cacheable strings.
    fn string(&mut self, s: &str, key: bool) -> Result<String, String> {
        if s.starts_with('^') && s != "^ " {
            return self.lookup(s);
        }
        if s.len() > 3 && (key || s.starts_with("~:") || s.starts_with("~$") || s.starts_with("~#"))
        {
            if self.cache.len() == CACHE_SIZE {
                self.cache.clear();
            }
            self.cache.push(s.to_owned());
        }
        Ok(s.to_owned())
    }

    fn lookup(&self, s: &str) -> Result<String, String> {
        let b = s.as_bytes();
        let i = match b.len() {
            2 => b[1] as usize - 48,
            3 => (b[1] as usize - 48) * 44 + b[2] as usize - 48,
            _ => return Err(format!("bad cache reference {s:?}")),
        };
        self.cache
            .get(i)
            .cloned()
            .ok_or_else(|| format!("cache reference {s:?} out of range"))
    }
}

fn scalar(s: &str) -> V {
    let Some(rest) = s.strip_prefix('~') else {
        return V::Str(s.to_owned());
    };
    let (tag, body) = rest.split_at(rest.chars().next().map_or(0, char::len_utf8));
    match tag {
        ":" => V::Kw(body.to_owned()),
        "u" => V::Uuid(body.to_owned()),
        "i" | "m" => body
            .parse()
            .map(V::Int)
            .unwrap_or_else(|_| V::Str(body.to_owned())),
        "d" => body
            .parse()
            .map(V::Float)
            .unwrap_or_else(|_| V::Str(body.to_owned())),
        "_" => V::Nil,
        "?" => V::Bool(body == "t"),
        "~" | "^" | "`" => V::Str(rest.to_owned()),
        _ => V::Str(s.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_keywords_and_cache() {
        let v = decode(
            r#"[["^ ","~:block/title","a","~:block/uuid","~u1-2"],["^ ","^0","b","^1","~u3"]]"#,
        )
        .unwrap();
        let l = v.as_list().unwrap();
        assert_eq!(l[0].get("block/title"), Some(&V::Str("a".into())));
        assert_eq!(l[1].get("block/title"), Some(&V::Str("b".into())));
        assert_eq!(l[1].get("block/uuid"), Some(&V::Uuid("3".into())));
    }

    #[test]
    fn tagged_and_escapes() {
        assert_eq!(
            decode(r#"["~#set",[1,2]]"#).unwrap(),
            V::Tagged("set".into(), Box::new(V::List(vec![V::Int(1), V::Int(2)])))
        );
        assert_eq!(decode(r#""~~x""#).unwrap(), V::Str("~x".into()));
        assert_eq!(decode(r#""~i42""#).unwrap(), V::Int(42));
    }
}
