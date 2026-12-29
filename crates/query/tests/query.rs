use ntpd_model::{BlockKey, Graph};
use ntpd_query::{Env, ItemRef, Limits, Output, parse_block, run};
use ntpd_schema::Schema;
use std::time::Duration;

fn graph() -> (tempfile::TempDir, Graph) {
    let dir = tempfile::tempdir().unwrap();
    let files = [
        (
            "pages/Media.md",
            "---\nkind: type\nproperties:\n  rating: number\n---\n",
        ),
        (
            "pages/Book.md",
            "---\nkind: type\nextends: Media\nproperties:\n  status: { values: [want, reading, read] }\n---\n",
        ),
        (
            "pages/Dune.md",
            "---\ntags: [Book]\nrating: 5\nstatus: read\n---\n",
        ),
        (
            "journals/2026-10-30.md",
            "- Solaris #Book\n  rating:: 4\n  status:: reading\n- Alien #Media\n  rating:: 3\n- TODO buy milk\n- DONE call mom\n- plain\n",
        ),
    ];
    for (p, t) in files {
        let path = dir.path().join(p);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, t).unwrap();
    }
    let (g, _) = Graph::open(dir.path()).unwrap();
    (dir, g)
}

fn names(g: &Graph, out: &Output) -> Vec<String> {
    let Output::Items { items } = out else {
        panic!("not items: {out:?}")
    };
    items.iter().map(|r| name(g, *r)).collect()
}

fn name(g: &Graph, r: ItemRef) -> String {
    match r {
        ItemRef::Page(p) => g.page(p).unwrap().name.clone(),
        ItemRef::Block(b) => g.block(b).unwrap().content.clone(),
    }
}

fn q(g: &Graph, src: &str) -> Result<Output, String> {
    let s = Schema::build(g);
    let search = |text: &str| -> Vec<BlockKey> {
        let p = g.page_by_name("2026-10-30").unwrap();
        g.blocks_in_order(p)
            .unwrap()
            .into_iter()
            .filter(|b| g.block(*b).unwrap().content.contains(text))
            .collect()
    };
    run(
        &Env {
            graph: g,
            schema: &s,
            this: None,
            search: &search,
        },
        src,
        Limits::default(),
    )
}

