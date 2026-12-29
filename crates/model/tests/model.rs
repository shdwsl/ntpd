use ntpd_model::edit::{self, Edit};
use ntpd_model::{BlockKey, Error, Graph, Op, PageKey, PageKind, Position, Tree};
use proptest::prelude::*;
use std::fmt::Write as _;
use std::path::Path;

/// Everything observable about the graph, including block keys.
fn snapshot(g: &Graph) -> String {
    fn block(g: &Graph, k: BlockKey, depth: usize, out: &mut String) {
        let b = g.block(k).unwrap();
        let _ = writeln!(
            out,
            "{}{:?} {:?} {:?} {:?} {:?} {:?}",
            "  ".repeat(depth),
            k,
            b.id,
            b.content,
            b.properties,
            b.created,
            b.updated
        );
        for &c in &b.children {
            assert_eq!(g.block(c).unwrap().parent, Some(k));
            block(g, c, depth + 1, out);
        }
    }
    let mut pages: Vec<_> = g.pages().collect();
    pages.sort_by_key(|(k, _)| *k);
    let mut out = String::new();
    for (k, p) in pages {
        let _ = writeln!(out, "{k:?} {} {:?} {:?}", p.name, p.kind, p.frontmatter);
        for &r in &p.roots {
            block(g, r, 1, &mut out);
        }
    }
    out
}

// Outline fixtures compare the user-authored text; timestamps are checked separately.
fn outline(text: &str) -> String {
    text.split_inclusive('\n')
        .filter(|line| {
            let line = line.trim_start();
            !line.starts_with("ntpd-created:: ") && !line.starts_with("ntpd-updated:: ")
        })
        .collect()
}

fn text(g: &Graph, page: PageKey) -> String {
    ntpd_syntax::serialize(&g.page_to_syntax(page).unwrap())
}

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn graph(src: &str) -> (Graph, PageKey) {
    let mut g = Graph::new();
    let (page, e) = edit::create_page(&g, "Test", PageKind::Page).unwrap();
    g.transact(e.ops).unwrap();
    for line in src.lines() {
        let depth = (line.len() - line.trim_start().len()) / 2;
        let content = line.trim_start().strip_prefix("- ").unwrap();
        let mut parent = None;
        for _ in 0..depth {
            let siblings = g.children(page, parent).unwrap();
            parent = Some(*siblings.last().unwrap());
        }
        let index = g.children(page, parent).unwrap().len();
        let op = Op::InsertBlock {
            at: Position {
                page,
                parent,
                index,
            },
            tree: Tree::leaf(g.new_block_key(), content),
        };
        g.transact(vec![op]).unwrap();
    }
    (g, page)
}

fn find(g: &Graph, page: PageKey, content: &str) -> BlockKey {
    fn walk(g: &Graph, ks: &[BlockKey], content: &str) -> Option<BlockKey> {
        ks.iter().find_map(|&k| {
            let b = g.block(k).unwrap();
            if b.content == content {
                Some(k)
            } else {
                walk(g, &b.children, content)
            }
        })
    }
    walk(g, g.children(page, None).unwrap(), content).unwrap()
}

/// Applies the edit, checks the result, then undo → before, redo → after.
#[track_caller]
fn check(
    g: &mut Graph,
    page: PageKey,
    e: impl FnOnce(&Graph) -> ntpd_model::Result<Edit>,
    expected: &str,
) {
    let e = e(g).unwrap();
    let before = snapshot(g);
    g.transact(e.ops).unwrap();
    assert_eq!(outline(&text(g, page)), expected);
    let after = snapshot(g);
    assert!(g.undo().unwrap());
    assert_eq!(snapshot(g), before);
    assert!(g.redo().unwrap());
    assert_eq!(snapshot(g), after);
}

