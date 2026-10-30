use ntpd_api::{AUTOSAVE_DELAY, Core, EditCmd, Focus, PageKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn read(root: &Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).unwrap()
}

#[test]
fn journal_typing_and_autosave() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (mut core, _) = Core::open(root).unwrap();
    assert_eq!(read(root, ".ntpd/.gitignore"), "cache.db*\n");

    let day = core.journal_name(Some("2026-10-30")).unwrap();
    assert!(!core.page(&day).unwrap().exists);
    let t0 = Instant::now();
    let out = core
        .run_at(
            EditCmd::Append {
                page: day.clone(),
                content: "привет 👋".into(),
            },
            t0,
        )
        .unwrap();
    let block = out.focus.unwrap().block;
    // UTF-16 offsets: "привет 👋" is 9 units (the emoji takes two).
    assert_eq!(out.focus, Some(Focus { block, offset: 9 }));
    assert_eq!(out.changed, std::slice::from_ref(&day));
    assert_eq!(core.page(&day).unwrap().kind, PageKind::Journal);

    // Typing within a few seconds is one undo step.
    for (i, text) in ["привет 👋 м", "привет 👋 ми", "привет 👋 мир"]
        .into_iter()
        .enumerate()
    {
        let at = t0 + Duration::from_millis(500 * i as u64);
        core.run_at(
            EditCmd::SetContent {
                block,
                content: text.into(),
            },
            at,
        )
        .unwrap();
    }
    let out = core
        .run_at(EditCmd::Split { block, at: 9 }, t0 + Duration::from_secs(2))
        .unwrap();
    let second = out.focus.unwrap().block;
    assert_eq!(
        out.focus,
        Some(Focus {
            block: second,
            offset: 0
        })
    );
    core.undo().unwrap();
    core.undo().unwrap();
    assert_eq!(core.page(&day).unwrap().blocks[0].content, "привет 👋");

    // Autosave waits for the delay after the first unsaved change.
    assert!(core.has_unsaved());
    assert!(core.tick(Instant::now()).unwrap().is_none());
    let report = core.tick(Instant::now() + AUTOSAVE_DELAY).unwrap().unwrap();
    assert_eq!(report.written, [PathBuf::from("journals/2026-10-30.md")]);
    assert_eq!(read(root, "journals/2026-10-30.md"), "- привет 👋\n");
    assert!(!core.has_unsaved());
}

#[test]
fn rename_rewrites_references() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/Dune.md", "- book about [[dune]] itself\n");
    write(
        root,
        "pages/notes.md",
        "- read [[Dune]] #dune\n  rel:: [[Dune]]\n- unrelated\n",
    );
    let (mut core, _) = Core::open(root).unwrap();

    assert_eq!(
        core.backlinks("dune").unwrap().len(),
        1,
        "own references aren't backlinks"
    );
    let out = core
        .run(EditCmd::RenamePage {
            from: "dune".into(),
            to: "Dune Messiah".into(),
        })
        .unwrap();
    assert_eq!(out.removed, ["dune"]);
    core.save().unwrap();
    assert!(!root.join("pages/Dune.md").exists());
    assert_eq!(
        read(root, "pages/Dune Messiah.md"),
        "- book about [[Dune Messiah]] itself\n"
    );
    assert_eq!(
        read(root, "pages/notes.md"),
        "- read [[Dune Messiah]] #[[Dune Messiah]]\n  rel:: [[Dune Messiah]]\n- unrelated\n"
    );
    assert_eq!(core.backlinks("dune messiah").unwrap()[0].page, "notes");

    core.undo().unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/notes.md"),
        "- read [[Dune]] #dune\n  rel:: [[Dune]]\n- unrelated\n"
    );
    assert!(root.join("pages/Dune.md").exists());
}

#[test]
fn search_and_block_refs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/a.md", "- первый блок\n- второй\n");
    let (mut core, _) = Core::open(root).unwrap();
    let hit = &core.search("перв", 10).unwrap()[0];
    assert_eq!(hit.page, "a");
    let block = hit.block;

    let id = core
        .run(EditCmd::RefBlock { block })
        .unwrap()
        .block_id
        .unwrap();
    core.run(EditCmd::Append {
        page: "b".into(),
        content: format!("см. (({id}))"),
    })
    .unwrap();
    let (page, view) = core.block_by_id(&id).unwrap().unwrap();
    assert_eq!((page.as_str(), view.content.as_str()), ("a", "первый блок"));
    let refs = core.block_backlinks(&id).unwrap();
    assert_eq!(refs[0].page, "b");
    // Asking again doesn't change anything.
    assert_eq!(
        core.run(EditCmd::RefBlock { block }).unwrap().block_id,
        Some(id)
    );
}