#[test]
fn objects_where_sort() {
    let (_d, g) = graph();
    let out = q(&g, r#"return objects("Media"):sort("-rating")"#).unwrap();
    assert_eq!(names(&g, &out), ["Dune", "Solaris #Book", "Alien #Media"]);
    let out = q(
        &g,
        r#"return objects("Media"):where{ rating = { gte = 4 } }:sort("name")"#,
    )
    .unwrap();
    assert_eq!(names(&g, &out), ["Dune", "Solaris #Book"]);
    let out = q(
        &g,
        r#"return objects("Book", { exact = true }):where{ status = "reading" }"#,
    )
    .unwrap();
    assert_eq!(names(&g, &out), ["Solaris #Book"]);
    let out = q(&g, r#"return blocks():where{ type = "Media" }"#).unwrap();
    assert_eq!(names(&g, &out), ["Solaris #Book", "Alien #Media"]);
    let out = q(
        &g,
        r#"return objects("Media"):where(any{ { rating = 3 }, { status = "read" } })"#,
    )
    .unwrap();
    assert_eq!(
        names(&g, &out),
        ["Alien #Media", "Dune"],
        "pages in name order; the journal comes first"
    );
}

#[test]
fn tasks_filter_and_aggregates() {
    let (_d, g) = graph();
    let out = q(&g, r#"return tasks():where{ category = "todo" }"#).unwrap();
    assert_eq!(names(&g, &out), ["TODO buy milk"]);
    let out = q(
        &g,
        r#"return tasks():filter(function(t) return t.name:find("mom") ~= nil end)"#,
    )
    .unwrap();
    assert_eq!(names(&g, &out), ["DONE call mom"]);
    assert_eq!(
        q(&g, r#"return objects("Media"):avg("rating")"#).unwrap(),
        Output::Text { text: "4".into() }
    );
    assert_eq!(
        q(&g, r#"return objects("Media"):count()"#).unwrap(),
        Output::Text { text: "3".into() }
    );
    let out = q(&g, r#"return search("milk")"#).unwrap();
    assert_eq!(names(&g, &out), ["TODO buy milk"]);
}

#[test]
fn groups_follow_enum_order() {
    let (_d, g) = graph();
    let Output::Groups { key, groups } =
        q(&g, r#"return objects("Book"):group("status")"#).unwrap()
    else {
        panic!()
    };
    assert_eq!(key, "status");
    let keys: Vec<&str> = groups.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(keys, ["reading", "read"], "in the order of the enum values");
    let Output::Groups { groups, .. } = q(&g, r#"return tasks():group("status")"#).unwrap() else {
        panic!()
    };
    assert_eq!(
        groups.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
        ["TODO", "DONE"]
    );
}

#[test]
fn sandbox_and_limits() {
    let (_d, g) = graph();
    let s = Schema::build(&g);
    let search = |_: &str| vec![];
    let env = Env {
        graph: &g,
        schema: &s,
        this: None,
        search: &search,
    };
    let slow = run(
        &env,
        "while true do end",
        Limits {
            time: Duration::from_millis(50),
            ..Limits::default()
        },
    );
    assert!(slow.unwrap_err().contains("longer than 50 ms"));
    let big = run(
        &env,
        "local t = {} for i = 1, 1e8 do t[i] = i end",
        Limits {
            memory: 8 << 20,
            ..Limits::default()
        },
    );
    assert!(big.is_err());
    assert!(
        run(&env, "return io.open('/etc/passwd')", Limits::default()).is_err(),
        "no io"
    );
    assert!(
        run(&env, "os.execute('true')", Limits::default()).is_err(),
        "no os.execute"
    );
    // Globals can't be replaced for later queries in the same run.
    assert!(
        run(
            &env,
            "objects = nil return pages():count()",
            Limits::default()
        )
        .is_ok()
    );
    let err = run(
        &env,
        "return objects('Book'):where{ rating = { almost = 1 } }",
        Limits::default(),
    )
    .unwrap_err();
    assert!(err.contains("unknown condition 'almost'"), "{err}");
}

#[test]
fn parses_query_blocks() {
    assert_eq!(
        parse_block("```query view=table\nreturn pages()\n```"),
        Some(("return pages()".into(), Some("table".into())))
    );
    assert_eq!(
        parse_block("```query\na\nb\n```"),
        Some(("a\nb".into(), None))
    );
    assert_eq!(parse_block("```queryx\n```"), None);
    assert_eq!(parse_block("text"), None);
}

#[test]
fn tasks_follow_type_workflows() {
    let dir = tempfile::tempdir().unwrap();
    for (p, t) in [
        (
            "pages/Bug.md",
            "---\nkind: type\nproperties:\n  status:\n    values:\n      NEW: { category: todo }\n      FIXING: { category: active }\n      CLOSED: { category: done }\n---\n",
        ),
        (
            "pages/Book.md",
            "---\nkind: type\nproperties:\n  status: { workflow: true, task: false, values: [WANT, READ] }\n---\n",
        ),
        (
            "pages/Work.md",
            "- FIXING parser #Bug\n- TODO lunch\n- WANT Dune #Book\n- NEW thing\n",
        ),
    ] {
        let path = dir.path().join(p);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, t).unwrap();
    }
    let (g, _) = Graph::open(dir.path()).unwrap();
    let text = |src: &str| match q(&g, src).unwrap() {
        Output::Text { text } => text,
        other => panic!("{other:?}"),
    };
    assert_eq!(
        text(
            "return table.concat(tasks():map(function(t) return t.status .. ' ' .. t.category end), ',')"
        ),
        "FIXING active,TODO todo"
    );
    assert_eq!(
        text("return tasks():where{ category = 'active' }:count()"),
        "1"
    );
}

#[test]
fn traversal_paths_and_dates() {
    let dir = tempfile::tempdir().unwrap();
    for (p, t) in [
        ("pages/UK.md", "---\nregion: Europe\n---\n- island\n"),
        (
            "pages/Orwell.md",
            "---\ncountry: UK\n---\n- wrote [[1984]]\n",
        ),
        ("pages/1984.md", "- novel\n  - dystopia\n"),
        (
            "pages/Books.md",
            "- 1984 #Book\n  author:: [[Orwell]]\n  read:: [[2020-01-05]]\n- Dune #Book\n  author:: Herbert\n  read:: 2099-01-01\n",
        ),
    ] {
        let path = dir.path().join(p);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, t).unwrap();
    }
    let (g, _) = Graph::open(dir.path()).unwrap();
    let text = |src: &str| match q(&g, src).unwrap() {
        Output::Text { text } => text,
        Output::Items { items } => items
            .iter()
            .map(|r| name(&g, *r))
            .collect::<Vec<_>>()
            .join(","),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        text(r#"return blocks():where{ ["author.country"] = "UK" }"#),
        "1984 #Book"
    );
    assert_eq!(
        text(r#"return blocks():where{ ["author.country.region"] = "Europe" }:count()"#),
        "1"
    );
    assert_eq!(text(r#"return from(page("1984")):children()"#), "novel");
    assert_eq!(
        text(r#"return from(page("1984")):children():children()"#),
        "dystopia"
    );
    assert_eq!(
        text(r#"return from(page("1984")):backlinks()"#),
        "wrote [[1984]]"
    );
    assert_eq!(
        text(r#"return from(page("1984")):backlinks():parent()"#),
        "Orwell"
    );
    assert_eq!(text(r#"return from(page("Orwell")):refs()"#), "1984");
    assert_eq!(
        text(r#"return blocks():where{ read = { before = "today" } }"#),
        "1984 #Book"
    );
    assert_eq!(
        text(r#"return blocks():where{ read = { after = "-1y" } }"#),
        "Dune #Book"
    );
    assert_eq!(
        text(r#"return blocks():where{ read = { on = "2020-01-05" } }:count()"#),
        "1"
    );
    assert!(q(&g, r#"return blocks():where{ read = { after = "soon" } }"#).is_err());
}

#[test]
fn transforms_record_changes() {
    use ntpd_query::{Change, transform};
    let (_d, g) = graph();
    let s = Schema::build(&g);
    let none = |_: &str| -> Vec<BlockKey> { vec![] };
    let env = Env {
        graph: &g,
        schema: &s,
        this: None,
        search: &none,
    };
    let run = |src: &str| transform(&env, src, Limits::default());

    let (changes, msg) = run(r#"
        local n = 0
        objects("Book"):each(function(b)
            set(b, "rating", (b.rating or 0) + 1)
            set(b, "seen", true)
            add_tag(b, "favorite")
            n += 1
        end)
        return n .. " books"
    "#)
    .unwrap();
    assert_eq!(msg, "2 books");
    let blocks: Vec<_> = changes
        .iter()
        .filter_map(|c| match c {
            Change::Block {
                content,
                properties,
                ..
            } => Some((content.as_str(), properties.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        blocks,
        [(
            "Solaris #Book #favorite",
            vec![
                ("rating".into(), "5".into()),
                ("status".into(), "reading".into()),
                ("seen".into(), "true".into())
            ],
        )]
    );
    assert!(changes.contains(&Change::PageProperty {
        page: "Dune".into(),
        key: "rating".into(),
        value: Some("6".into())
    }));
    assert!(changes.contains(&Change::PageProperty {
        page: "Dune".into(),
        key: "tags".into(),
        value: Some("Book, favorite".into())
    }));

    let (changes, _) = run(r#"
        for t in tasks() do
            if t.status == "DONE" then delete(t) else set_status(t, "DOING") end
        end
        remove_tag(blocks():where{ name = { contains = "Alien" } }:first(), "Media")
        append("Inbox", "new note")
        create_page("Inbox")
    "#)
    .unwrap();
    let kinds: Vec<String> = changes
        .iter()
        .map(|c| match c {
            Change::Block { content, .. } => content.clone(),
            Change::Delete { .. } => "delete".into(),
            Change::Append { page, content } => format!("{page}: {content}"),
            Change::CreatePage { name } => format!("create {name}"),
            other => format!("{other:?}"),
        })
        .collect();
    assert_eq!(
        kinds,
        [
            "DOING buy milk",
            "delete",
            "Alien",
            "Inbox: new note",
            "create Inbox"
        ]
    );

    assert!(
        run(r#"set_status(tasks():first(), "WAT")"#)
            .unwrap_err()
            .contains("unknown status")
    );
    assert!(
        run(r#"set(pages():first(), "a:b", 1)"#)
            .unwrap_err()
            .contains("bad property")
    );
    // Queries can't edit.
    assert!(q(&g, r#"set(pages():first(), "x", 1)"#).is_err());
}

#[test]
fn views_build_ui_trees_and_run_handlers() {
    use ntpd_query::{Change, ViewInput, render_view, sanitize_css, view_event};
    let (_d, g) = graph();
    let s = Schema::build(&g);
    let none = |_: &str| -> Vec<BlockKey> { vec![] };
    let env = Env {
        graph: &g,
        schema: &s,
        this: None,
        search: &none,
    };
    let books: Vec<ItemRef> = s
        .objects(&g, "Book", false)
        .into_iter()
        .map(|o| match o {
            ntpd_schema::Object::Page(p) => ItemRef::Page(p),
            ntpd_schema::Object::Block(b) => ItemRef::Block(b),
        })
        .collect();
    let card = r#"
        return function(b, ctx)
            return ui.card{ class = "book",
                ui.title(b.name),
                ui.prop(b, "rating"),
                ui.button{ label = "+1", on_click = function() set(b, "rating", (b.rating or 0) + 1) end },
                ctx.mode,
            }
        end
    "#;
    let trees = render_view(
        &env,
        card,
        &ViewInput::Each(books.clone()),
        Limits::default(),
    )
    .unwrap();
    assert_eq!(trees.len(), 2);
    assert_eq!(trees[0]["t"], "card");
    assert_eq!(trees[0]["props"]["class"], "book");
    assert_eq!(trees[0]["children"][0]["props"]["text"], "Solaris #Book");
    assert_eq!(trees[1]["children"][0]["props"]["text"], "Dune");
    assert_eq!(trees[0]["children"][1]["props"]["key"], "rating");
    assert_eq!(trees[1]["children"][1]["props"]["item"]["page"], "Dune");
    assert_eq!(trees[0]["children"][2]["props"]["on_click"]["handler"], 0);
    assert_eq!(trees[0]["children"][3], "card");

    // `cond and ui.x()` with a false cond leaves nothing, and what follows stays.
    let skip = r#"return function(b) return ui.card{ b.nothing and ui.badge(b.nothing), ui.text("after") } end"#;
    let trees = render_view(
        &env,
        skip,
        &ViewInput::Each(books.clone()),
        Limits::default(),
    )
    .unwrap();
    assert_eq!(trees[0]["children"].as_array().unwrap().len(), 1);
    assert_eq!(trees[0]["children"][0]["props"]["text"], "after");

    let changes = view_event(
        &env,
        card,
        &ViewInput::Each(books.clone()),
        0,
        0,
        serde_json::Value::Null,
        Limits::default(),
    )
    .unwrap();
    assert!(
        matches!(&changes[..], [Change::Block { properties, .. }] if properties[0] == ("rating".to_owned(), "5".to_owned())),
        "{changes:?}"
    );

    let list = r#"return function(q) return ui.stack(q:sort("name"):map(function(b) return ui.text(b.name) end)) end"#;
    let t = render_view(&env, list, &ViewInput::Collection(books.clone()), Limits::default()).unwrap();
    assert_eq!(t[0]["children"][0]["props"]["text"], "Dune");

    // `ui.status(obj)` carries the block ref, current status, and block content for inline edits.
    let task_ref = books
        .iter()
        .copied()
        .find(|r| matches!(r, ItemRef::Block(_)))
        .expect("block book");
    let status_view = r#"return function(t) return ui.row{ ui.status(t), ui.status(t, { label = true }) } end"#;
    let st = render_view(&env, status_view, &ViewInput::Each(vec![task_ref]), Limits::default()).unwrap();
    assert_eq!(st[0]["children"][0]["t"], "status");
    assert_eq!(st[0]["children"][0]["props"]["item"]["kind"], "block");
    assert!(st[0]["children"][0]["props"]["content"].is_string());
    assert_eq!(st[0]["children"][1]["props"]["label"], true);

    let bad = |src: &str| {
        render_view(&env, src, &ViewInput::Collection(vec![]), Limits::default()).unwrap_err()
    };
    assert!(bad("return 1").contains("returns a function"));
    assert!(
        bad("return function() return { __ui = 'script', props = {}, children = {} } end")
            .contains("unknown ui element")
    );
    assert!(
        bad("return function() return ui.text('x', { onClick = 1 }) end").contains("bad option")
    );
    let e = bad("return function() set(pages():first(), 'x', 1) end");
    assert!(e.contains("nil"), "views can't edit while rendering: {e}");

    let sneaky = "return function(b) set(b, 'x', 1); return ui.button{ label = 'go', on_click = function() end } end";
    let e = view_event(
        &env,
        sneaky,
        &ViewInput::Each(vec![ItemRef::Block(BlockKey(1))]),
        0,
        0,
        serde_json::Value::Null,
        Limits::default(),
    );
    assert!(e.is_err(), "{e:?}");

    let css = sanitize_css(
        ".a { color: red; background: url(https://evil/x.png); }\n@import 'x.css';\n.b{position : fixed;top:0}\n.c/**/{ background-image: u/**/rl(x) }",
    );
    assert!(
        !css.contains("url") && !css.contains("@import") && !css.contains("fixed"),
        "{css}"
    );
    assert!(css.contains("color: red") && css.contains("top:0"), "{css}");
}

#[test]
fn current_refs_linking_nested_and_implicit_return() {
    let dir = tempfile::tempdir().unwrap();
    for (p, t) in [
        ("pages/Ticket.md", "---\nkind: type\n---\n"),
        ("pages/UK.md", "---\nregion: Europe\n---\n"),
        ("pages/Orwell.md", "---\ncountry: \"[[UK]]\"\n---\n"),
        (
            "pages/Alpha.md",
            "- TODO local task\n- query placeholder\n",
        ),
        (
            "pages/Beta.md",
            "- TODO other task\n  project:: [[Beta]]\n",
        ),
        (
            "pages/T-1.md",
            "---\ntags: [Ticket]\nproject: \"[[Alpha]]\"\n---\n- details\n",
        ),
        (
            "pages/T-2.md",
            "---\ntags: [Ticket]\n---\n- mentions [[Alpha]] in body\n",
        ),
        (
            "pages/T-3.md",
            "---\ntags: [Ticket]\nproject: \"[[Beta]]\"\n---\n- unrelated\n",
        ),
        (
            "pages/Inbox.md",
            "- TODO prop wiki\n  project:: [[Alpha]]\n- TODO prop tag\n  project:: #Alpha\n- TODO prop plain\n  project:: Alpha\n- TODO body link [[Alpha]]\n- note mentioning [[Alpha]]\n- block ticket #Ticket\n  project:: [[Alpha]]\n- 1984\n  author:: [[Orwell]]\n- Dune\n  author:: Herbert\n",
        ),
    ] {
        let path = dir.path().join(p);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, t).unwrap();
    }
    let (g, _) = Graph::open(dir.path()).unwrap();
    let s = Schema::build(&g);
    let none = |_: &str| -> Vec<BlockKey> { vec![] };

    let run_on = |page_name: &str, src: &str| {
        let pk = g.page_by_name(page_name).unwrap();
        let this = g.blocks_in_order(pk).unwrap().into_iter().last();
        let env = Env {
            graph: &g,
            schema: &s,
            this,
            search: &none,
        };
        match run(&env, src, Limits::default()).unwrap() {
            Output::Text { text } => text,
            Output::Items { items } => items
                .iter()
                .map(|r| name(&g, *r))
                .collect::<Vec<_>>()
                .join(","),
            other => panic!("{other:?}"),
        }
    };

    // Implicit `return` (single-line, multi-line, leading comment) + `current` + smart ref `eq`.
    assert_eq!(
        run_on("Alpha", "tasks():where{ project = current }:sort('name')"),
        "TODO prop plain,TODO prop tag,TODO prop wiki"
    );
    assert_eq!(
        run_on(
            "Alpha",
            "-- multiline without return\ntasks()\n  :where{ page = current }"
        ),
        "TODO local task"
    );
    assert_eq!(
        run_on("Alpha", "tasks():where{ project = 'Alpha' }:count()"),
        "3"
    );

    // `:linking(current)` works for tasks (blocks) and objects (both pages and blocks).
    assert_eq!(
        run_on("Alpha", "tasks():linking(current):sort('name')"),
        "TODO body link [[Alpha]],TODO prop tag,TODO prop wiki"
    );
    assert_eq!(
        run_on("Alpha", "objects('Ticket'):linking(current):sort('name')"),
        "block ticket #Ticket,T-1,T-2"
    );

    // From inside a Ticket page: find sibling tickets of the same project.
    assert_eq!(
        run_on(
            "T-1",
            "objects('Ticket'):where{ project = current.project, name = { ne = current } }:sort('name')"
        ),
        "block ticket #Ticket"
    );
    assert_eq!(
        run_on("T-2", "tasks():linking(current.project):count()"),
        "0"
    );

    // Direct item traversal methods + `:tasks()`.
    assert_eq!(
        run_on("Alpha", "current:backlinks():tasks():sort('name')"),
        "TODO body link [[Alpha]],TODO prop tag,TODO prop wiki"
    );
    assert_eq!(
        run_on("Alpha", "this:parent():children():count()"),
        "2"
    );

    // Nested tables in `where` (1 and 2 hops, plus operators on target page).
    assert_eq!(
        run_on("Alpha", "blocks():where{ author = { country = 'UK' } }"),
        "1984"
    );
    assert_eq!(
        run_on(
            "Alpha",
            "blocks():where{ author = { country = { region = 'Europe' } } }"
        ),
        "1984"
    );
    assert_eq!(
        run_on(
            "Alpha",
            "blocks():where{ author = { country = { ne = 'US' } } }"
        ),
        "1984"
    );
}
