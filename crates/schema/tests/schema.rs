use ntpd_model::Graph;
use ntpd_schema::{Category, Object, PropType, Schema};
use std::fs;

fn graph(files: &[(&str, &str)]) -> (tempfile::TempDir, Graph) {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let p = dir.path().join(path);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
    let (g, _) = Graph::open(dir.path()).unwrap();
    (dir, g)
}

const MEDIA: &str = "---\nkind: type\nicon: film\nproperties:\n  rating: { type: number, min: 1, max: 5, display: stars }\n  status: { values: [want, doing, done] }\n---\n";
const BOOK: &str = "---\nkind: type\nextends: '[[Media]]'\nproperties:\n  author: { type: ref, to: Person }\n  status:\n    values:\n      WANT: { category: todo }\n      READING: { category: active, color: blue }\n      READ: { category: done }\n  isbn: { use: isbn-code }\n---\n";
const ISBN: &str = "---\nkind: property\nkey: isbn-code\ntype: text\ndescription: ISBN-13\n---\n";

#[test]
fn types_inherit_and_override() {
    let (_d, g) = graph(&[
        ("pages/Media.md", MEDIA),
        ("pages/Book.md", BOOK),
        ("pages/ISBN.md", ISBN),
    ]);
    let s = Schema::build(&g);
    assert!(s.warnings.is_empty(), "{:?}", s.warnings);
    let book = s.get("book").unwrap();
    assert_eq!(book.ancestors, ["Media"]);
    let keys: Vec<&str> = book.properties.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(keys, ["author", "status", "isbn", "rating"]);
    let status = &book.properties[1];
    assert_eq!(status.ty, PropType::Enum);
    assert_eq!(status.values[1].name, "READING");
    assert_eq!(status.values[1].category, Some(Category::Active));
    assert_eq!(
        status.source, "Book",
        "own definition wins over the inherited one"
    );
    let isbn = &book.properties[2];
    assert_eq!(
        (isbn.ty, isbn.description.as_deref()),
        (PropType::Text, Some("ISBN-13"))
    );
    let rating = &book.properties[3];
    assert_eq!(
        (
            rating.max,
            rating.display.as_deref(),
            rating.source.as_str()
        ),
        (Some(5.0), Some("stars"), "Media")
    );
    assert!(s.is_a("Book", "media") && !s.is_a("Media", "Book"));
}

#[test]
fn objects_are_tagged_blocks_and_pages() {
    let (_d, g) = graph(&[
        ("pages/Media.md", MEDIA),
        ("pages/Book.md", BOOK),
        ("pages/Dune.md", "---\ntags: [Book]\n---\n- notes\n"),
        (
            "journals/2026-10-30.md",
            "- Solaris #Book\n- Alien #Media\n- Stalker\n  tags:: Media, Other\n- plain #other\n",
        ),
    ]);
    let s = Schema::build(&g);
    let names = |objs: Vec<Object>| -> Vec<String> {
        objs.into_iter()
            .map(|o| match o {
                Object::Page(p) => g.page(p).unwrap().name.clone(),
                Object::Block(b) => g.block(b).unwrap().content.clone(),
            })
            .collect()
    };
    assert_eq!(
        names(s.objects(&g, "Media", false)),
        ["Solaris #Book", "Alien #Media", "Stalker", "Dune"]
    );
    assert_eq!(
        names(s.objects(&g, "Media", true)),
        ["Alien #Media", "Stalker"]
    );
    assert_eq!(
        names(s.objects(&g, "book", false)),
        ["Solaris #Book", "Dune"]
    );
    let props = s.properties_for(&s.block_types("x #Book", &[]), &["rating"]);
    assert_eq!(props.len(), 4);
}

#[test]
fn broken_definitions_warn() {
    let (_d, g) = graph(&[
        (
            "pages/A.md",
            "---\nkind: type\nextends: B\nproperties:\n  x: weird\n---\n",
        ),
        ("pages/B.md", "---\nkind: type\nextends: A\n---\n"),
        (
            "pages/C.md",
            "---\nkind: type\nextends: Nope\nproperties:\n  y: { use: missing }\n---\n",
        ),
    ]);
    let s = Schema::build(&g);
    assert_eq!(s.get("A").unwrap().properties[0].ty, PropType::Text);
    assert_eq!(s.get("A").unwrap().ancestors, ["B"]);
    let w = s.warnings.join("\n");
    for needle in [
        "unknown type \"weird\"",
        "cycle",
        "Nope doesn't exist",
        "no property page \"missing\"",
    ] {
        assert!(w.contains(needle), "{needle} not in:\n{w}");
    }
}