#[test]
fn outliner_commands() {
    let (mut g, p) = graph("- a\n  - a1\n  - a2\n  - a3\n- b");

    let a2 = find(&g, p, "a2");
    check(
        &mut g,
        p,
        |g| edit::outdent(g, a2),
        "- a\n  - a1\n- a2\n  - a3\n- b\n",
    );
    check(
        &mut g,
        p,
        |g| edit::indent(g, a2),
        "- a\n  - a1\n  - a2\n    - a3\n- b\n",
    );
    check(
        &mut g,
        p,
        |g| edit::move_up(g, a2),
        "- a\n  - a2\n    - a3\n  - a1\n- b\n",
    );
    let a = find(&g, p, "a");
    check(
        &mut g,
        p,
        |g| edit::move_down(g, a),
        "- b\n- a\n  - a2\n    - a3\n  - a1\n",
    );
    let b = find(&g, p, "b");
    check(
        &mut g,
        p,
        |g| edit::split(g, b, 0),
        "-\n- b\n- a\n  - a2\n    - a3\n  - a1\n",
    );

    let (mut g, p) = graph("- hello world\n  - child");
    let hw = find(&g, p, "hello world");
    check(
        &mut g,
        p,
        |g| edit::split(g, hw, 5),
        "- hello\n  -  world\n  - child\n",
    );
    let w = find(&g, p, " world");
    assert_eq!(
        edit::join_with_previous(&g, w).unwrap().focus,
        Some((hw, 5))
    );
    check(
        &mut g,
        p,
        |g| edit::join_with_previous(g, w),
        "- hello world\n  - child\n",
    );
}

#[test]
fn join_keeps_children_and_id() {
    let (mut g, p) = graph("- a\n  - a1\n- b\n  - b1");
    let b = find(&g, p, "b");
    let (id, op) = g.ensure_id(b).unwrap();
    g.transact(vec![op.unwrap()]).unwrap();
    check(
        &mut g,
        p,
        |g| edit::join_with_previous(g, b),
        &format!("- a\n  - a1b ^{id}\n    - b1\n"),
    );

    let (mut g, p) = graph("- a\n  - a1\n    - x\n  - a2");
    let a1 = find(&g, p, "a1");
    check(
        &mut g,
        p,
        |g| edit::join_with_previous(g, a1),
        "- aa1\n  - x\n  - a2\n",
    );
}

#[test]
fn delete_nested_selection() {
    let (mut g, p) = graph("- a\n  - a1\n- b");
    let sel = [find(&g, p, "a1"), find(&g, p, "a")];
    check(&mut g, p, |g| edit::delete(g, &sel), "- b\n");
}

#[test]
fn failed_transaction_changes_nothing() {
    let (mut g, p) = graph("- a\n  - a1\n- b");
    let before = snapshot(&g);
    let a = find(&g, p, "a");
    let a1 = find(&g, p, "a1");
    let ops = vec![
        Op::SetContent {
            block: a,
            content: "changed".into(),
        },
        Op::MoveBlock {
            block: a,
            to: Position {
                page: p,
                parent: Some(a1),
                index: 0,
            },
        },
    ];
    assert_eq!(g.transact(ops), Err(Error::Cycle));
    assert_eq!(snapshot(&g), before);

    let bad_props = Op::SetProperties {
        block: a,
        properties: vec![("id".into(), "abc123".into())],
    };
    assert!(matches!(
        g.transact(vec![bad_props]),
        Err(Error::BadPropertyKey(_))
    ));
    let bad_index = Op::MoveBlock {
        block: a,
        to: Position {
            page: p,
            parent: None,
            index: 2,
        },
    };
    assert_eq!(g.transact(vec![bad_index]), Err(Error::BadIndex(2)));
    assert_eq!(snapshot(&g), before);
}

#[test]
fn ops_roundtrip_through_json() {
    let (g, p) = graph("- a");
    let a = find(&g, p, "a");
    let op = Op::MoveBlock {
        block: a,
        to: Position {
            page: p,
            parent: None,
            index: 0,
        },
    };
    let json = serde_json::to_string(&op).unwrap();
    assert_eq!(serde_json::from_str::<Op>(&json).unwrap(), op);
}

