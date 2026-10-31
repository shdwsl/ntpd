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
