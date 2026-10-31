use ntpd_model::{BlockKey, Graph};
use ntpd_query::{Change, CommandCtx, Env, Perms, describe, run_command};
use ntpd_schema::Schema;

fn graph() -> (tempfile::TempDir, Graph) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("journals/2026-10-30.md");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "- buy milk\n- read Dune\n").unwrap();
    std::fs::create_dir_all(dir.path().join("assets")).unwrap();
    std::fs::write(dir.path().join("assets/list.txt"), "one\ntwo\n").unwrap();
    let (g, _) = Graph::open(dir.path()).unwrap();
    (dir, g)
}

const MAIN: &str = r#"
plugin.command{ id = "shout", title = "Громко", context = "editing", label = "!",
  run = function(ctx)
    set_content(ctx.block, string.upper(content(ctx.block)))
    return "done"
  end }
plugin.command{ id = "count", title = "Сколько блоков",
  run = function(ctx) return tostring(blocks():count()) end }
plugin.command{ id = "file", title = "Файл",
  run = function(ctx) return fs.read("assets/list.txt") end }
plugin.command{ id = "save", title = "Сохранить",
  run = function(ctx) fs.write(ctx.context, "x") end }
"#;

fn with_env<T>(g: &Graph, f: impl FnOnce(&Env) -> T) -> T {
    let s = Schema::build(g);
    let search = |_: &str| -> Vec<BlockKey> { vec![] };
    f(&Env {
        graph: g,
        schema: &s,
        this: None,
        search: &search,
    })
}

fn root(g: &Graph) -> std::path::PathBuf {
    g.root().unwrap().to_path_buf()
}

fn first_block(g: &Graph) -> BlockKey {
    let p = g.page_by_name("2026-10-30").unwrap();
    g.blocks_in_order(p).unwrap()[0]
}

#[test]
fn describe_lists_commands() {
    let (_d, g) = graph();
    let c = with_env(&g, |env| describe(env, MAIN, &Perms::default())).unwrap();
    let ids: Vec<_> = c.commands.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, ["shout", "count", "file", "save"]);
    assert_eq!(c.commands[0].context, "editing");
    assert_eq!(c.commands[0].label.as_deref(), Some("!"));
    assert_eq!(c.commands[1].context, "global");

    let bad = with_env(&g, |env| {
        describe(
            env,
            r#"plugin.command{ id = "x", title = "X", context = "nowhere", run = print }"#,
            &Perms::default(),
        )
    });
    assert!(bad.unwrap_err().contains("context"));
    let early = with_env(&g, |env| {
        describe(
            env,
            r#"fs.read("assets/list.txt")"#,
            &Perms {
                fs: Some((root(&g), root(&g).join(".ntpd/plugin-data/p"))),
                ..Perms::default()
            },
        )
    });
    assert!(
        early.unwrap_err().contains("only for commands"),
        "the main chunk can't touch files"
    );
}

#[test]
fn permissions_are_enforced() {
    let (_d, g) = graph();
    let b = first_block(&g);
    let ctx = CommandCtx {
        context: "editing".into(),
        block: Some(b),
        ..CommandCtx::default()
    };
    let run = |perms: &Perms, id: &str| with_env(&g, |env| run_command(env, MAIN, perms, id, &ctx));

    // write: the edit is recorded, not made; what it returned comes back.
    let (changes, said) = run(
        &Perms {
            write: true,
            ..Perms::default()
        },
        "shout",
    )
    .unwrap();
    assert_eq!(said.as_deref(), Some("done"));
    assert!(
        matches!(&changes[..], [Change::Block { block, content, .. }] if *block == b && content == "BUY MILK")
    );
    assert!(
        run(&Perms::default(), "shout")
            .unwrap_err()
            .contains("`write`")
    );

    // read: the graph beyond what it was handed.
    assert_eq!(
        run(
            &Perms {
                read: true,
                ..Perms::default()
            },
            "count"
        )
        .unwrap()
        .1
        .as_deref(),
        Some("2")
    );
    assert!(
        run(&Perms::default(), "count")
            .unwrap_err()
            .contains("`read`")
    );

    // fs: reads in the graph, writes only into its data folder.
    let fs = Perms {
        fs: Some((root(&g), root(&g).join(".ntpd/plugin-data/p"))),
        ..Perms::default()
    };
    assert_eq!(run(&fs, "file").unwrap().1.as_deref(), Some("one\ntwo\n"));
    assert!(run(&Perms::default(), "file").unwrap_err().contains("`fs`"));
    assert!(
        run(&fs, "save")
            .unwrap_err()
            .contains("only into its folder")
    );
    let save = r#"plugin.command{ id = "s", title = "S", run = function() fs.write(".ntpd/plugin-data/p/state.json", "{}") end }"#;
    with_env(&g, |env| run_command(env, save, &fs, "s", &ctx)).unwrap();
    assert_eq!(
        std::fs::read_to_string(root(&g).join(".ntpd/plugin-data/p/state.json")).unwrap(),
        "{}"
    );

    // net: refused without it, and only to its hosts with it.
    let get = r#"plugin.command{ id = "g", title = "G", run = function() return http.request{ url = "https://example.org/" }.body end }"#;
    assert!(
        with_env(&g, |env| run_command(
            env,
            get,
            &Perms::default(),
            "g",
            &ctx
        ))
        .unwrap_err()
        .contains("`net`")
    );
    let net = Perms {
        net: Some(vec!["api.example.com".into()]),
        ..Perms::default()
    };
    assert!(
        with_env(&g, |env| run_command(env, get, &net, "g", &ctx))
            .unwrap_err()
            .contains("not among")
    );
    assert!(
        run(&Perms::default(), "nope")
            .unwrap_err()
            .contains("no command")
    );
}