#[test]
fn load_edit_save() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Dune.md",
        "- Read it ^k3f9x2\n  status:: reading\n- see [[a/b: c]]\n",
    );
    write(
        root,
        "pages/a/b c.md",
        "---\ntitle: \"a/b: c\"\n---\n-   messy\t\n",
    );
    write(root, "journals/2026-10-30.md", "- ((k3f9x2))\n");
    write(root, "pages/notes.txt", "ignored");

    let (mut g, warnings) = Graph::open(root).unwrap();
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(g.pages().count(), 3);
    let ns = g.page_by_name("A/B: C").unwrap();
    assert_eq!(g.page(ns).unwrap().name, "a/b: c");
    let j = g.page_by_name("2026-10-30").unwrap();
    assert_eq!(g.page(j).unwrap().kind, PageKind::Journal);
    let dune = g
        .block_by_id(&"k3f9x2".to_owned().try_into().unwrap())
        .unwrap();
    assert_eq!(
        g.block(dune).unwrap().properties,
        [("status".into(), "reading".into())]
    );

    // Opening doesn't rewrite non-canonical files.
    assert!(g.save().unwrap().written.is_empty());

    let e = edit::insert_after(&g, dune, "new").unwrap();
    g.transact(e.ops).unwrap();
    let report = g.save().unwrap();
    assert_eq!(report.written, [Path::new("pages/Dune.md")]);
    let saved = std::fs::read_to_string(root.join("pages/Dune.md")).unwrap();
    assert_eq!(
        outline(&saved),
        "- Read it ^k3f9x2\n  status:: reading\n- new\n- see [[a/b: c]]\n"
    );

    // New page gets a file named after it; deleting removes it; undo brings it back.
    let (page, e) = edit::create_page(&g, "Projects/ntpd", PageKind::Page).unwrap();
    g.transact(e.ops).unwrap();
    g.transact(edit::append(&g, page, "x").unwrap().ops)
        .unwrap();
    g.save().unwrap();
    let file = root.join("pages/Projects/ntpd.md");
    let original = std::fs::read_to_string(&file).unwrap();
    assert_eq!(outline(&original), "- x\n");
    assert!(original.contains("ntpd-created:: "));

    g.transact(vec![Op::DeletePage { page }]).unwrap();
    assert!(g.has_unsaved(), "a deleted page's file waits for autosave");
    assert_eq!(
        g.save().unwrap().removed,
        [Path::new("pages/Projects/ntpd.md")]
    );
    assert!(!file.exists());
    assert!(
        !root.join("pages/Projects").exists(),
        "empty folder is removed"
    );
    g.undo().unwrap();
    g.save().unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), original);

    // A page left without blocks has no file.
    let x = g.children(page, None).unwrap()[0];
    g.transact(vec![Op::DeleteBlock { block: x }]).unwrap();
    g.save().unwrap();
    assert!(!file.exists());

    // Reopening sees the same content.
    let (g2, _) = Graph::open(root).unwrap();
    let dune2 = g2.page_by_name("dune").unwrap();
    assert_eq!(text(&g2, dune2), saved);
}

#[test]
fn names_that_files_cant_hold() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (mut g, _) = Graph::open(root).unwrap();
    let new_page = |g: &mut Graph, name: &str| {
        let (page, e) = edit::create_page(g, name, PageKind::Page).unwrap();
        g.transact(e.ops).unwrap();
        g.transact(edit::append(g, page, "x").unwrap().ops).unwrap();
        page
    };
    new_page(&mut g, "What Why");
    let q = new_page(&mut g, "What? Why");
    let v = new_page(&mut g, "v1.0");
    let mut written = g.save().unwrap().written;
    written.sort();
    assert_eq!(
        written,
        [
            Path::new("pages/What Why 2.md"),
            Path::new("pages/What Why.md"),
            Path::new("pages/v1.0.md")
        ]
    );
    assert_eq!(g.file_path(q).unwrap(), Path::new("pages/What Why 2.md"));
    assert_eq!(
        outline(&std::fs::read_to_string(root.join("pages/What Why 2.md")).unwrap()),
        "---\ntitle: What? Why\n---\n- x\n"
    );
    assert_eq!(
        outline(&std::fs::read_to_string(root.join("pages/v1.0.md")).unwrap()),
        "- x\n"
    );

    // `title:` is the name, not a frontmatter entry; setting it directly is refused.
    let (g2, warnings) = Graph::open(root).unwrap();
    assert!(warnings.is_empty(), "{warnings:?}");
    let q2 = g2.page_by_name("What? Why").unwrap();
    assert_eq!(g2.page(q2).unwrap().frontmatter, None);
    let mut fm = ntpd_syntax::Mapping::new();
    fm.insert("title".into(), "x".into());
    let op = Op::SetFrontmatter {
        page: v,
        frontmatter: Some(ntpd_model::Frontmatter::Map(fm)),
    };
    assert!(matches!(
        g.transact(vec![op]),
        Err(Error::BadPropertyKey(_))
    ));
}

