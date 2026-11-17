use ntpd_index::{BlockRef, Index, SyncStats};
use ntpd_model::{Graph, Op, edit};
use std::path::Path;

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn at(page: &str, pos: usize) -> BlockRef {
    BlockRef {
        page: page.into(),
        pos,
    }
}

fn sample(root: &Path) {
    write(
        root,
        "pages/Dune.md",
        "- Прочитать «Дюну» ^k3f9x2\n  author:: [[Frank Herbert]]\n  - пряность и черви #sf\n",
    );
    write(root, "pages/Frank Herbert.md", "- автор [[Dune]]\n");
    write(
        root,
        "journals/2026-10-30.md",
        "- читаю [[dune]] ((k3f9x2))\n- `[[not a ref]]`\n- про #[[Frank Herbert]]\n",
    );
}

#[test]
fn queries() {
    let dir = tempfile::tempdir().unwrap();
    sample(dir.path());
    let (g, _) = Graph::open(dir.path()).unwrap();
    let mut idx = Index::in_memory().unwrap();
    assert_eq!(
        idx.sync(&g).unwrap(),
        SyncStats {
            updated: 3,
            removed: 0
        }
    );

    assert_eq!(
        idx.backlinks("DUNE").unwrap(),
        [at("2026-10-30", 0), at("Frank Herbert", 0)]
    );
    assert_eq!(
        idx.backlinks("frank herbert").unwrap(),
        [at("2026-10-30", 2), at("Dune", 0)]
    );
    assert_eq!(
        idx.block_backlinks(&"k3f9x2".to_owned().try_into().unwrap())
            .unwrap(),
        [at("2026-10-30", 0)]
    );
    assert_eq!(idx.missing_pages().unwrap(), ["sf"]);

    let hits = idx.search("черв", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].block, at("Dune", 1));
    assert!(
        hits[0].snippet.contains(&("черви".to_owned(), true)),
        "{:?}",
        hits[0].snippet
    );
    let key = hits[0].block.resolve(&g).unwrap();
    assert_eq!(g.block(key).unwrap().content, "пряность и черви #sf");
    assert!(idx.search("\"unbalanced OR", 10).unwrap().is_empty());
    assert!(idx.search("   ", 10).unwrap().is_empty());

    assert_eq!(idx.find_pages("her", 10).unwrap(), ["Frank Herbert"]);
    assert_eq!(idx.find_pages("e", 10).unwrap(), ["Dune", "Frank Herbert"]);
    assert_eq!(idx.find_pages("2026", 10).unwrap(), ["2026-10-30"]);
    assert_eq!(idx.find_pages("%", 10).unwrap(), Vec::<String>::new());
    // Referred to, no file yet: still a page to find.
    assert_eq!(idx.find_pages("SF", 10).unwrap(), ["sf"]);

    assert_eq!(idx.find_tags("s", 10).unwrap(), ["sf"]);
    assert_eq!(
        idx.find_tags("", 10).unwrap(),
        ["sf", "Dune", "Frank Herbert"]
    );
}

#[test]
fn board_refs_are_not_pages() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "pages/Note.md",
        "- [[board:Plan]]\n- link\n  board:: [[board:Other]]\n",
    );
    let (g, _) = Graph::open(dir.path()).unwrap();
    let mut idx = Index::in_memory().unwrap();
    idx.sync(&g).unwrap();
    assert!(idx.missing_pages().unwrap().is_empty());
    assert!(idx.find_pages("plan", 10).unwrap().is_empty());
    assert!(idx.backlinks("Plan").unwrap().is_empty());
    assert!(idx.backlinks("board:Plan").unwrap().is_empty());
    assert!(idx.backlinks("Other").unwrap().is_empty());
}

#[test]
fn finds_pages_only_referred_to() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "journals/2026-11-09.md",
        "- поставить [[Arch Linux]]\n- снова [[arch linux]]\n",
    );
    let (g, _) = Graph::open(dir.path()).unwrap();
    let mut idx = Index::in_memory().unwrap();
    idx.sync(&g).unwrap();
    assert_eq!(idx.find_pages("arch", 10).unwrap(), ["Arch Linux"]);
    assert_eq!(idx.find_pages("linux", 10).unwrap(), ["Arch Linux"]);
}

#[test]
fn follows_changes() {
    let dir = tempfile::tempdir().unwrap();
    sample(dir.path());
    let (mut g, _) = Graph::open(dir.path()).unwrap();
    let mut idx = Index::in_memory().unwrap();
    idx.sync(&g).unwrap();
    g.take_changes();

    let fh = g.page_by_name("Frank Herbert").unwrap();
    g.transact(edit::append(&g, fh, "ещё про [[Dune]]").unwrap().ops)
        .unwrap();
    idx.update(&mut g).unwrap();
    assert_eq!(idx.backlinks("dune").unwrap().len(), 3);

    let dune = g.page_by_name("dune").unwrap();
    g.transact(vec![Op::DeletePage { page: dune }]).unwrap();
    idx.update(&mut g).unwrap();
    assert!(idx.search("пряность", 10).unwrap().is_empty());
    assert!(idx.missing_pages().unwrap().contains(&"dune".to_owned()));

    g.undo().unwrap();
    idx.update(&mut g).unwrap();
    assert_eq!(idx.search("пряность", 10).unwrap().len(), 1);
}

#[test]
fn persistent_cache_reindexes_only_changes() {
    let dir = tempfile::tempdir().unwrap();
    sample(dir.path());
    let db = dir.path().join(".ntpd/cache.db");
    {
        let (g, _) = Graph::open(dir.path()).unwrap();
        assert_eq!(Index::open(&db).unwrap().sync(&g).unwrap().updated, 3);
    }
    write(dir.path(), "pages/Dune.md", "- changed\n");
    std::fs::remove_file(dir.path().join("pages/Frank Herbert.md")).unwrap();
    let (g, _) = Graph::open(dir.path()).unwrap();
    let mut idx = Index::open(&db).unwrap();
    assert_eq!(
        idx.sync(&g).unwrap(),
        SyncStats {
            updated: 1,
            removed: 1
        }
    );
    assert_eq!(idx.search("changed", 10).unwrap().len(), 1);
    assert_eq!(idx.sync(&g).unwrap(), SyncStats::default());
}
