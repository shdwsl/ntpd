use ntpd_api::{AUTOSAVE_DELAY, Core, EditCmd, Focus, PageKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn read(root: &Path, rel: &str) -> String {
    let text = std::fs::read_to_string(root.join(rel)).unwrap();
    if rel.ends_with(".md") {
        outline(&text)
    } else {
        text
    }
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

    // A deleted page's file goes with autosave too.
    core.run(EditCmd::DeletePage { name: day.clone() }).unwrap();
    assert!(core.has_unsaved());
    let report = core.tick(Instant::now() + AUTOSAVE_DELAY).unwrap().unwrap();
    assert_eq!(report.removed, [PathBuf::from("journals/2026-10-30.md")]);
    assert!(!root.join("journals/2026-10-30.md").exists());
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
    // Every tag is a type (Logseq): `idea` has no type page, so nothing declared.
    assert_eq!(page.blocks[1].types, ["idea"]);
    assert!(core.schema().get("idea").is_none());
    assert_eq!(
        core.schema().get("book").unwrap().properties[0].key,
        "rating"
    );

    // A type page for `idea` gives its objects what it declares right away.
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
fn block_times_survive_reload_and_sort_in_lua_views() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Tasks.md",
        "- TODO legacy\n- TODO older\n  ntpd-created:: 2020-01-01T12:00:00.000000Z\n",
    );
    write(
        root,
        "pages/ByDate.md",
        r#"---
kind: view
---
- ```lua
  return function(q)
    local open = q:where{ category = { ne = "done" } }:sort("-created")
    return ui.stack(open:map(function(t) return ui.text(t.name) end))
  end
  ```
"#,
    );
    let (mut core, _) = Core::open(root).unwrap();
    let old = core.page("Tasks").unwrap().blocks;
    assert_eq!(old[0].created, None);
    assert_eq!(old[0].updated, None);
    assert_eq!(old[1].updated, old[1].created);
    core.run(EditCmd::AddText {
        page: "Tasks".into(),
        under: None,
        text: "- TODO new\n  - child".into(),
    })
    .unwrap();
    let new = core.page("Tasks").unwrap().blocks.pop().unwrap();
    let created = new.created.clone().unwrap();
    assert!(created.parse::<jiff::Timestamp>().is_ok());
    assert_eq!(new.created, new.updated);
    assert_eq!(new.children[0].created, new.created);
    assert!(new.properties.is_empty());

    core.run(EditCmd::SetContent {
        block: old[0].key,
        content: "TODO edited".into(),
    })
    .unwrap();
    core.run(EditCmd::SetProperty {
        block: old[1].key,
        key: "priority".into(),
        value: Some("high".into()),
    })
    .unwrap();
    let edited = core.page("Tasks").unwrap().blocks;
    assert_eq!(edited[0].created, None);
    assert!(edited[0].updated.is_some());
    assert_eq!(edited[1].created, old[1].created);
    assert!(edited[1].updated > old[1].updated);
    core.undo().unwrap();
    assert_eq!(
        core.page("Tasks").unwrap().blocks[1].updated,
        old[1].updated
    );
    core.redo().unwrap();
    core.save().unwrap();
    let raw = std::fs::read_to_string(root.join("pages/Tasks.md")).unwrap();
    assert_eq!(raw.matches("ntpd-created:: ").count(), 3);
    assert_eq!(raw.matches("ntpd-updated:: ").count(), 2);
    drop(core);

    let (mut core, _) = Core::open(root).unwrap();
    let blocks = core.page("Tasks").unwrap().blocks;
    for (after, before) in blocks.iter().zip(&edited) {
        assert_eq!(after.created, before.created);
        assert_eq!(after.updated, before.updated);
        assert_eq!(after.properties, before.properties);
    }
    core.run(EditCmd::SetContent {
        block: blocks[2].key,
        content: "TODO new   ".into(),
    })
    .unwrap();
    assert_eq!(core.page("Tasks").unwrap().blocks[2].updated, new.updated);
    let custom = core
        .query_source("return tasks()", Some("ByDate".into()))
        .custom
        .unwrap();
    assert_eq!(custom.error, None);
    let names = custom.nodes[0]["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["props"]["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(names, ["new", "older", "edited"]);
    let result = core.run_query(
        r#"return tasks():where{ created = { after = "2020-01-01" } }:sort("-updated")"#,
        None,
    );
    let ntpd_api::QueryResult::Items { items } = result else {
        panic!("{result:?}")
    };
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].created, new.created);
    assert_eq!(items[0].updated, new.updated);
    assert!(items[0].properties.is_empty());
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