#[test]
fn load_conflicts() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "pages/x.md", "- a ^abc123\n");
    write(dir.path(), "journals/X.md", "- b ^abc123\n");
    let (g, warnings) = Graph::open(dir.path()).unwrap();
    assert_eq!(g.pages().count(), 1);
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].message.contains("taken"), "{warnings:?}");
}

// --- random editing sessions ---

#[derive(Clone, Debug)]
enum Cmd {
    Append(String),
    InsertAfter(usize),
    Split(usize, usize),
    Indent(usize),
    Outdent(usize),
    Up(usize),
    Down(usize),
    Join(usize),
    Delete(usize),
    SetId(usize),
    Text(usize, String),
}

fn cmd() -> impl Strategy<Value = Cmd> {
    let n = 0..64usize;
    prop_oneof![
        "[a-zé]{0,4}".prop_map(Cmd::Append),
        n.clone().prop_map(Cmd::InsertAfter),
        (n.clone(), 0..6usize).prop_map(|(b, at)| Cmd::Split(b, at)),
        n.clone().prop_map(Cmd::Indent),
        n.clone().prop_map(Cmd::Outdent),
        n.clone().prop_map(Cmd::Up),
        n.clone().prop_map(Cmd::Down),
        n.clone().prop_map(Cmd::Join),
        n.clone().prop_map(Cmd::Delete),
        n.clone().prop_map(Cmd::SetId),
        (n, "[a-z\\- ]{0,6}").prop_map(|(b, s)| Cmd::Text(b, s)),
    ]
}

fn all_blocks(g: &Graph, page: PageKey) -> Vec<BlockKey> {
    fn walk(g: &Graph, ks: &[BlockKey], out: &mut Vec<BlockKey>) {
        for &k in ks {
            out.push(k);
            walk(g, &g.block(k).unwrap().children, out);
        }
    }
    let mut out = vec![];
    walk(g, g.children(page, None).unwrap(), &mut out);
    out
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(500))]

    #[test]
    fn undo_redo_any_session(cmds in prop::collection::vec(cmd(), 1..30)) {
        let (mut g, p) = graph("- a\n  - b\n- c");
        let mut states = vec![snapshot(&g)];
        for c in cmds {
            let blocks = all_blocks(&g, p);
            let pick = |i: usize| blocks.get(i % blocks.len().max(1)).copied();
            let ops = match (c, pick(0)) {
                (Cmd::Append(s), _) => edit::append(&g, p, &s).unwrap().ops,
                (_, None) => continue,
                (Cmd::InsertAfter(i), _) => edit::insert_after(&g, pick(i).unwrap(), "n").unwrap().ops,
                (Cmd::Split(i, at), _) => {
                    let b = pick(i).unwrap();
                    let content = &g.block(b).unwrap().content;
                    let at = content.char_indices().map(|(i, _)| i).chain([content.len()]).nth(at).unwrap_or(0);
                    edit::split(&g, b, at).unwrap().ops
                }
                (Cmd::Indent(i), _) => edit::indent(&g, pick(i).unwrap()).unwrap().ops,
                (Cmd::Outdent(i), _) => edit::outdent(&g, pick(i).unwrap()).unwrap().ops,
                (Cmd::Up(i), _) => edit::move_up(&g, pick(i).unwrap()).unwrap().ops,
                (Cmd::Down(i), _) => edit::move_down(&g, pick(i).unwrap()).unwrap().ops,
                (Cmd::Join(i), _) => edit::join_with_previous(&g, pick(i).unwrap()).unwrap().ops,
                (Cmd::Delete(i), _) => edit::delete(&g, &[pick(i).unwrap()]).unwrap().ops,
                (Cmd::SetId(i), _) => g.ensure_id(pick(i).unwrap()).unwrap().1.into_iter().collect(),
                (Cmd::Text(i, s), _) => vec![Op::SetContent { block: pick(i).unwrap(), content: s }],
            };
            if ops.is_empty() {
                continue;
            }
            g.transact(ops).unwrap();
            states.push(snapshot(&g));

            // The page always survives a save/parse round trip.
            let t = text(&g, p);
            let reparsed = ntpd_syntax::parse(&t);
            prop_assert!(reparsed.warnings.is_empty());
            prop_assert_eq!(&reparsed.page, &g.page_to_syntax(p).unwrap());
        }
        for s in states.iter().rev().skip(1) {
            prop_assert!(g.undo().unwrap());
            prop_assert_eq!(&snapshot(&g), s);
        }
        for s in states.iter().skip(1) {
            prop_assert!(g.redo().unwrap());
            prop_assert_eq!(&snapshot(&g), s);
        }
    }
}