/// Goes to the network: `cargo test -p ntpd-query --test plugins -- --ignored`.
#[test]
#[ignore]
fn net_reaches_allowed_hosts() {
    let (_d, g) = graph();
    let get = r#"plugin.command{ id = "g", title = "G", run = function()
      local r = http.request{ url = "https://example.com/", headers = { ["user-agent"] = "ntpd" } }
      return r.status .. " " .. tostring(#r.body > 100)
    end }"#;
    let net = Perms {
        net: Some(vec!["example.com".into()]),
        ..Perms::default()
    };
    let said = with_env(&g, |env| {
        run_command(env, get, &net, "g", &CommandCtx::default())
    })
    .unwrap();
    assert_eq!(said.1.as_deref(), Some("200 true"));
}

const DRAW: &str = r#"
plugin.view{ name = "Shelf", render = function(q, ctx) return ui.text(tostring(#q:collect())) end, css = ".x { color: red; background: url(http://t) }" }
plugin.view{ name = "Tile", kind = "card", render = function(obj, ctx) return ui.title(obj.name) end }
plugin.code_block{ lang = "Chart", render = function(src, ctx)
  return ui.row{ ui.text(src), ui.button("+", { on_click = function() set_content(this, "changed") end }) } end }
plugin.property{ name = "stars", render = function(value, ctx) return ui.text(ctx.key .. "=" .. (value or "")) end }
"#;

#[test]
fn plugins_draw() {
    use ntpd_query::{ItemRef, PluginFn, ViewInput, plugin_event, render_plugin};
    let (_d, g) = graph();
    let b = first_block(&g);
    let c = with_env(&g, |env| describe(env, DRAW, &Perms::default())).unwrap();
    assert_eq!(
        c.views
            .iter()
            .map(|v| (v.name.as_str(), v.kind.as_str()))
            .collect::<Vec<_>>(),
        [("Shelf", "collection"), ("Tile", "card")]
    );
    assert_eq!(c.code_blocks, ["chart"]);
    assert_eq!(c.properties, ["stars"]);

    let draw = |what: PluginFn, input: ViewInput| {
        with_env(&g, |env| {
            render_plugin(env, DRAW, &Perms::default(), &what, &input)
        })
    };
    let (nodes, css) = draw(
        PluginFn::View("Shelf".into()),
        ViewInput::Collection(vec![ItemRef::Block(b)]),
    )
    .unwrap();
    assert_eq!(nodes[0]["props"]["text"], "1");
    assert!(
        css.contains("color: red") && !css.contains("url("),
        "CSS sanitized: {css}"
    );
    let (nodes, _) = draw(
        PluginFn::CodeBlock("chart".into()),
        ViewInput::Code("1 2 3".into()),
    )
    .unwrap();
    assert_eq!(nodes[0]["children"][0]["props"]["text"], "1 2 3");
    let (nodes, _) = draw(
        PluginFn::Property("stars".into()),
        ViewInput::Property {
            key: "rating".into(),
            value: Some("4".into()),
        },
    )
    .unwrap();
    assert_eq!(nodes[0]["props"]["text"], "rating=4");
    assert!(
        draw(
            PluginFn::View("Nope".into()),
            ViewInput::Code(String::new())
        )
        .is_err()
    );

    // A handler edits only with `write`.
    let event = |perms: &Perms| {
        let s = Schema::build(&g);
        let search = |_: &str| -> Vec<BlockKey> { vec![] };
        let env = Env {
            graph: &g,
            schema: &s,
            this: Some(b),
            search: &search,
        };
        plugin_event(
            &env,
            DRAW,
            perms,
            &PluginFn::CodeBlock("chart".into()),
            &ViewInput::Code("x".into()),
            0,
            0,
            serde_json::Value::Null,
        )
    };
    assert!(event(&Perms::default()).unwrap_err().contains("`write`"));
    let changes = event(&Perms {
        write: true,
        ..Perms::default()
    })
    .unwrap();
    assert!(matches!(&changes[..], [Change::Block { content, .. }] if content == "changed"));
}