#[test]
fn lua_views_draw_cards_and_collections() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nviews:\n  card: BookCard\n---\n",
    );
    write(
        root,
        "pages/BookCard.md",
        "---\nkind: view\n---\n- ```lua\n  return function(b)\n    return ui.card{ ui.title(b.name), ui.button{ label = \"+\", on_click = function() set(b, \"rating\", (b.rating or 0) + 1) end } }\n  end\n  ```\n- ```css\n  .x { color: red; background: url(http://evil) }\n  ```\n",
    );
    write(
        root,
        "pages/Count.md",
        "---\nkind: view\n---\n- ```lua\n  return function(q) return ui.text(#q .. \" books\") end\n  ```\n",
    );
    write(root, "pages/Shelf.md", "- Dune #Book\n");
    write(
        root,
        "pages/Q.md",
        "- ```query view=Count\n  return objects(\"Book\")\n  ```\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let q = core.page("Q").unwrap().blocks[0].key;
    let v = core.query(q).unwrap();
    let custom = v.custom.expect("custom view");
    assert_eq!(custom.error, None);
    assert_eq!(custom.nodes[0]["props"]["text"], "1 books");
    let ntpd_api::QueryResult::Items { items } = v.result else {
        panic!()
    };
    let card = items[0].card.clone().expect("card view");
    assert_eq!(card.error, None);
    assert_eq!(card.node["children"][0]["props"]["text"], "Dune #Book");
    assert!(
        card.css.contains("color: red") && !card.css.contains("url"),
        "{}",
        card.css
    );

    core.view_event(
        ntpd_api::ViewTarget::Card {
            item: card.item,
            view: card.view.clone(),
        },
        0,
        serde_json::Value::Null,
    )
    .unwrap();
    assert_eq!(
        core.page("Shelf").unwrap().blocks[0].properties,
        [("rating".to_owned(), "1".to_owned())]
    );
    core.undo().unwrap();
    assert!(core.page("Shelf").unwrap().blocks[0].properties.is_empty());
}

#[test]
fn git_sync_merges_and_conflicts_are_resolved_in_one_step() {
    use ntpd_api::git;
    use std::sync::Mutex;
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("remote.git");
    std::fs::create_dir_all(&remote).unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "--bare", "-q"])
            .arg(&remote)
            .status()
            .unwrap()
            .success()
    );
    let url = remote.to_str().unwrap().to_owned();

    let a_root = tmp.path().join("a");
    write(&a_root, "pages/Plan.md", "- x ^abc123\n  - child\n- y\n");
    let (mut a, _) = Core::open(&a_root).unwrap();
    assert!(!a.git_status().unwrap().repo);
    a.git_init().unwrap();
    a.git_set_remote(Some(&url)).unwrap();
    let mut cfg = a.git_status().unwrap().config;
    cfg.mode = ntpd_api::git::Mode::Auto;
    a.git_set_config(&cfg).unwrap();
    let a = Mutex::new(Some(a));
    let r = git::sync(&a).unwrap();
    assert!(r.committed && r.pushed);

    let b_root = tmp.path().join("b");
    git::clone(&url, &b_root).unwrap();
    let (b, _) = Core::open(&b_root).unwrap();
    let b = Mutex::new(Some(b));

    // The same block edited on both devices.
    let edit = |m: &Mutex<Option<Core>>, text: &str| {
        let mut g = m.lock().unwrap();
        let c = g.as_mut().unwrap();
        let key = c.page("Plan").unwrap().blocks[0].key;
        c.run(EditCmd::SetContent {
            block: key,
            content: text.into(),
        })
        .unwrap();
    };
    edit(&a, "x from laptop");
    edit(&b, "x from phone");
    git::sync(&a).unwrap();
    let r = git::sync(&b).unwrap();
    assert_eq!(r.merge.conflicts, vec!["pages/Plan.md".to_owned()]);
    assert_eq!(r.changed, vec!["Plan".to_owned()]);

    let mut g = b.lock().unwrap();
    let c = g.as_mut().unwrap();
    let st = c.git_status().unwrap();
    assert_eq!(st.conflicts.len(), 1);
    assert!(st.files.is_empty(), "the merge is committed");
    let page = c.page("Plan").unwrap();
    let theirs = &page.blocks[1];
    assert_eq!(theirs.content, "x from laptop");
    assert_eq!(theirs.id, None, "the id stays with our copy");
    c.run(EditCmd::ResolveConflict { block: theirs.key })
        .unwrap();
    let page = c.page("Plan").unwrap();
    assert_eq!(page.blocks.len(), 2);
    assert_eq!(page.blocks[0].content, "x from laptop");
    assert_eq!(
        page.blocks[0].id.as_ref().map(|i| i.as_str()),
        Some("abc123")
    );
    assert!(page.blocks[0].properties.is_empty());
    assert!(c.git_status().unwrap().conflicts.is_empty());
    // One undo brings the conflict back.
    c.undo().unwrap();
    assert_eq!(c.page("Plan").unwrap().blocks.len(), 3);
}