#[test]
fn external_changes() {
    use ntpd_model::Reload;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/a.md", "- one ^abc123\n");
    let (mut g, _) = Graph::open(root).unwrap();
    let a = g.page_by_name("a").unwrap();
    let rel = Path::new("pages/a.md");
    g.take_changes();

    // Our own write is recognized.
    g.transact(edit::append(&g, a, "two").unwrap().ops).unwrap();
    g.save().unwrap();
    assert_eq!(g.reload_file(rel).unwrap().0, Reload::Unchanged);

    // An external edit replaces the page (ids of the page itself stay valid), is undoable,
    // and isn't saved back.
    write(root, "pages/a.md", "- one edited ^abc123\n  - child\n");
    g.take_changes();
    assert_eq!(g.reload_file(rel).unwrap().0, Reload::Updated(a));
    assert_eq!(text(&g, a), "- one edited ^abc123\n  - child\n");
    assert_eq!(g.take_changes().pages, [a]);
    assert_eq!(g.dirty_pages().count(), 0);
    g.undo().unwrap();
    assert_eq!(outline(&text(&g, a)), "- one ^abc123\n- two\n");
    g.redo().unwrap();

    // Unsaved changes win over the file.
    g.transact(edit::append(&g, a, "mine").unwrap().ops)
        .unwrap();
    write(root, "pages/a.md", "- theirs\n");
    assert_eq!(g.reload_file(rel).unwrap().0, Reload::Conflict(a));
    g.save().unwrap();

    // New and deleted files.
    write(root, "pages/Projects/b.md", "- b\n");
    let (r, _) = g.reload_file(Path::new("pages/Projects/b.md")).unwrap();
    let Reload::Updated(b) = r else {
        panic!("{r:?}")
    };
    assert_eq!(g.page(b).unwrap().name, "Projects/b");
    std::fs::remove_file(root.join("pages/Projects/b.md")).unwrap();
    assert_eq!(
        g.reload_file(Path::new("pages/Projects/b.md")).unwrap().0,
        Reload::Removed
    );
    assert_eq!(g.page_by_name("projects/b"), None);
    assert_eq!(g.take_changes().removed, ["projects/b"]);

    // A page we deleted isn't brought back by an event about its file before the save.
    write(root, "pages/c.md", "- c\n");
    let (Reload::Updated(c), _) = g.reload_file(Path::new("pages/c.md")).unwrap() else {
        panic!()
    };
    g.transact(vec![Op::DeletePage { page: c }]).unwrap();
    assert_eq!(
        g.reload_file(Path::new("pages/c.md")).unwrap().0,
        Reload::Unchanged
    );
    assert_eq!(g.page_by_name("c"), None);
    g.save().unwrap();
    assert!(!root.join("pages/c.md").exists());

    // A page we emptied (and whose file we removed) isn't deleted by the watcher event.
    for k in g.children(a, None).unwrap().to_vec() {
        g.transact(vec![Op::DeleteBlock { block: k }]).unwrap();
    }
    g.save().unwrap();
    assert_eq!(g.reload_file(rel).unwrap().0, Reload::Unchanged);
    assert!(g.page(a).is_some());

    assert_eq!(
        g.reload_file(Path::new(".ntpd/config.toml")).unwrap().0,
        Reload::Ignored
    );
}