#[test]
fn edit_commands_serialize_for_the_ui() {
    let cmd: EditCmd = serde_json::from_str(r#"{"cmd":"split","block":7,"at":3}"#).unwrap();
    assert!(matches!(cmd, EditCmd::Split { at: 3, .. }));
}

#[test]
fn watcher_picks_up_external_edits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_owned();
    write(&root, "pages/a.md", "- one\n");
    let (core, _) = Core::open(&root).unwrap();
    let core = std::sync::Arc::new(std::sync::Mutex::new(core));
    let (tx, rx) = std::sync::mpsc::channel();
    let c = core.clone();
    let _w = ntpd_api::watch(&root, move |paths| {
        let r = c.lock().unwrap().files_changed(&paths).unwrap();
        let _ = tx.send(r.changed);
    })
    .unwrap();

    // Our own save is not reported as a change.
    {
        let mut c = core.lock().unwrap();
        c.run(EditCmd::Append {
            page: "a".into(),
            content: "two".into(),
        })
        .unwrap();
        c.save().unwrap();
    }
    std::thread::sleep(Duration::from_millis(800));
    let own: Vec<_> = rx.try_iter().flatten().collect();
    assert!(own.is_empty(), "{own:?}");

    write(&root, "pages/a.md", "- edited elsewhere\n");
    let changed = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("watcher event");
    assert_eq!(changed, ["a"]);
    assert_eq!(
        core.lock().unwrap().page("a").unwrap().blocks[0].content,
        "edited elsewhere"
    );
}

#[test]
fn batch_is_one_undo_step() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "pages/p.md", "- a\n- b\n- c\n");
    let (mut core, _) = Core::open(dir.path()).unwrap();
    let keys: Vec<_> = core
        .page("p")
        .unwrap()
        .blocks
        .iter()
        .map(|b| b.key)
        .collect();
    // Indent b and c (top-down): both go under a.
    let cmds = vec![
        EditCmd::Indent { block: keys[1] },
        EditCmd::Indent { block: keys[2] },
    ];
    core.run(EditCmd::Batch { cmds }).unwrap();
    let page = core.page("p").unwrap();
    assert_eq!(page.blocks.len(), 1);
    assert_eq!(page.blocks[0].children.len(), 2);
    core.undo().unwrap();
    assert_eq!(core.page("p").unwrap().blocks.len(), 3);

    let out = core
        .run(EditCmd::InsertBefore {
            block: keys[0],
            content: "first".into(),
        })
        .unwrap();
    let page = core.page("p").unwrap();
    assert_eq!(page.blocks[0].content, "first");
    assert_eq!(out.focus.unwrap().block, page.blocks[0].key);
}

#[test]
fn objects_follow_type_pages() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nproperties:\n  rating: number\n---\n",
    );
    write(
        root,
        "pages/Dune.md",
        "---\ntags: [Book]\nyear: 1965\n---\n- read #Book\n- plain #idea\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let page = core.page("Dune").unwrap();
    assert_eq!(page.types, ["Book"]);
    assert_eq!(
        page.properties,
        [
            ("tags".to_owned(), "Book".to_owned()),
            ("year".to_owned(), "1965".to_owned())
        ]
    );
    assert_eq!(page.blocks[0].types, ["Book"]);
    assert!(page.blocks[1].types.is_empty());
    assert_eq!(
        core.schema().get("book").unwrap().properties[0].key,
        "rating"
    );

    // Making `idea` a type turns tagged blocks into objects right away.
    core.run(EditCmd::CreatePage {
        name: "idea".into(),
    })
    .unwrap();
    core.run(EditCmd::SetFrontmatter {
        page: "idea".into(),
        frontmatter: "kind: type".into(),
    })
    .unwrap();
    assert_eq!(core.page("Dune").unwrap().blocks[1].types, ["idea"]);

    let set = |key: &str, value: Option<&str>| EditCmd::SetPageProperty {
        page: "Dune".into(),
        key: key.into(),
        value: value.map(str::to_owned),
    };
    core.run(set("year", Some("1966"))).unwrap();
    core.run(set("tags", Some("Book, idea"))).unwrap();
    core.run(set("author", None)).unwrap();
    assert_eq!(core.page("Dune").unwrap().types, ["Book", "idea"]);
    core.save().unwrap();
    assert!(
        read(root, "pages/Dune.md").starts_with("---\ntags:\n- Book\n- idea\nyear: 1966\n---\n"),
        "{}",
        read(root, "pages/Dune.md")
    );
    // A new page gets created with its frontmatter.
    core.run(EditCmd::SetPageProperty {
        page: "Solaris".into(),
        key: "tags".into(),
        value: Some("Book".into()),
    })
    .unwrap();
    assert_eq!(core.page("Solaris").unwrap().types, ["Book"]);
}