#[test]
fn pasted_markdown_keeps_its_structure() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/P.md", "- \n");
    let (mut core, _) = Core::open(root).unwrap();
    let block = core.page("P").unwrap().blocks[0].key;
    core.run(EditCmd::Paste {
        block,
        at: 0,
        end: None,
        text: "# Doc\n\nIntro.\n\n```\na\n\nb\n```\n\n- [ ] x\n".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/P.md"),
        "- # Doc\n  - Intro.\n  -\n    ```\n    a\n\n    b\n    ```\n  - TODO x\n"
    );
    core.undo().unwrap();

    // In the middle of a text: a heading doesn't go on after it, and the tail stays out of the
    // code. A frontmatter has no page to go to, it stays as code.
    write(root, "pages/Q.md", "- before after\n");
    let (mut core, _) = Core::open(root).unwrap();
    let block = core.page("Q").unwrap().blocks[0].key;
    core.run(EditCmd::Paste {
        block,
        at: 7,
        end: None,
        text: "# H\n\n```\ncode\n```".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/Q.md"),
        "- before\n- # H\n  -\n    ```\n    code\n    ```\n- after\n"
    );
    core.run(EditCmd::AddText {
        page: "Q".into(),
        under: None,
        text: "---\na: 1\n---\n- x\n".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert!(read(root, "pages/Q.md").ends_with("-\n  ```yaml\n  a: 1\n  ```\n- x\n"));
}

#[test]
fn text_added_to_a_page_or_block() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/P.md", "- a\n  - b\n");
    let (mut core, _) = Core::open(root).unwrap();
    let a = core.page("P").unwrap().blocks[0].key;
    core.run(EditCmd::AddText {
        page: "P".into(),
        under: Some(a),
        text: "- c\n  - d\n- e".into(),
    })
    .unwrap();
    core.run(EditCmd::AddText {
        page: "P".into(),
        under: None,
        text: "- f".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/P.md"),
        "- a\n  - b\n  - c\n    - d\n  - e\n- f\n"
    );
    core.undo().unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/P.md"),
        "- a\n  - b\n  - c\n    - d\n  - e\n"
    );

    // A new page takes the frontmatter.
    core.run(EditCmd::AddText {
        page: "New".into(),
        under: None,
        text: "---\ntags: [x]\n---\n# H\ntext\n".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/New.md"),
        "---\ntags:\n- x\n---\n- # H\n  - text\n"
    );
}

#[test]
fn pasted_outline_becomes_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/P.md", "- start  end\n");
    let (mut core, _) = Core::open(root).unwrap();
    let block = core.page("P").unwrap().blocks[0].key;
    // Caret after "start ": an outline with a nested item, `*` bullets and tabs.
    let out = core
        .run(EditCmd::Paste {
            block,
            at: 6,
            end: None,
            text: "* one\n\t* one.a\n* two\n".into(),
        })
        .unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/P.md"),
        "- start one\n  - one.a\n- two end\n"
    );
    let last = core.page("P").unwrap().blocks[1].key;
    assert_eq!(
        out.focus,
        Some(Focus {
            block: last,
            offset: 3
        })
    );
    core.undo().unwrap();
    core.save().unwrap();
    assert_eq!(read(root, "pages/P.md"), "- start  end\n");

    // Paragraphs become blocks; the selection is replaced.
    core.run(EditCmd::Paste {
        block,
        at: 0,
        end: Some(5),
        text: "First paragraph\nstill first.\n\nSecond.".into(),
    })
    .unwrap();
    core.save().unwrap();
    assert_eq!(
        read(root, "pages/P.md"),
        "- First paragraph\n  still first.\n- Second.  end\n"
    );

    // One line: just the text, as it is, in place.
    core.run(EditCmd::Paste {
        block,
        at: 0,
        end: None,
        text: "- x".into(),
    })
    .unwrap();
    assert!(
        core.page("P").unwrap().blocks[0]
            .content
            .starts_with("- xFirst")
    );
}

#[test]
fn pasted_images_go_to_assets() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (core, _) = Core::open(root).unwrap();
    let a = core.save_asset("PNG", b"one").unwrap();
    let b = core.save_asset("png", b"two").unwrap();
    assert!(a.starts_with("assets/image-") && a.ends_with(".png"), "{a}");
    assert_ne!(a, b);
    assert_eq!(std::fs::read(root.join(&a)).unwrap(), b"one");
    assert_eq!(std::fs::read(root.join(&b)).unwrap(), b"two");
    // Not a plain extension: no say in the path.
    assert!(core.save_asset("../x", b"").unwrap().ends_with(".bin"));
}

