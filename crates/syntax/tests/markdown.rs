use ntpd_syntax::{Page, from_markdown, serialize};

/// The file a text would become.
fn outline(md: &str) -> String {
    serialize(&from_markdown(md))
}

#[test]
fn headings_take_what_follows() {
    let md = "# One\n\nintro\n\n## Two\n\n- a\n- b\n\n## Three\ntext\n\n# Four\n";
    assert_eq!(
        outline(md),
        "- # One\n  - intro\n  - ## Two\n    - a\n    - b\n  - ## Three\n    - text\n- # Four\n"
    );
    assert_eq!(
        outline("Title\n=====\n\nSub\n---\nx"),
        "- # Title\n  - ## Sub\n    - x\n"
    );
    // Not headings.
    assert_eq!(outline("#tag text\n\n#"), "- #tag text\n- #\n");
}

#[test]
fn lists_become_blocks() {
    assert_eq!(
        outline("* one\n\t* one.a\n+ two\n-   wide\n"),
        "- one\n  - one.a\n- two\n- wide\n"
    );
    assert_eq!(
        outline("- [ ] open\n- [x] closed\n- [link](u)\n"),
        "- TODO open\n- DONE closed\n- [link](u)\n"
    );
    // Numbers stay; what's under an item keeps its place whatever the marker's width.
    assert_eq!(
        outline("1. one\n   more\n\n   para\n   - sub\n10. ten\n    - sub\n"),
        "- 1. one\n  more\n\n  para\n  - sub\n- 10. ten\n  - sub\n"
    );
    // A list ends where the text is outside it.
    assert_eq!(outline("- a\n\nafter\n"), "- a\n- after\n");
    assert_eq!(outline("before\n- a\n"), "- before\n- a\n");
    assert_eq!(
        outline("in 2024\n2. not a list\n"),
        "- in 2024\n  2. not a list\n"
    );
}

#[test]
fn code_stays_whole() {
    let md = "text\n\n```rs\nfn a() {\n\n\t* b\n}\n```\n\nafter";
    assert_eq!(
        outline(md),
        "- text\n-\n  ```rs\n  fn a() {\n\n  \t* b\n  }\n  ```\n- after\n"
    );
    assert_eq!(
        outline("- item\n  ```\n  * x\n  ```\n"),
        "- item\n  ```\n  * x\n  ```\n"
    );
    // Not closed: closed, or it would swallow what's after it in the file.
    assert_eq!(outline("```\ncode"), "-\n  ```\n  code\n  ```\n");
    assert_eq!(
        outline("x\n\n    a\n\n    b\n\nc"),
        "- x\n-\n  ```\n  a\n\n  b\n  ```\n- c\n"
    );
}

#[test]
fn quotes_tables_and_breaks_are_blocks() {
    assert_eq!(
        outline("> a\n> b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n***\n\nend"),
        "- > a\n  > b\n- | x | y |\n  |---|---|\n  | 1 | 2 |\n- ---\n- end\n"
    );
}

#[test]
fn our_outline_comes_through() {
    let file = "- a\n  key:: value\n  more\n  - b\n    \\- c\n-\n  ```\n  code\n  ```\n";
    assert_eq!(outline(file), file);
    // Ids aren't dropped here; the core does it, they could clash.
    assert_eq!(outline("- a ^abc123\n"), "- a ^abc123\n");
    // Indented as a whole, as copied from under something.
    assert_eq!(outline("    - a\n      - b\n"), "- a\n  - b\n");
}

#[test]
fn frontmatter_only_if_a_mapping() {
    let p: Page = from_markdown("---\ntitle: T\n---\n# H\n");
    assert!(p.frontmatter.is_some());
    assert_eq!(serialize(&p), "---\ntitle: T\n---\n- # H\n");
    assert_eq!(outline("---\n\nplain\n\n---\n"), "- ---\n- plain\n- ---\n");
    assert_eq!(outline(""), "");
}
