use ntpd_syntax::{
    Block, BlockId, Frontmatter, Page, WarningKind, normalize_content, parse, serialize,
};
use proptest::prelude::*;

fn b(content: &str) -> Block {
    Block {
        content: content.into(),
        ..Default::default()
    }
}

/// Canonical input is reproduced byte for byte.
#[track_caller]
fn canonical(src: &str) -> Page {
    let parsed = parse(src);
    assert_eq!(parsed.warnings, []);
    assert_eq!(serialize(&parsed.page), src);
    parsed.page
}

#[test]
fn example_from_architecture() {
    let page = canonical(
        "---\ntitle: Reading\ntags:\n- book\n---\n\
         - Прочитать «Дюну» ^k3f9x2\n  status:: reading\n  rating:: 4\n\
         \x20 - вложенный блок с **markdown**, [[ссылкой]] и ((k3f9x2))\n",
    );
    let Some(Frontmatter::Map(fm)) = &page.frontmatter else {
        panic!()
    };
    assert_eq!(fm["title"].as_str(), Some("Reading"));
    let dune = &page.blocks[0];
    assert_eq!(dune.id, BlockId::new("k3f9x2"));
    assert_eq!(dune.content, "Прочитать «Дюну»");
    assert_eq!(
        dune.properties,
        [
            ("status".into(), "reading".into()),
            ("rating".into(), "4".into())
        ]
    );
    assert_eq!(
        dune.children[0].content,
        "вложенный блок с **markdown**, [[ссылкой]] и ((k3f9x2))"
    );
}

#[test]
fn multiline_and_code() {
    let page = canonical(
        "- first line\n  second line\n\n  after blank\n  - child\n\
         -\n  id:: abc123\n  lang:: lua\n  ```lua\n  - not a block\n  key:: not a prop\n  ```\n",
    );
    assert_eq!(
        page.blocks[0].content,
        "first line\nsecond line\n\nafter blank"
    );
    let code = &page.blocks[1];
    assert_eq!(code.id, BlockId::new("abc123"));
    assert_eq!(code.properties, [("lang".into(), "lua".into())]);
    assert_eq!(code.content, "```lua\n- not a block\nkey:: not a prop\n```");
}

#[test]
fn escapes() {
    let page = canonical("- text\n  \\key:: value\n  \\- dash\n    \\-\n- price \\^abc123\n");
    assert_eq!(page.blocks[0].content, "text\nkey:: value\n- dash\n  -");
    assert_eq!(page.blocks[0].properties, []);
    assert_eq!(page.blocks[1].content, "price ^abc123");
    assert_eq!(page.blocks[1].id, None);
}

#[test]
fn empty_blocks() {
    let page = canonical("-\n- ^abc123\n-\n  k:: v\n  - child\n");
    assert_eq!(page.blocks.len(), 3);
    assert_eq!(
        page.blocks[1],
        Block {
            id: BlockId::new("abc123"),
            ..b("")
        }
    );
    assert_eq!(page.blocks[2].properties, [("k".into(), "v".into())]);
    assert_eq!(page.blocks[2].content, "");
    canonical("");
    canonical("---\nk: v\n---\n");
}

#[test]
fn logseq_style_input() {
    // Tabs, CRLF, trailing spaces, Logseq's `id::` with a UUID (left as a property).
    let src = "- TODO task  \r\n\tid:: 6523a1b2-0000-4000-8000-000000000000\r\n\t- child\r\n\t  more\r\n\t\t- grandchild\r\n";
    let parsed = parse(src);
    assert_eq!(parsed.warnings, []);
    let task = &parsed.page.blocks[0];
    assert_eq!(task.content, "TODO task");
    assert_eq!(task.properties[0].0, "id");
    assert_eq!(task.children[0].content, "child\nmore");
    assert_eq!(task.children[0].children[0].content, "grandchild");
    assert_eq!(
        serialize(&parsed.page),
        "- TODO task\n  id:: 6523a1b2-0000-4000-8000-000000000000\n  - child\n    more\n    - grandchild\n"
    );
}

#[test]
fn odd_indents() {
    let parsed = parse("- a\n    - four spaces\n   - three\n - one\n- b\n");
    let a = &parsed.page.blocks[0];
    assert_eq!(a.children.len(), 3);
    assert_eq!(parsed.page.blocks[1].content, "b");
}