#[test]
fn type_properties_are_edited_from_the_type_page() {
    use ntpd_api::typedef::{PropDef, ValueDef};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nicon: book\nproperties:\n  author: text\n  rating: number\n---\n",
    );
    write(
        root,
        "journals/2026-11-09.md",
        "- Дюна #Book\n  genre:: Фантастика\n- Солярис #Book\n  genre:: фантастика\n- Война и мир #Book\n  genre:: Роман\n  genre-note:: x\n- TODO x\n  priority:: high\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let set = |core: &mut Core, page: &str, key: &str, from: Option<&str>, def: Option<PropDef>| {
        core.run(EditCmd::SetTypeProperty {
            page: page.into(),
            key: key.into(),
            from: from.map(Into::into),
            def,
        })
        .unwrap();
        core.save().unwrap();
    };
    let enum_of = |names: &[&str]| PropDef {
        ty: "enum".into(),
        values: names
            .iter()
            .map(|n| ValueDef {
                name: (*n).into(),
                ..Default::default()
            })
            .collect(),
        ..PropDef::default()
    };
    set(
        &mut core,
        "Book",
        "genre",
        None,
        Some(enum_of(&["sf", "drama"])),
    );
    assert_eq!(
        read(root, "pages/Book.md"),
        "---\nkind: type\nicon: book\nproperties:\n  author: text\n  rating: number\n  genre:\n    values:\n    - sf\n    - drama\n---\n"
    );
    let book = core.schema().get("Book").unwrap();
    assert_eq!(book.properties[2].values.len(), 2);

    // Renamed in place, then removed.
    set(
        &mut core,
        "Book",
        "writer",
        Some("author"),
        Some(PropDef {
            ty: "ref".into(),
            to: Some("Person".into()),
            ..PropDef::default()
        }),
    );
    let keys: Vec<String> = core
        .schema()
        .get("Book")
        .unwrap()
        .properties
        .iter()
        .map(|p| p.key.clone())
        .collect();
    assert_eq!(keys, ["writer", "rating", "genre"]);
    set(&mut core, "Book", "rating", None, None);
    assert!(!read(root, "pages/Book.md").contains("rating"));
    assert!(
        core.run(EditCmd::SetTypeProperty {
            page: "Book".into(),
            key: "bad key".into(),
            from: None,
            def: Some(PropDef::default())
        })
        .is_err()
    );

    // Task has no page: one is made, the built-ins stay.
    set(
        &mut core,
        "Task",
        "estimate",
        None,
        Some(PropDef {
            ty: "number".into(),
            ..PropDef::default()
        }),
    );
    assert_eq!(
        read(root, "pages/Task.md"),
        "---\nkind: type\nproperties:\n  estimate: number\n---\n"
    );
    let keys: Vec<String> = core
        .schema()
        .get("Task")
        .unwrap()
        .properties
        .iter()
        .map(|p| p.key.clone())
        .collect();
    assert_eq!(
        keys,
        ["status", "estimate", "priority", "deadline", "scheduled"]
    );

    // Suggestions: keys by prefix first, values from the enum, then used ones (any case).
    assert_eq!(
        core.property_keys("gen", 10).unwrap(),
        ["genre", "genre-note"]
    );
    assert!(
        core.property_keys("", 50)
            .unwrap()
            .contains(&"priority".to_owned())
    );
    assert!(core.property_keys("ити", 10).unwrap().is_empty());
    assert_eq!(
        core.property_values("genre", "", 10).unwrap(),
        ["sf", "drama", "Роман", "Фантастика"]
    );
    assert_eq!(
        core.property_values("genre", "ФАН", 10).unwrap(),
        ["Фантастика"]
    );
    assert_eq!(
        core.property_values("priority", "", 10).unwrap(),
        ["urgent", "high", "medium", "low"]
    );
}

#[test]
fn a_types_card_is_set_from_its_page() {
    use ntpd_api::typedef::CardDef;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nviews:\n  row: BookRow\nproperties:\n  cover: image\n  status: [want, read]\n---\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let mut set = |card: CardDef| {
        core.run(EditCmd::SetTypeCard {
            page: "Book".into(),
            card,
        })
        .unwrap();
        core.save().unwrap();
    };
    set(CardDef {
        cover: Some("cover".into()),
        subtitle: Some(" ".into()),
        badges: vec!["status".into(), "".into()],
        accent: Some("status".into()),
        view: Some("BookCard".into()),
        ..CardDef::default()
    });
    assert_eq!(
        read(root, "pages/Book.md"),
        "---\nkind: type\nviews:\n  row: BookRow\n  card: BookCard\nproperties:\n  cover: image\n  status:\n  - want\n  - read\ncard:\n  cover: cover\n  badges:\n  - status\n  accent: status\n---\n"
    );
    // Emptied: `card:` goes, `views:` keeps its other role.
    set(CardDef::default());
    assert_eq!(
        read(root, "pages/Book.md"),
        "---\nkind: type\nviews:\n  row: BookRow\nproperties:\n  cover: image\n  status:\n  - want\n  - read\n---\n"
    );
}

#[test]
fn the_view_switcher_is_set_in_the_graphs_config() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, ".ntpd/config.toml", "[sync]\nmode = \"auto\"\n");
    let (core, _) = Core::open(root).unwrap();
    assert_eq!(core.view_switcher(), None);
    core.set_view_switcher(Some(&["table".into(), "Shelf".into()]))
        .unwrap();
    assert_eq!(
        core.view_switcher(),
        Some(vec!["table".to_owned(), "Shelf".to_owned()])
    );
    let text = read(root, ".ntpd/config.toml");
    assert!(
        text.contains("mode = \"auto\"") && text.contains("[views]"),
        "{text}"
    );
    core.set_view_switcher(None).unwrap();
    assert_eq!(core.view_switcher(), None);
    assert!(!read(root, ".ntpd/config.toml").contains("views"));
}

