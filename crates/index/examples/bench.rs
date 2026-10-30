//! Rough timing on a generated graph: `cargo run --release -p ntpd-index --example bench -- <dir>`
//! (the directory is filled with pages if it has none).

use std::time::Instant;

fn main() {
    let root = std::path::PathBuf::from(std::env::args().nth(1).expect("graph dir"));
    if !root.join("pages").exists() {
        std::fs::create_dir_all(root.join("pages")).unwrap();
        for p in 0..2000 {
            let mut s = String::new();
            for b in 0..50 {
                s.push_str(&format!(
                    "- block {b} of page {p} links [[page {}]] #tag{}\n  - nested text {b}\n",
                    (p * 7 + b) % 2000,
                    b % 10
                ));
            }
            std::fs::write(root.join(format!("pages/page {p}.md")), s).unwrap();
        }
    }
    let t = Instant::now();
    let (g, _) = ntpd_model::Graph::open(&root).unwrap();
    println!("open: {:?} ({} pages)", t.elapsed(), g.pages().count());
    let t = Instant::now();
    let mut idx = ntpd_index::Index::open(&root.join(".ntpd/cache.db")).unwrap();
    let stats = idx.sync(&g).unwrap();
    println!("sync: {:?} ({stats:?})", t.elapsed());
    let t = Instant::now();
    let n = idx.backlinks("page 42").unwrap().len();
    println!("backlinks: {:?} ({n})", t.elapsed());
    let t = Instant::now();
    let n = idx.search("nested 4", 50).unwrap().len();
    println!("search: {:?} ({n})", t.elapsed());
}
