//! Page name ↔ file path. Files are named after their pages so the repo is readable:
//! `/` becomes a folder (`Projects/ntpd` → `pages/Projects/ntpd.md`), characters that are unsafe
//! in file names on some OS are dropped (`What? Why` → `What Why.md`). When the path doesn't
//! give back the exact name, the page keeps it in its frontmatter as `title:`.

use std::path::{Component, Path, PathBuf};

/// Longest file name segment, in bytes (file systems allow 255; leave room for ` 2.md`).
const MAX_SEGMENT: usize = 200;

/// Path for a page name, relative to the page kind's folder.
pub fn name_to_path(name: &str) -> PathBuf {
    name_to_file(name, "md")
}

/// Page name for a path relative to the page kind's folder; `None` for non-`.md` files.
pub fn path_to_name(rel: &Path) -> Option<String> {
    file_to_name(rel, "md")
}

/// Like [`name_to_path`] for other documents (boards: `.board`).
pub fn name_to_file(name: &str, ext: &str) -> PathBuf {
    let mut parts: Vec<String> = name.split('/').map(segment).collect();
    // Not `set_extension`: it would replace the `.0` of `v1.0`.
    let last = parts.last_mut().expect("split yields a part");
    last.push('.');
    last.push_str(ext);
    parts.iter().collect()
}

/// Like [`path_to_name`] for other documents.
pub fn file_to_name(rel: &Path, ext: &str) -> Option<String> {
    if rel.extension()? != ext {
        return None;
    }
    let stem = rel.with_extension("");
    let parts: Option<Vec<&str>> = stem
        .components()
        .map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    Some(parts?.join("/"))
}

fn segment(s: &str) -> String {
    let kept: String = s
        .chars()
        .filter(|&c| {
            !matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control()
        })
        .collect();
    let mut out = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    // Hidden files; Windows drops trailing dots and spaces.
    out = out
        .trim_start_matches('.')
        .trim_end_matches(['.', ' '])
        .to_owned();
    if out.len() > MAX_SEGMENT {
        let mut end = MAX_SEGMENT;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
        out = out.trim_end_matches(['.', ' ']).to_owned();
    }
    if out.is_empty() {
        out.push('_');
    }
    let base = out
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let reserved = matches!(base.as_str(), "con" | "prn" | "aux" | "nul")
        || (base.len() == 4
            && (base.starts_with("com") || base.starts_with("lpt"))
            && base.as_bytes()[3].is_ascii_digit());
    if reserved {
        out.push('_');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(name: &str) -> String {
        name_to_path(name).to_string_lossy().into_owned()
    }

    #[test]
    fn readable_paths() {
        assert_eq!(path("Dune"), "Dune.md");
        assert_eq!(path("Книга «Дюна»"), "Книга «Дюна».md");
        assert_eq!(path("Projects/ntpd"), "Projects/ntpd.md");
        assert_eq!(path("What? Why"), "What Why.md");
        assert_eq!(path("a: b"), "a b.md");
        assert_eq!(path(".hidden"), "hidden.md");
        assert_eq!(path("v1.0"), "v1.0.md");
        assert_eq!(path("etc."), "etc.md");
        assert_eq!(path("???"), "_.md");
        assert_eq!(path("a//b"), "a/_/b.md");
        assert_eq!(path("con"), "con_.md");
        assert_eq!(path("100%"), "100%.md");
        assert!(name_to_path(&"я".repeat(300)).as_os_str().len() < 255);
    }

    #[test]
    fn names_from_paths() {
        for name in ["Dune", "Projects/ntpd", "v1.0", "100%"] {
            assert_eq!(path_to_name(&name_to_path(name)).as_deref(), Some(name));
        }
        assert_eq!(
            path_to_name(Path::new("What Why.md")).as_deref(),
            Some("What Why")
        );
        assert_eq!(path_to_name(Path::new("notes.txt")), None);
    }
}