#[test]
fn assets_deduplicate_and_prune_unused() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (mut core, _) = Core::open(root).unwrap();

    // Identical bytes deduplicate to the same asset path.
    let a1 = core.save_asset("png", b"same-image-bytes").unwrap();
    let a2 = core.save_asset("png", b"same-image-bytes").unwrap();
    assert_eq!(a1, a2);
    let b1 = core.save_asset("jpg", b"board-ref-bytes").unwrap();
    let orphan = core.save_asset("webp", b"orphan-bytes").unwrap();

    // Reference `a1` on a page and `b1` on a board; leave `orphan` unreferenced.
    core.run(EditCmd::Append {
        page: "Refs".into(),
        content: format!("![]({a1})"),
    })
    .unwrap();
    core.run(EditCmd::CreateBoard {
        name: "Moodboard".into(),
    })
    .unwrap();
    core.run(EditCmd::AddElements {
        board: "Moodboard".into(),
        elements: vec![ntpd_board::Element {
            id: String::new(),
            kind: ntpd_board::kind::CARD.into(),
            text: format!("![]({b1})"),
            ..Default::default()
        }],
    })
    .unwrap();

    let unused = core.unused_assets().unwrap();
    assert_eq!(unused.len(), 1);
    assert_eq!(unused[0].path, orphan);
    assert_eq!(unused[0].bytes, b"orphan-bytes".len() as u64);

    // Path traversal is ignored; valid orphan is deleted.
    let deleted = core
        .delete_assets(&["../Cargo.toml".into(), "assets/../escape".into(), orphan.clone()])
        .unwrap();
    assert_eq!(deleted, 1);
    assert!(core.unused_assets().unwrap().is_empty());
    assert!(root.join(&a1).is_file());
    assert!(root.join(&b1).is_file());
    assert!(!root.join(&orphan).exists());
}

#[test]
fn parent_task_status_follows_direct_subtasks_and_undoes_in_one_step() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Plan.md",
        "- TODO Epic\n  - TODO Story\n    - TODO A\n    - TODO B\n  - Plain note\n- Plain heading\n  - TODO C\n- CANCELED Dropped\n  - TODO D\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let page = core.page("Plan").unwrap();
    let epic = page.blocks[0].key;
    let story = page.blocks[0].children[0].key;
    let a = page.blocks[0].children[0].children[0].key;
    let b = page.blocks[0].children[0].children[1].key;
    let plain_heading = page.blocks[1].key;
    let c = page.blocks[1].children[0].key;
    let dropped = page.blocks[2].key;
    let d = page.blocks[2].children[0].key;
    let text = |core: &Core, k| core.graph().block(k).unwrap().content.clone();

    // Completing one child moves Story and Epic to DOING.
    core.run(EditCmd::SetContent {
        block: a,
        content: "DONE A".into(),
    })
    .unwrap();
    assert_eq!(text(&core, story), "DOING Story");
    assert_eq!(text(&core, epic), "DOING Epic");

    // Canceling the second child excludes it: 1/1 done → Story and Epic become DONE.
    core.run(EditCmd::SetContent {
        block: b,
        content: "CANCELED B".into(),
    })
    .unwrap();
    assert_eq!(text(&core, story), "DONE Story");
    assert_eq!(text(&core, epic), "DONE Epic");

    // Single Undo reverts b, Story, and Epic together.
    core.undo().unwrap();
    assert_eq!(text(&core, b), "TODO B");
    assert_eq!(text(&core, story), "DOING Story");
    assert_eq!(text(&core, epic), "DOING Epic");

    // Redo reapplies all three together.
    core.redo().unwrap();
    assert_eq!(text(&core, b), "CANCELED B");
    assert_eq!(text(&core, story), "DONE Story");
    assert_eq!(text(&core, epic), "DONE Epic");

    // Reopening a child moves Story and Epic back to DOING, then TODO.
    core.run(EditCmd::SetContent {
        block: b,
        content: "TODO B".into(),
    })
    .unwrap();
    assert_eq!(text(&core, story), "DOING Story");
    assert_eq!(text(&core, epic), "DOING Epic");
    core.run(EditCmd::SetContent {
        block: a,
        content: "TODO A".into(),
    })
    .unwrap();
    assert_eq!(text(&core, story), "TODO Story");
    assert_eq!(text(&core, epic), "TODO Epic");

    // Manually marking Story DONE does not touch its children or snap Story back.
    core.run(EditCmd::SetContent {
        block: story,
        content: "DONE Story".into(),
    })
    .unwrap();
    assert_eq!(text(&core, story), "DONE Story");
    assert_eq!(text(&core, a), "TODO A");
    assert_eq!(text(&core, b), "TODO B");
    assert_eq!(text(&core, epic), "DONE Epic");

    // Plain parent block and CANCELED parent block are never auto-updated.
    core.run(EditCmd::SetContent {
        block: c,
        content: "DONE C".into(),
    })
    .unwrap();
    assert_eq!(text(&core, plain_heading), "Plain heading");
    core.run(EditCmd::SetContent {
        block: d,
        content: "DONE D".into(),
    })
    .unwrap();
    assert_eq!(text(&core, dropped), "CANCELED Dropped");
}