#[test]
fn text_outside_outline() {
    let parsed = parse("# Title\n\nintro\n- a\nloose\n");
    let kinds: Vec<_> = parsed.warnings.iter().map(|w| (&w.kind, w.line)).collect();
    assert_eq!(
        kinds,
        [
            (&WarningKind::TextOutsideOutline, 1),
            (&WarningKind::TextOutsideOutline, 5)
        ]
    );
    let contents: Vec<_> = parsed
        .page
        .blocks
        .iter()
        .map(|b| b.content.as_str())
        .collect();
    assert_eq!(contents, ["# Title\n\nintro", "a", "loose"]);
}

#[test]
fn bad_frontmatter() {
    let parsed = parse("---\n[a, b\n---\n- x\n");
    assert!(matches!(
        parsed.warnings[0].kind,
        WarningKind::InvalidFrontmatter(_)
    ));
    assert_eq!(
        parsed.page.frontmatter,
        Some(Frontmatter::Raw("[a, b".into()))
    );
    assert_eq!(serialize(&parsed.page), "---\n[a, b\n---\n- x\n");

    let parsed = parse("---\n- x\n");
    assert_eq!(parsed.warnings[0].kind, WarningKind::UnclosedFrontmatter);
    assert_eq!(parsed.page.frontmatter, None);
}

#[test]
fn duplicate_ids() {
    let parsed = parse("- a ^abc123\n- b ^abc123\n");
    assert_eq!(
        parsed.warnings[0].kind,
        WarningKind::DuplicateId(BlockId::new("abc123").unwrap())
    );
    assert_eq!(parsed.page.blocks[1].id, None);
}

// --- round trip on generated pages ---

fn content_line() -> impl Strategy<Value = String> {
    prop_oneof![
        "[a-zа-я #\\[\\]()^*]{0,12}",
        Just("- dash".to_owned()),
        Just("-".to_owned()),
        Just("  - indented dash".to_owned()),
        Just("\\- escaped".to_owned()),
        Just("key:: value".to_owned()),
        Just("\\key:: value".to_owned()),
        Just("id:: abc123".to_owned()),
        Just("```lua".to_owned()),
        Just("```".to_owned()),
        Just("~~~~".to_owned()),
        Just("    indented code".to_owned()),
        Just("\ttab".to_owned()),
        Just("^abc123".to_owned()),
        Just("end ^abc123".to_owned()),
        Just("end \\^abc123".to_owned()),
        Just("---".to_owned()),
        Just(String::new()),
    ]
}

fn block() -> impl Strategy<Value = Block> {
    let leaf = (
        proptest::option::of("[a-z0-9]{6}"),
        prop::collection::vec(content_line(), 1..5),
        prop::collection::vec(("[a-z][a-z_-]{0,4}", "[a-z0-9 :]{0,8}"), 0..3),
    )
        .prop_map(|(id, lines, props)| Block {
            id: id.and_then(|s| BlockId::new(&s)),
            content: normalize_content(&lines.join("\n")),
            properties: props
                .into_iter()
                .filter(|(k, _)| k != "id")
                .map(|(k, v)| (k, v.trim().to_owned()))
                .collect(),
            children: vec![],
        });
    leaf.prop_recursive(3, 24, 4, |inner| {
        (inner.clone(), prop::collection::vec(inner, 0..4)).prop_map(|(mut b, children)| {
            b.children = children;
            b
        })
    })
}

fn dedupe_ids(blocks: &mut [Block], seen: &mut std::collections::HashSet<BlockId>) {
    for b in blocks {
        if let Some(id) = &b.id
            && !seen.insert(id.clone())
        {
            b.id = None;
        }
        dedupe_ids(&mut b.children, seen);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    #[test]
    fn roundtrip(mut blocks in prop::collection::vec(block(), 0..5)) {
        dedupe_ids(&mut blocks, &mut Default::default());
        let page = Page { frontmatter: None, blocks };
        let text = serialize(&page);
        let parsed = parse(&text);
        prop_assert_eq!(&parsed.warnings, &vec![], "{}", text);
        prop_assert_eq!(&parsed.page, &page, "{}", text);
    }

    #[test]
    fn normalizing_is_idempotent(src in "[-a-z \\t\\n:#^`\\\\]{0,80}") {
        let once = serialize(&parse(&src).page);
        let twice = serialize(&parse(&once).page);
        prop_assert_eq!(once, twice);
    }
}
