//! `ntpd <graph dir>` — a REPL over the core. Autosave and file watching run in the
//! background, as in the app. Blocks are addressed by their number in `show` output.

use ntpd_api::{BlockKey, BlockView, Core, EditCmd, Outcome, watch};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const HELP: &str = "\
pages | open <page> | today | show | find <text> | search <text> | back [page] | missing
add <text>            new block at the end of the page (creates the page)
after <n> <text>      new block after #n
set <n> <text>        replace the text of #n
split <n> <at>        Enter at offset <at> in #n
indent|outdent|up|down|join|del|ref <n>
rename <new name> | delpage
undo | redo | save | help | quit";

struct Repl {
    core: Arc<Mutex<Core>>,
    page: String,
    /// Blocks of the current page in `show` order.
    numbered: Vec<BlockKey>,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("import-logseq") {
        let [_, _, db, dir] = args.as_slice() else {
            eprintln!("usage: ntpd import-logseq <logseq graph>/db.sqlite <graph dir>");
            std::process::exit(2);
        };
        return import_logseq(db, dir);
    }
    let Some(dir) = args.get(1).cloned() else {
        eprintln!("usage: ntpd <graph dir> | ntpd import-logseq <db.sqlite> <graph dir>");
        std::process::exit(2);
    };
    let (core, warnings) = match Core::open(&dir) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("can't open {dir}: {e}");
            std::process::exit(1);
        }
    };
    for w in &warnings {
        eprintln!("warning: {}:{}: {}", w.path.display(), w.line, w.message);
    }
    let core = Arc::new(Mutex::new(core));

    let watched = Arc::clone(&core);
    let _watcher = watch(std::path::Path::new(&dir), move |paths| {
        let mut core = watched.lock().unwrap();
        match core.files_changed(&paths) {
            Ok(r) => {
                if !r.changed.is_empty() || !r.removed.is_empty() {
                    println!(
                        "\n[files] changed: {:?} removed: {:?}",
                        r.changed, r.removed
                    );
                }
                for c in r.conflicts {
                    println!("\n[files] {c}: changed on disk while edited here; keeping the edits");
                }
                for w in r.warnings {
                    println!("\n[files] {}:{}: {}", w.path.display(), w.line, w.message);
                }
            }
            Err(e) => println!("\n[files] error: {e}"),
        }
    })
    .map_err(|e| eprintln!("file watching is off: {e}"))
    .ok();

    let saver = Arc::clone(&core);
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(200));
            match saver.lock().unwrap().tick(Instant::now()) {
                Ok(Some(r)) if !r.written.is_empty() || !r.removed.is_empty() => {
                    println!("\n[saved] {:?} {:?}", r.written, r.removed)
                }
                Err(e) => println!("\n[save] error: {e}"),
                _ => {}
            }
        }
    });

    let today = core.lock().unwrap().journal_name(None).unwrap();
    let mut repl = Repl {
        core: Arc::clone(&core),
        page: today,
        numbered: vec![],
    };
    println!(
        "{} pages. `help` for commands.",
        core.lock().unwrap().pages().len()
    );
    repl.show();

    let stdin = std::io::stdin();
    loop {
        print!("{}> ", repl.page);
        std::io::stdout().flush().unwrap();
        let mut line = String::new();
        if stdin.lock().read_line(&mut line).unwrap() == 0 {
            break;
        }
        let line = line.trim();
        if line == "quit" || line == "q" {
            break;
        }
        if let Err(e) = repl.command(line) {
            println!("error: {e}");
        }
    }
    if let Err(e) = core.lock().unwrap().save() {
        eprintln!("save failed: {e}");
    }
}