#[test]
fn structural_edits_and_progress_view_update_parent_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Tasks.md",
        "- TODO Parent\n  - DONE First\n  - TODO Second\n  - CANCELED Skipped\n- TODO Outside\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let page = core.page("Tasks").unwrap();
    let parent = page.blocks[0].key;
    let second = page.blocks[0].children[1].key;
    let outside = page.blocks[1].key;
    let text = |core: &Core, k| core.graph().block(k).unwrap().content.clone();

    // Query ItemView reports direct non-canceled subtask progress (1, 2).
    let q = core.run_query("tasks()", None);
    let ntpd_api::QueryResult::Items { items } = q else {
        panic!("expected items");
    };
    let parent_item = items.iter().find(|i| i.block == Some(parent)).unwrap();
    assert_eq!(parent_item.progress, Some((1, 2)));

    // Deleting the remaining TODO child completes Parent in one undo step.
    core.run(EditCmd::Delete {
        blocks: vec![second],
    })
    .unwrap();
    assert_eq!(text(&core, parent), "DONE Parent");
    core.undo().unwrap();
    assert_eq!(text(&core, parent), "TODO Parent");

    // Outdenting the remaining TODO child also completes Parent.
    core.run(EditCmd::Outdent { block: second }).unwrap();
    assert_eq!(text(&core, parent), "DONE Parent");

    // Indenting an open sibling task under Parent reopens Parent to DOING.
    core.run(EditCmd::Move {
        block: outside,
        target: parent,
        placement: ntpd_api::Placement::LastChild,
    })
    .unwrap();
    assert_eq!(text(&core, parent), "DOING Parent");
}

#[test]
fn custom_workflow_without_active_and_non_task_workflow() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Simple.md",
        "---\nkind: type\nproperties:\n  status:\n    workflow: true\n    values:\n      OPEN: { category: todo }\n      CLOSED: { category: done }\n---\n",
    );
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nproperties:\n  status:\n    workflow: true\n    task: false\n    values:\n      WANT: { category: todo }\n      READ: { category: done }\n---\n",
    );
    write(
        root,
        "pages/Work.md",
        "- OPEN Release #Simple\n  - TODO One\n  - TODO Two\n  - WANT Dune #Book\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let page = core.page("Work").unwrap();
    let release = page.blocks[0].key;
    let one = page.blocks[0].children[0].key;
    let two = page.blocks[0].children[1].key;
    let text = |core: &Core, k| core.graph().block(k).unwrap().content.clone();

    // No `active` category on #Simple → stays OPEN when partially done.
    core.run(EditCmd::SetContent {
        block: one,
        content: "DONE One".into(),
    })
    .unwrap();
    assert_eq!(text(&core, release), "OPEN Release #Simple");

    // Both task children DONE (#Book has task: false so it is ignored) → CLOSED.
    core.run(EditCmd::SetContent {
        block: two,
        content: "DONE Two".into(),
    })
    .unwrap();
    assert_eq!(text(&core, release), "CLOSED Release #Simple");
}

#[test]
fn tags_property_key_and_values_autocomplete() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Project.md",
        "---\nkind: type\n---\n- projects\n",
    );
    write(
        root,
        "pages/ntpd.md",
        "---\ntags:\n- Project\n- rust-tool\n---\n- Notes #ntpd-review\n- Block\n  tags:: local-tag, Project\n",
    );
    let (core, _) = Core::open(root).unwrap();

    // `tags` is always suggested as a property key even if never used on blocks.
    assert!(core.property_keys("ta", 10).unwrap().contains(&"tags".to_owned()));
    assert!(core.property_keys("", 50).unwrap().contains(&"tags".to_owned()));

    // `tags` values include types, pages, inline tags, frontmatter tags, and split block `tags::`.
    let all = core.property_values("tags", "", 20).unwrap();
    for expected in ["Project", "Task", "ntpd", "ntpd-review", "rust-tool", "local-tag"] {
        assert!(all.iter().any(|v| v == expected), "missing {expected} in {all:?}");
    }
    // Prefix matches come first, and `#` / `[[` are tolerated in the query.
    let nt = core.property_values("tags", "#nt", 10).unwrap();
    assert_eq!(nt, ["ntpd", "ntpd-review"]);
    assert_eq!(core.property_values("tags", "rust", 10).unwrap(), ["rust-tool"]);
    assert_eq!(core.property_values("tags", "loc", 10).unwrap(), ["local-tag"]);
}

