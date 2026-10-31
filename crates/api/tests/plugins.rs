use ntpd_api::{Core, PluginCtx};
use std::collections::HashMap;
use std::path::Path;

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

const MANIFEST: &str = r#"
name = "Задачи"
version = "1.0"
description = "Пометить блок"
permissions = ["write"]
[keymap.editing]
"mod+shift+d" = "mark.done"
"#;

const MAIN: &str = r#"
plugin.command{ id = "done", title = "Готово", context = "editing", label = "✓",
  run = function(ctx) set_content(ctx.block, content(ctx.block) .. " ✓") return "отмечено" end }
"#;

#[test]
fn plugins_run_only_while_trusted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pages/Inbox.md", "- milk\n");
    write(root, ".ntpd/plugins/mark/plugin.toml", MANIFEST);
    write(root, ".ntpd/plugins/mark/main.lua", MAIN);
    write(root, ".ntpd/plugins/Bad Name/plugin.toml", "");
    write(
        root,
        ".ntpd/plugins/broken/plugin.toml",
        "permissions = [\"root\"]\n",
    );
    let (mut core, _) = Core::open(root).unwrap();

    let ps = core.plugins();
    let ids: Vec<_> = ps.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, ["Bad Name", "broken", "mark"]);
    assert!(ps[0].error.as_deref().unwrap().contains("folder name"));
    assert!(
        ps[1]
            .error
            .as_deref()
            .unwrap()
            .contains("unknown permission")
    );
    let mark = &ps[2];
    assert_eq!(
        (mark.name.as_str(), mark.permissions.clone()),
        ("Задачи", vec!["write".to_owned()])
    );
    assert!(
        !mark.enabled && !mark.changed && mark.commands.is_empty(),
        "nothing runs untrusted"
    );
    assert_eq!(mark.keymap["editing"]["mod+shift+d"], "mark.done");

    let block = core.page("Inbox").unwrap().blocks[0].key;
    let ctx = || PluginCtx {
        context: "editing".into(),
        block: Some(block),
        ..PluginCtx::default()
    };
    assert!(core.run_plugin_command("mark.done", ctx()).is_err());

    core.set_trusted_plugins(HashMap::from([("mark".to_owned(), mark.hash.clone())]));
    let mark = core.plugins().pop().unwrap();
    assert!(mark.enabled && mark.error.is_none());
    assert_eq!(mark.commands[0].id, "done");
    assert_eq!(mark.commands[0].label.as_deref(), Some("✓"));

    let run = core.run_plugin_command("mark.done", ctx()).unwrap();
    assert_eq!(run.message.as_deref(), Some("отмечено"));
    assert_eq!(run.outcome.changed, ["Inbox"]);
    assert_eq!(core.page("Inbox").unwrap().blocks[0].content, "milk ✓");
    core.undo().unwrap();
    assert_eq!(
        core.page("Inbox").unwrap().blocks[0].content,
        "milk",
        "one undo step"
    );

    // A pull changes the plugin: off until trusted again.
    write(
        root,
        ".ntpd/plugins/mark/main.lua",
        &MAIN.replace("✓\"", "✔\""),
    );
    let mark = core.plugins().pop().unwrap();
    assert!(!mark.enabled && mark.changed && mark.commands.is_empty());
    let e = core
        .run_plugin_command("mark.done", ctx())
        .unwrap_err()
        .to_string();
    assert!(e.contains("not trusted"), "{e}");
    assert!(core.run_plugin_command("../x.y", ctx()).is_err());
}

const DRAWS: &str = r#"
plugin.view{ name = "Count", render = function(q, ctx) return ui.text(#q:collect() .. " шт.") end }
plugin.view{ name = "Tile", kind = "card", render = function(obj, ctx) return ui.title("★ " .. obj.name) end }
plugin.code_block{ lang = "shout", render = function(src, ctx)
  return ui.button(string.upper(src), { on_click = function() set_content(this, "```shout\ndone\n```") end }) end }
plugin.property{ name = "dots", render = function(value, ctx) return ui.text(string.rep("•", tonumber(value) or 0)) end }
"#;

#[test]
fn plugins_draw_views_code_and_properties() {
    use ntpd_api::ViewTarget;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "pages/Book.md",
        "---\nkind: type\nviews: { card: Tile }\n---\n",
    );
    write(root, "pages/Dune.md", "---\ntags: [Book]\n---\n");
    write(
        root,
        "pages/Shelf.md",
        "- ```query view=Count\n  return objects(\"Book\")\n  ```\n- ```query view=gallery\n  return objects(\"Book\")\n  ```\n- ```shout\n  hi\n  ```\n",
    );
    write(
        root,
        ".ntpd/plugins/draw/plugin.toml",
        "permissions = [\"write\"]\n",
    );
    write(root, ".ntpd/plugins/draw/main.lua", DRAWS);
    let (mut core, _) = Core::open(root).unwrap();
    let blocks: Vec<_> = core
        .page("Shelf")
        .unwrap()
        .blocks
        .iter()
        .map(|b| b.key)
        .collect();

    // Untrusted: nothing of it draws.
    assert!(core.query(blocks[0]).unwrap().custom.is_none());
    assert!(core.code_block(blocks[2]).unwrap().is_none());

    let hash = core.plugins()[0].hash.clone();
    core.set_trusted_plugins(HashMap::from([("draw".to_owned(), hash)]));
    let info = core.plugins().remove(0);
    assert_eq!(
        (
            info.views.len(),
            info.code_blocks.clone(),
            info.properties.clone()
        ),
        (2, vec!["shout".to_owned()], vec!["dots".to_owned()])
    );

    let custom = core.query(blocks[0]).unwrap().custom.unwrap();
    assert_eq!(
        (custom.view.as_str(), custom.error.clone()),
        ("Count", None)
    );
    assert_eq!(custom.nodes[0]["props"]["text"], "1 шт.");

    let q = serde_json::to_value(core.query(blocks[1]).unwrap()).unwrap();
    assert_eq!(
        q["result"]["items"][0]["card"]["node"]["props"]["text"], "★ Dune",
        "a type's card from the plugin"
    );

    let code = core.code_block(blocks[2]).unwrap().unwrap();
    assert_eq!(code.nodes[0]["props"]["label"], "HI");
    core.view_event(
        ViewTarget::Code { block: blocks[2] },
        0,
        serde_json::Value::Null,
    )
    .unwrap();
    assert_eq!(
        core.page("Shelf").unwrap().blocks[2].content,
        "```shout\ndone\n```"
    );

    let p = core
        .render_property("draw.dots", "rating", Some("3".into()))
        .unwrap()
        .unwrap();
    assert_eq!(p.nodes[0]["props"]["text"], "•••");
    assert!(
        core.render_property("other.dots", "rating", None)
            .unwrap()
            .is_none()
    );
}