impl Repl {
    fn command(&mut self, line: &str) -> Result<(), String> {
        let (cmd, rest) = line.split_once(' ').unwrap_or((line, ""));
        let rest = rest.trim();
        let mut core = self.core.lock().unwrap();
        let s = |e: ntpd_api::Error| e.to_string();
        let edit = |core: &mut Core, c: EditCmd| core.run(c).map_err(s);
        let outcome: Option<Outcome> = match cmd {
            "" => None,
            "help" | "?" => {
                println!("{HELP}");
                return Ok(());
            }
            "pages" => {
                for p in core.pages() {
                    println!("  {} ({:?})", p.name, p.kind);
                }
                return Ok(());
            }
            "open" => {
                self.page = rest.to_owned();
                None
            }
            "today" => {
                self.page = core.journal_name(None).map_err(s)?;
                None
            }
            "show" => None,
            "find" => {
                println!("  {}", core.find_pages(rest, 20).map_err(s)?.join(", "));
                return Ok(());
            }
            "search" => {
                for h in core.search(rest, 20).map_err(s)? {
                    let text: String = h
                        .snippet
                        .iter()
                        .map(|(t, m)| if *m { format!("[{t}]") } else { t.clone() })
                        .collect();
                    println!("  {}: {}", h.page, text.replace('\n', " "));
                }
                return Ok(());
            }
            "back" => {
                let page = if rest.is_empty() {
                    self.page.clone()
                } else {
                    rest.to_owned()
                };
                for g in core.backlinks(&page).map_err(s)? {
                    println!("  {}", g.page);
                    for b in &g.blocks {
                        print_tree(b, 2, &mut None);
                    }
                }
                return Ok(());
            }
            "missing" => {
                println!("  {}", core.missing_pages().map_err(s)?.join(", "));
                return Ok(());
            }
            "add" => Some(edit(
                &mut core,
                EditCmd::Append {
                    page: self.page.clone(),
                    content: rest.into(),
                },
            )?),
            "after" | "set" | "split" => {
                let (n, text) = rest.split_once(' ').unwrap_or((rest, ""));
                let block = self.block(n)?;
                Some(edit(
                    &mut core,
                    match cmd {
                        "after" => EditCmd::InsertAfter {
                            block,
                            content: text.into(),
                        },
                        "set" => EditCmd::SetContent {
                            block,
                            content: text.into(),
                        },
                        _ => EditCmd::Split {
                            block,
                            at: text.parse().map_err(|_| "offset?")?,
                        },
                    },
                )?)
            }
            "indent" | "outdent" | "up" | "down" | "join" | "del" | "ref" => {
                let block = self.block(rest)?;
                let c = match cmd {
                    "indent" => EditCmd::Indent { block },
                    "outdent" => EditCmd::Outdent { block },
                    "up" => EditCmd::MoveUp { block },
                    "down" => EditCmd::MoveDown { block },
                    "join" => EditCmd::Join { block },
                    "del" => EditCmd::Delete {
                        blocks: vec![block],
                    },
                    _ => EditCmd::RefBlock { block },
                };
                let out = edit(&mut core, c)?;
                if let Some(id) = &out.block_id {
                    println!("  (({id}))");
                }
                Some(out)
            }
            "rename" => {
                let out = edit(
                    &mut core,
                    EditCmd::RenamePage {
                        from: self.page.clone(),
                        to: rest.into(),
                    },
                )?;
                self.page = rest.to_owned();
                Some(out)
            }
            "delpage" => Some(edit(
                &mut core,
                EditCmd::DeletePage {
                    name: self.page.clone(),
                },
            )?),
            "undo" => Some(core.undo().map_err(s)?),
            "redo" => Some(core.redo().map_err(s)?),
            "save" => {
                let r = core.save().map_err(s)?;
                println!("  written {:?}, removed {:?}", r.written, r.removed);
                return Ok(());
            }
            _ => return Err(format!("unknown command {cmd:?}; try `help`")),
        };
        if let Some(o) = &outcome
            && o.changed.len() + o.removed.len() > 1
        {
            println!("  changed: {:?} removed: {:?}", o.changed, o.removed);
        }
        drop(core);
        self.show();
        Ok(())
    }

    fn block(&self, n: &str) -> Result<BlockKey, String> {
        let i: usize = n
            .trim_start_matches('#')
            .parse()
            .map_err(|_| format!("block number? got {n:?}"))?;
        self.numbered
            .get(i.wrapping_sub(1))
            .copied()
            .ok_or_else(|| format!("no block #{i}"))
    }

    fn show(&mut self) {
        let core = self.core.lock().unwrap();
        let page = match core.page(&self.page) {
            Ok(p) => p,
            Err(e) => return println!("error: {e}"),
        };
        let mut numbered = Some(Vec::new());
        if !page.exists {
            println!("  ({} doesn't exist yet; `add` creates it)", page.name);
        }
        for b in &page.blocks {
            print_tree(b, 0, &mut numbered);
        }
        self.numbered = numbered.unwrap();
    }
}

fn print_tree(b: &BlockView, depth: usize, numbered: &mut Option<Vec<BlockKey>>) {
    let label = match numbered {
        Some(n) => {
            n.push(b.key);
            format!("#{:<3}", n.len())
        }
        None => String::new(),
    };
    let indent = "  ".repeat(depth + 1);
    let id = b.id.as_ref().map(|i| format!(" ^{i}")).unwrap_or_default();
    let mut lines = b.content.lines();
    println!("{label}{indent}- {}{id}", lines.next().unwrap_or(""));
    let pad = " ".repeat(label.len());
    for l in lines {
        println!("{pad}{indent}  {l}");
    }
    for (k, v) in &b.properties {
        println!("{pad}{indent}  {k}:: {v}");
    }
    for c in &b.children {
        print_tree(c, depth + 1, numbered);
    }
}

fn import_logseq(db: &str, dir: &str) {
    match ntpd_logseq::import(std::path::Path::new(db), std::path::Path::new(dir)) {
        Ok(r) => {
            println!(
                "imported {} pages, {} journals, {} blocks, {} asset files into {dir}",
                r.pages, r.journals, r.blocks, r.assets
            );
            for s in &r.skipped {
                println!("skipped (page exists): {s}");
            }
            for w in &r.warnings {
                println!("warning: {w}");
            }
        }
        Err(e) => {
            eprintln!("import failed: {e}");
            std::process::exit(1);
        }
    }
}