#[test]
fn query_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nproperties:\n  rating: number\n---\n",
    );
    write(
        root,
        "pages/Dune.md",
        "- Dune #Book\n  rating:: 5\n- Solaris #Book\n  rating:: 4\n",
    );
    write(
        root,
        "pages/Reading.md",
        "-\n  ```query view=table\n  return objects(\"Book\"):sort(\"rating\")\n  ```\n- ```query\n  return nope(\n  ```\n",
    );
    let (core, _) = Core::open(root).unwrap();
    let page = core.page("Reading").unwrap();
    let v = core.query(page.blocks[0].key).unwrap();
    assert_eq!(v.view.as_deref(), Some("table"));
    let ntpd_api::QueryResult::Items { items } = v.result else {
        panic!("{:?}", v.result)
    };
    let names: Vec<&str> = items.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(names, ["Solaris #Book", "Dune #Book"]);
    assert_eq!(items[0].properties, [("rating".to_owned(), "4".to_owned())]);
    let bad = core.query(page.blocks[1].key).unwrap();
    assert!(
        matches!(bad.result, ntpd_api::QueryResult::Error { .. }),
        "{:?}",
        bad.result
    );
}

#[test]
fn transforms_preview_then_apply_as_one_step() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/Book.md", "---\nkind: type\n---\n");
    write(
        root,
        "pages/Shelf.md",
        "- Dune #Book\n- Solaris #Book\n  rating:: 3\n",
    );
    write(
        root,
        "pages/Tools.md",
        "- ```transform\n  for b in objects(\"Book\") do\n    set(b, \"rating\", (b.rating or 0) + 1)\n  end\n  append(\"Log\", \"bumped\")\n  return \"ok\"\n  ```\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let tool = core.page("Tools").unwrap().blocks[0].key;
    let p = core.preview_transform(tool).unwrap();
    assert_eq!(p.error, None);
    assert_eq!(p.message, "ok");
    let summary: Vec<(String, String, String)> = p
        .changes
        .iter()
        .map(|c| (c.kind.to_owned(), c.before.clone(), c.after.clone()))
        .collect();
    assert_eq!(
        summary,
        [
            (
                "edit".into(),
                "Dune #Book".into(),
                "Dune #Book\nrating:: 1".into()
            ),
            (
                "edit".into(),
                "Solaris #Book\nrating:: 3".into(),
                "Solaris #Book\nrating:: 4".into()
            ),
            ("add".into(), "".into(), "bumped".into()),
        ]
    );
    // Nothing changed yet.
    assert_eq!(core.page("Shelf").unwrap().blocks[1].properties[0].1, "3");

    assert!(core.apply_transform(tool, "stale").is_err());
    core.apply_transform(tool, &p.token).unwrap();
    let shelf = core.page("Shelf").unwrap();
    assert_eq!(
        shelf.blocks[0].properties,
        [("rating".to_owned(), "1".to_owned())]
    );
    assert_eq!(shelf.blocks[1].properties[0].1, "4");
    assert_eq!(core.page("Log").unwrap().blocks[0].content, "bumped");
    // The preview of the new state differs, so the old token no longer applies.
    assert!(core.apply_transform(tool, &p.token).is_err());

    core.undo().unwrap();
    let shelf = core.page("Shelf").unwrap();
    assert!(
        shelf.blocks[0].properties.is_empty(),
        "one undo reverts the whole transformation"
    );
    assert_eq!(shelf.blocks[1].properties[0].1, "3");

    let broken = core.page("Tools").unwrap().blocks[0].key;
    core.run(EditCmd::SetContent {
        block: broken,
        content: "```transform\nset(1, 2)\n```".into(),
    })
    .unwrap();
    assert!(core.preview_transform(broken).unwrap().error.is_some());
}
