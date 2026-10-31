//! Two devices syncing through a bare repository on disk.

use ntpd_vcs::{FileState, MergeKind, Mode, Repo, SyncConfig};
use std::fs;
use std::path::Path;

fn write(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}

fn read(root: &Path, rel: &str) -> String {
    fs::read_to_string(root.join(rel)).unwrap()
}

fn sync(r: &Repo) -> ntpd_vcs::MergeOutcome {
    r.commit(None, "sync").unwrap();
    r.fetch().unwrap();
    let out = r.merge().unwrap();
    r.push().unwrap();
    out
}

#[test]
fn two_devices_merge_by_blocks() {
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("remote.git");
    git2::Repository::init_bare(&remote).unwrap();
    let url = remote.to_str().unwrap();

    // Laptop starts the graph and pushes it.
    let a_root = tmp.path().join("a");
    fs::create_dir_all(&a_root).unwrap();
    let a = Repo::init(&a_root).unwrap();
    a.set_remote(Some(url)).unwrap();
    write(&a_root, "pages/Plan.md", "- one\n- two\n- three\n");
    let st = a.status().unwrap();
    assert_eq!(st.len(), 1);
    assert_eq!(st[0].state, FileState::New);
    sync(&a);
    assert!(a.status().unwrap().is_empty());
    assert_eq!(a.ahead_behind(), (0, 0));

    // Phone clones it.
    let b_root = tmp.path().join("b");
    let b = Repo::clone(url, &b_root).unwrap();
    assert_eq!(read(&b_root, "pages/Plan.md"), "- one\n- two\n- three\n");

    // Both edit different blocks of the same page and add to the end.
    write(
        &a_root,
        "pages/Plan.md",
        "- ONE\n- two\n- three\n- laptop\n",
    );
    write(&b_root, "pages/Plan.md", "- one\n- two\n- THREE\n- phone\n");
    write(&b_root, "pages/Other.md", "- new page\n");
    sync(&a);
    let out = sync(&b);
    assert_eq!(out.kind, MergeKind::Merged);
    assert!(out.conflicts.is_empty());
    assert_eq!(
        read(&b_root, "pages/Plan.md"),
        "- ONE\n- two\n- THREE\n- phone\n- laptop\n"
    );

    // The laptop gets it by fast-forward.
    let out = sync(&a);
    assert_eq!(out.kind, MergeKind::FastForward);
    assert!(out.changed.contains(&"pages/Plan.md".to_owned()));
    assert_eq!(read(&a_root, "pages/Other.md"), "- new page\n");

    // Same block on both: both versions kept and marked.
    write(
        &a_root,
        "pages/Plan.md",
        "- ONE from laptop\n- two\n- THREE\n- phone\n- laptop\n",
    );
    write(
        &b_root,
        "pages/Plan.md",
        "- ONE from phone\n- two\n- THREE\n- phone\n- laptop\n",
    );
    sync(&a);
    let out = sync(&b);
    assert_eq!(out.conflicts, vec!["pages/Plan.md".to_owned()]);
    let text = read(&b_root, "pages/Plan.md");
    assert!(text.starts_with(
        "- ONE from phone\n  conflict:: 1 ours\n- ONE from laptop\n  conflict:: 1 theirs\n"
    ));
    assert!(b.status().unwrap().is_empty(), "the merge is committed");

    // Uncommitted edits are never overwritten.
    write(&a_root, "pages/Plan.md", "- local, not committed\n");
    a.fetch().unwrap();
    assert!(matches!(a.merge(), Err(ntpd_vcs::Error::Dirty(p)) if p == ["pages/Plan.md"]));
    assert_eq!(read(&a_root, "pages/Plan.md"), "- local, not committed\n");
}

#[test]
fn config_round_trip() {
    let tmp = tempfile::tempdir().unwrap();
    write(tmp.path(), ".ntpd/config.toml", "[keys]\nx = \"y\"\n");
    assert_eq!(SyncConfig::load(tmp.path()), SyncConfig::default());
    let c = SyncConfig {
        mode: Mode::Auto,
        interval: 60,
        ..Default::default()
    };
    c.save(tmp.path()).unwrap();
    assert_eq!(SyncConfig::load(tmp.path()), c);
    assert!(read(tmp.path(), ".ntpd/config.toml").contains("[keys]"));
}

#[test]
fn boards_merge_by_elements() {
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("remote.git");
    git2::Repository::init_bare(&remote).unwrap();
    let url = remote.to_str().unwrap();
    let a_root = tmp.path().join("a");
    fs::create_dir_all(&a_root).unwrap();
    let a = Repo::init(&a_root).unwrap();
    a.set_remote(Some(url)).unwrap();
    let card = r#"{"id":"aaaaaa","type":"card","text":"plan"}"#;
    write(&a_root, "boards/B.board", &format!("{card}\n"));
    sync(&a);
    let b_root = tmp.path().join("b");
    let b = Repo::clone(url, &b_root).unwrap();

    // Moved on one device, retitled on the other, and each added something on the same line.
    write(
        &a_root,
        "boards/B.board",
        "{\"id\":\"aaaaaa\",\"type\":\"card\",\"x\":300,\"text\":\"plan\"}\n{\"id\":\"bbbbbb\",\"type\":\"sticky\"}\n",
    );
    write(
        &b_root,
        "boards/B.board",
        "{\"id\":\"aaaaaa\",\"type\":\"card\",\"text\":\"plan!\"}\n{\"id\":\"bbbbbc\",\"type\":\"text\"}\n",
    );
    sync(&a);
    let out = sync(&b);
    assert_eq!(out.kind, MergeKind::Merged);
    assert!(out.conflicts.is_empty());
    assert_eq!(
        read(&b_root, "boards/B.board"),
        "{\"id\":\"aaaaaa\",\"type\":\"card\",\"x\":300,\"text\":\"plan!\"}\n{\"id\":\"bbbbbb\",\"type\":\"sticky\"}\n{\"id\":\"bbbbbc\",\"type\":\"text\"}\n"
    );
}
