//! Prints the canonical form of page files and parse warnings.
//!
//! `cargo run -p ntpd-syntax --example fmt -- page.md…`  — canonical text to stdout
//! `cargo run -p ntpd-syntax --example fmt -- --check dir/` — only report files that would change

use std::path::{Path, PathBuf};

fn main() {
    let mut check = false;
    let mut files = Vec::new();
    for arg in std::env::args().skip(1) {
        if arg == "--check" {
            check = true;
        } else {
            collect(Path::new(&arg), &mut files);
        }
    }
    let mut changed = 0;
    for f in &files {
        let src = match std::fs::read_to_string(f) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("{}: {e}", f.display());
                continue;
            }
        };
        let parsed = ntpd_syntax::parse(&src);
        for w in &parsed.warnings {
            eprintln!("{}:{}: {:?}", f.display(), w.line, w.kind);
        }
        let out = ntpd_syntax::serialize(&parsed.page);
        if check {
            if out != src {
                changed += 1;
                println!("{}", f.display());
            }
        } else {
            print!("{out}");
        }
    }
    if check {
        eprintln!("{changed} of {} files not canonical", files.len());
    }
}

fn collect(p: &Path, out: &mut Vec<PathBuf>) {
    if p.is_dir() {
        let mut entries: Vec<_> = std::fs::read_dir(p)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .collect();
        entries.sort();
        for e in entries {
            collect(&e, out);
        }
    } else if p.extension().is_some_and(|e| e == "md") {
        out.push(p.to_owned());
    }
}