#[test]
fn checklists_propagate_reset_and_stay_out_of_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Party.md",
        "- Посиделки\n  checklist:: true\n  - Лазанья\n    - Бешамель\n      - Молоко\n      - Мука\n    - Листы\n- TODO Купить еду\n  checklist:: true\n  - Сыр\n  - Томаты\n",
    );
    let (mut core, _) = Core::open(root).unwrap();
    let page = core.page("Party").unwrap();
    let party = page.blocks[0].key;
    let lasagna = page.blocks[0].children[0].key;
    let bechamel = page.blocks[0].children[0].children[0].key;
    let milk = page.blocks[0].children[0].children[0].children[0].key;
    let flour = page.blocks[0].children[0].children[0].children[1].key;
    let sheets = page.blocks[0].children[0].children[1].key;
    let buy = page.blocks[1].key;
    let cheese = page.blocks[1].children[0].key;
    let tomatoes = page.blocks[1].children[1].key;
    let text = |core: &Core, k| core.graph().block(k).unwrap().content.clone();

    // Checklist items do NOT show up in `tasks()`; only `TODO Купить еду` does.
    let ntpd_api::QueryResult::Items { items } = core.run_query("tasks()", None) else {
        panic!("expected items");
    };
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].block, Some(buy));
    assert_eq!(items[0].progress, Some((0, 2)));

    // Checking all ingredients of Бешамель auto-checks Бешамель; checking Листы auto-checks Лазанья;
    // the plain root container Посиделки stays unchecked (it shows the badge instead).
    core.run(EditCmd::SetContent {
        block: milk,
        content: "[x] Молоко".into(),
    })
    .unwrap();
    assert_eq!(text(&core, bechamel), "Бешамель");
    core.run(EditCmd::SetContent {
        block: flour,
        content: "[x] Мука".into(),
    })
    .unwrap();
    assert_eq!(text(&core, bechamel), "[x] Бешамель");
    assert_eq!(text(&core, lasagna), "Лазанья");
    core.run(EditCmd::SetContent {
        block: sheets,
        content: "[x] Листы".into(),
    })
    .unwrap();
    assert_eq!(text(&core, lasagna), "[x] Лазанья");
    assert_eq!(text(&core, party), "Посиделки");

    // Single Undo reverts Листы and Лазанья together.
    core.undo().unwrap();
    assert_eq!(text(&core, sheets), "Листы");
    assert_eq!(text(&core, lasagna), "Лазанья");
    core.redo().unwrap();
    assert_eq!(text(&core, lasagna), "[x] Лазанья");

    // ResetChecklist clears every nested `[x]` in one undo step.
    core.run(EditCmd::ResetChecklist { block: party }).unwrap();
    assert_eq!(text(&core, milk), "Молоко");
    assert_eq!(text(&core, flour), "Мука");
    assert_eq!(text(&core, bechamel), "Бешамель");
    assert_eq!(text(&core, lasagna), "Лазанья");
    core.undo().unwrap();
    assert_eq!(text(&core, lasagna), "[x] Лазанья");

    // A TODO container with `checklist:: true` updates its task status from its checklist items.
    core.run(EditCmd::SetContent {
        block: cheese,
        content: "[x] Сыр".into(),
    })
    .unwrap();
    assert_eq!(text(&core, buy), "DOING Купить еду");
    core.run(EditCmd::SetContent {
        block: tomatoes,
        content: "[x] Томаты".into(),
    })
    .unwrap();
    assert_eq!(text(&core, buy), "DONE Купить еду");

    // Enabling checklist on a childless block creates and focuses its first item.
    core.run(EditCmd::Append {
        page: "Party".into(),
        content: "Сборы".into(),
    })
    .unwrap();
    let packing = core.page("Party").unwrap().blocks.last().unwrap().key;
    let out = core
        .run(EditCmd::SetChecklist {
            block: packing,
            enabled: true,
        })
        .unwrap();
    let updated = core.page("Party").unwrap().blocks.pop().unwrap();
    assert_eq!(updated.children.len(), 1);
    assert_eq!(out.focus.map(|f| f.block), Some(updated.children[0].key));

    // Enabling checklist on a block whose children are existing TODO/DONE tasks converts them
    // into checklist items (DONE → [x], TODO → unchecked) and removes them from `tasks()`.
    write(
        root,
        "pages/Convert.md",
        "- Покупки\n  - DONE Хлеб\n    - DONE Мука\n  - TODO Молоко\n",
    );
    let (mut core2, _) = Core::open(root).unwrap();
    let p = core2.page("Convert").unwrap();
    let root_b = p.blocks[0].key;
    let bread = p.blocks[0].children[0].key;
    let flour2 = p.blocks[0].children[0].children[0].key;
    let milk2 = p.blocks[0].children[1].key;
    core2
        .run(EditCmd::SetChecklist {
            block: root_b,
            enabled: true,
        })
        .unwrap();
    assert_eq!(text(&core2, bread), "[x] Хлеб");
    assert_eq!(text(&core2, flour2), "[x] Мука");
    assert_eq!(text(&core2, milk2), "Молоко");
    // Single Undo restores all original TODO/DONE markers.
    core2.undo().unwrap();
    assert_eq!(text(&core2, bread), "DONE Хлеб");
    assert_eq!(text(&core2, flour2), "DONE Мука");
    assert_eq!(text(&core2, milk2), "TODO Молоко");
}