#[test]
fn rename_moves_file() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/old.md", "- x\n");
    write(root, "pages/other.md", "- y\n");
    let (mut g, _) = Graph::open(root).unwrap();
    let p = g.page_by_name("old").unwrap();
    let rename = |name: &str| Op::RenamePage {
        page: p,
        name: name.into(),
    };
    assert_eq!(
        g.transact(vec![rename("Other")]),
        Err(Error::NameTaken("Other".into()))
    );

    g.transact(vec![rename("Projects/New?")]).unwrap();
    assert_eq!(g.page_by_name("old"), None);
    assert_eq!(g.page_by_name("projects/new?"), Some(p));
    g.save().unwrap();
    assert!(!root.join("pages/old.md").exists());
    assert_eq!(
        std::fs::read_to_string(root.join("pages/Projects/New.md")).unwrap(),
        "---\ntitle: Projects/New?\n---\n- x\n"
    );

    g.undo().unwrap();
    g.save().unwrap();
    assert!(!root.join("pages/Projects").exists());
    assert_eq!(
        std::fs::read_to_string(root.join("pages/old.md")).unwrap(),
        "- x\n"
    );
}

#[test]
fn grouped_typing_is_one_undo_step() {
    let (mut g, p) = graph("- a");
    let a = find(&g, p, "a");
    for (i, s) in ["ab", "abc", "abcd"].into_iter().enumerate() {
        let group = if i < 3 { Some(a.0) } else { None };
        g.transact_grouped(
            vec![Op::SetContent {
                block: a,
                content: s.into(),
            }],
            group,
        )
        .unwrap();
    }
    g.transact(vec![Op::SetContent {
        block: a,
        content: "other".into(),
    }])
    .unwrap();
    g.undo().unwrap();
    assert_eq!(g.block(a).unwrap().content, "abcd");
    g.undo().unwrap();
    assert_eq!(g.block(a).unwrap().content, "a");
    g.redo().unwrap();
    assert_eq!(g.block(a).unwrap().content, "abcd");
}

#[test]
fn undone_rename_overwrites_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/old.md", "- x\n");
    let (mut g, _) = Graph::open(root).unwrap();
    let p = g.page_by_name("old").unwrap();
    g.transact(vec![Op::RenamePage {
        page: p,
        name: "new".into(),
    }])
    .unwrap();
    g.undo().unwrap();
    let report = g.save().unwrap();
    assert_eq!(report.written, [Path::new("pages/old.md")]);
    assert!(report.removed.is_empty(), "{report:?}");
}

#[test]
fn drag_and_drop() {
    use edit::Placement::*;
    let (mut g, p) = graph("- a\n  - a1\n- b\n- c");
    let (a, a1, b, c) = (
        find(&g, p, "a"),
        find(&g, p, "a1"),
        find(&g, p, "b"),
        find(&g, p, "c"),
    );
    check(
        &mut g,
        p,
        |g| edit::move_to(g, a, c, After),
        "- b\n- c\n- a\n  - a1\n",
    );
    check(
        &mut g,
        p,
        |g| edit::move_to(g, c, b, Before),
        "- c\n- b\n- a\n  - a1\n",
    );
    check(
        &mut g,
        p,
        |g| edit::move_to(g, b, a, FirstChild),
        "- c\n- a\n  - b\n  - a1\n",
    );
    check(
        &mut g,
        p,
        |g| edit::move_to(g, b, a, LastChild),
        "- c\n- a\n  - a1\n  - b\n",
    );
    check(
        &mut g,
        p,
        |g| edit::move_to(g, a1, c, After),
        "- c\n- a1\n- a\n  - b\n",
    );
    assert!(edit::move_to(&g, a, a, Before).unwrap().ops.is_empty());
    assert!(
        edit::move_to(&g, c, a1, Before).unwrap().ops.is_empty(),
        "already there"
    );
    let into_own_child = edit::move_to(&g, a, b, FirstChild).unwrap();
    assert_eq!(g.transact(into_own_child.ops), Err(Error::Cycle));
}
