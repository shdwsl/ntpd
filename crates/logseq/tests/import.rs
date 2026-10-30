//! Import from a small hand-made Logseq DB: DataScript storage in the same shape Logseq writes.

use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::Path;

const U_PAGE: &str = "00000000-0000-0000-0000-000000000001";
const U_TARGET: &str = "00000000-0000-0000-0000-000000000002";
const U_TAG: &str = "00000000-0000-0000-0000-000000000003";
const U_ASSET: &str = "00000000-0000-0000-0000-000000000004";

fn kw(s: &str) -> Value {
    json!(format!("~:{s}"))
}

fn d(e: i64, a: &str, v: Value) -> Value {
    json!([e, format!("~:{a}"), v, 536870913])
}

fn uuid(u: &str) -> Value {
    json!(format!("~u{u}"))
}

/// Writes a DB whose eavt tree is one branch over two leaves, plus a tail transaction.
fn make_db(path: &Path) {
    let datoms = vec![
        // properties and statuses (built-in idents)
        d(10, "db/ident", kw("logseq.property/status.todo")),
        d(11, "db/ident", kw("logseq.property/status.done")),
        d(20, "db/ident", kw("user.property/where-abc")),
        d(20, "block/name", json!("where")),
        d(20, "block/title", json!("Where")),
        d(20, "db/valueType", kw("db.type/ref")),
        d(20, "db/cardinality", kw("db.cardinality/one")),
        d(20, "logseq.property/type", json!("default")),
        d(21, "block/title", json!("Office")),
        d(21, "block/page", json!(20)),
        d(21, "block/parent", json!(20)),
        d(21, "block/closed-value-property", json!(20)),
        // a user tag
        d(30, "db/ident", kw("user.class/Book-xyz")),
        d(30, "block/name", json!("book")),
        d(30, "block/title", json!("Book")),
        d(30, "block/uuid", uuid(U_TAG)),
        // a page with blocks
        d(100, "block/name", json!("reading")),
        d(100, "block/title", json!("Reading")),
        d(100, "block/uuid", uuid(U_PAGE)),
        d(101, "block/page", json!(100)),
        d(101, "block/parent", json!(100)),
        d(101, "block/order", json!("a1")),
        d(101, "block/title", json!("Dune")),
        d(101, "block/tags", json!(30)),
        d(101, "block/uuid", uuid(U_TARGET)),
        d(101, "logseq.property/status", json!(11)),
        d(101, "user.property/where-abc", json!(21)),
        d(102, "block/page", json!(100)),
        d(102, "block/parent", json!(101)),
        d(102, "block/order", json!("a0")),
        d(102, "block/title", json!("echo hi")),
        d(102, "logseq.property.node/display-type", json!("code")),
        d(102, "logseq.property.code/lang", json!("Shell")),
        d(103, "block/page", json!(100)),
        d(103, "block/parent", json!(100)),
        d(103, "block/order", json!("a0")),
        d(
            103,
            "block/title",
            json!(format!("first, see [[{U_ASSET}]]")),
        ),
        d(104, "block/page", json!(100)),
        d(104, "block/parent", json!(100)),
        d(104, "block/order", json!("a2")),
        d(104, "block/title", json!("deleted later")),
        // an asset
        d(110, "block/page", json!(100)),
        d(110, "block/parent", json!(100)),
        d(110, "block/order", json!("a3")),
        d(110, "block/title", json!("pic")),
        d(110, "block/uuid", uuid(U_ASSET)),
        d(110, "logseq.property.asset/type", json!("png")),
        // a journal referring to the block and the page
        d(200, "block/name", json!("oct 27th, 2026")),
        d(200, "block/title", json!("Oct 27th, 2026")),
        d(200, "block/journal-day", json!(20261027)),
        d(201, "block/page", json!(200)),
        d(201, "block/parent", json!(200)),
        d(201, "block/order", json!("a0")),
        d(
            201,
            "block/title",
            json!(format!(
                "read (({U_TARGET})) from [[{U_PAGE}]] #[[{U_TAG}]]"
            )),
        ),
    ];
    let (a, b) = datoms.split_at(datoms.len() / 2);
    let conn = Connection::open(path).unwrap();
    conn.execute(
        "CREATE TABLE kvs (addr INTEGER primary key, content TEXT, addresses JSON)",
        [],
    )
    .unwrap();
    let put = |addr: i64, content: Value, addresses: Option<Value>| {
        conn.execute(
            "INSERT INTO kvs VALUES (?, ?, ?)",
            rusqlite::params![addr, content.to_string(), addresses.map(|a| a.to_string())],
        )
        .unwrap();
    };
    put(0, json!(["^ ", "~:eavt", 10, "~:max-eid", 300]), None);
    put(
        10,
        json!(["^ ", "~:keys", [a.last(), b.last()]]),
        Some(json!([11, 12])),
    );
    put(11, json!(["^ ", "~:keys", a]), None);
    put(12, json!(["^ ", "~:keys", b]), None);
    // tail: retract block 104's title and page so it's gone
    put(
        1,
        json!([[
            [104, "~:block/title", "deleted later", -536870914],
            [104, "~:block/page", 100, -536870914]
        ]]),
        None,
    );
}

#[test]
fn imports_a_db_graph() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db.sqlite");
    make_db(&db);
    std::fs::create_dir(dir.path().join("assets")).unwrap();
    std::fs::write(dir.path().join(format!("assets/{U_ASSET}.png")), b"png").unwrap();
    let graph = dir.path().join("graph");

    let r = ntpd_logseq::import(&db, &graph).unwrap();
    assert_eq!((r.pages, r.journals, r.assets), (3, 1, 1), "{r:?}");
    assert!(r.warnings.is_empty(), "{:?}", r.warnings);

    let reading = std::fs::read_to_string(graph.join("pages/Reading.md")).unwrap();
    let journal = std::fs::read_to_string(graph.join("journals/2026-10-27.md")).unwrap();
    let id = journal.split("((").nth(1).unwrap()[..6].to_owned();
    assert_eq!(
        reading,
        format!(
            "- first, see ![pic](assets/{U_ASSET}.png)\n- DONE Dune #Book ^{id}\n  where:: Office\n  -\n    ```shell\n    echo hi\n    ```\n"
        )
    );
    assert_eq!(journal, format!("- read (({id})) from [[Reading]] #Book\n"));
    assert!(graph.join(format!("assets/{U_ASSET}.png")).exists());
    let tag = std::fs::read_to_string(graph.join("pages/Book.md")).unwrap();
    assert!(tag.contains("kind: type"), "{tag}");
    let prop = std::fs::read_to_string(graph.join("pages/Where.md")).unwrap();
    assert!(
        prop.contains("kind: property") && prop.contains("- Office"),
        "{prop}"
    );

    // Running it again changes nothing: every page is skipped.
    let again = ntpd_logseq::import(&db, &graph).unwrap();
    assert_eq!(
        (again.pages, again.journals, again.skipped.len()),
        (0, 0, 4)
    );
    assert_eq!(
        std::fs::read_to_string(graph.join("pages/Reading.md")).unwrap(),
        reading
    );
}