#[test]
fn templates_list_and_insert_clean_checklists() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Templates.md",
        "- Лазанья\n  template:: Лазанья\n  checklist:: true\n  - [x] Листы\n  - [x] Сыр\n- \n  template:: Daily\n  - План\n  - Итоги\n",
    );
    write(
        root,
        "pages/Trip.md",
        "---\ntags:\n- Template\nchecklist: true\n---\n- [x] Паспорт\n- Зарядка\n",
    );
    write(root, "pages/Today.md", "- \n- Посиделки\n");
    let (mut core, _) = Core::open(root).unwrap();

    // Discovery finds block templates and `#Template` pages.
    let all = core.find_templates("", 10);
    assert_eq!(all.len(), 3);
    let las = all.iter().find(|t| t.name == "Лазанья").unwrap();
    assert!(las.checklist);
    assert_eq!(las.source, "Templates");
    let trip = all.iter().find(|t| t.name == "Trip").unwrap();
    assert!(trip.checklist);

    // Inserting into an empty block replaces it cleanly (no `template::`, all `[x]` cleared).
    let page = core.page("Today").unwrap();
    let empty_block = page.blocks[0].key;
    let heading = page.blocks[1].key;
    core.run(EditCmd::InsertTemplate {
        block: empty_block,
        name: "Лазанья".into(),
    })
    .unwrap();
    let p = core.page("Today").unwrap();
    let inserted = &p.blocks[0];
    assert_eq!(inserted.content, "Лазанья");
    assert!(inserted.properties.iter().any(|(k, v)| k == "checklist" && v == "true"));
    assert!(!inserted.properties.iter().any(|(k, _)| k == "template"));
    assert_eq!(inserted.children[0].content, "Листы");
    assert_eq!(inserted.children[1].content, "Сыр");

    // Inserting into a non-empty block nests the clean template under it as a child.
    core.run(EditCmd::InsertTemplate {
        block: heading,
        name: "Trip".into(),
    })
    .unwrap();
    let p = core.page("Today").unwrap();
    let child = &p.blocks[1].children[0];
    assert_eq!(child.content, "Trip");
    assert!(child.properties.iter().any(|(k, v)| k == "checklist" && v == "true"));
    assert_eq!(child.children[0].content, "Паспорт");
    assert_eq!(child.children[1].content, "Зарядка");

    // Single Undo removes the inserted template cleanly.
    core.undo().unwrap();
    assert!(core.page("Today").unwrap().blocks[1].children.is_empty());

    // Pasting a copied checklist into an empty block preserves `checklist:: true`.
    core.run(EditCmd::Append {
        page: "Today".into(),
        content: "".into(),
    })
    .unwrap();
    let paste_target = core.page("Today").unwrap().blocks.last().unwrap().key;
    core.run(EditCmd::Paste {
        block: paste_target,
        at: 0,
        end: None,
        text: "- Копия\n  checklist:: true\n  - Пункт 1\n  - Пункт 2\n".into(),
    })
    .unwrap();
    let pasted = core.page("Today").unwrap().blocks.pop().unwrap();
    assert_eq!(pasted.content, "Копия");
    assert!(pasted.properties.iter().any(|(k, v)| k == "checklist" && v == "true"));
    assert_eq!(pasted.children.len(), 2);
}

#[test]
fn voice_assets_config_and_transcription() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        ".ntpd/config.toml",
        r#"
[voice]
tag = "meeting-voice"
language = "ru"
transcribe_cmd = ["printf", "Транскрипт для %s", "{stem}"]
"#,
    );
    let (core, _) = Core::open(root).unwrap();

    // Named voice asset saving + deduplication.
    let path1 = core.save_asset_named("voice", "m4a", b"fake-audio-1").unwrap();
    assert!(path1.starts_with("assets/voice-"));
    assert!(path1.ends_with(".m4a"));
    let path2 = core.save_asset_named("voice", "m4a", b"fake-audio-1").unwrap();
    assert_eq!(path1, path2);

    // Audio reference extraction ignores images and keeps audio files.
    let refs = ntpd_api::collect_audio_asset_refs(&format!(
        "See ![](assets/image-1.png) and ![]({path1}) and [rec](assets/call%201.ogg)"
    ));
    assert_eq!(refs, vec![path1.clone(), "assets/call 1.ogg".to_owned()]);

    // Voice config + custom CLI transcription.
    let cfg = core.voice_config();
    assert_eq!(cfg.tag, "meeting-voice");
    assert_eq!(cfg.language.as_deref(), Some("ru"));
    let res = core.transcribe_asset(&path1, None).unwrap();
    assert!(res.text.starts_with("Транскрипт для voice-"));
    assert_eq!(ntpd_api::format_duration(75), "01:15");
    assert_eq!(ntpd_api::format_duration(3665), "1:01:05");
}
