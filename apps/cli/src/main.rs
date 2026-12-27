//! `ntpd` — the graph from the terminal, in the Unix way: one subcommand per action, data on
//! stdout one item per line (or `--json`), messages on stderr, exit status 0 / 1 (failed) /
//! 2 (usage). Text to add can come on stdin. `ntpd repl` is the interactive shell.

mod board;
mod mcp;
mod repl;
mod tagged;
mod voice;

use clap::{CommandFactory, Parser, Subcommand, ValueEnum};
use ntpd_api::{BlockView, Core, EditCmd, PageView, QueryResult};
use std::fmt::Display;
use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const AFTER_HELP: &str = "\
The graph is the first of: --graph, $NTPD_GRAPH, the graph the current directory is in (a
folder with .ntpd/), the graph last opened in the app.

Pages default to today's journal; journals are named YYYY-MM-DD.";

#[derive(Parser)]
#[command(name = "ntpd", version, about = "Notes graph from the terminal", after_help = AFTER_HELP)]
struct Cli {
    /// Graph folder
    #[arg(short, long, global = true, env = "NTPD_GRAPH", value_name = "DIR")]
    graph: Option<PathBuf>,
    /// Print data as JSON
    #[arg(long, global = true)]
    json: bool,
    /// Report problems found while loading the graph
    #[arg(short, long, global = true)]
    verbose: bool,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// List page names, one per line
    #[command(visible_alias = "ls")]
    Pages {
        /// Only journals
        #[arg(short, long, conflicts_with = "no_journals")]
        journals: bool,
        /// Leave journals out
        #[arg(short = 'J', long)]
        no_journals: bool,
    },
    /// Print a page as Markdown
    Cat { page: Option<String> },
    /// Print the path of a page's file (where it would be if it doesn't exist yet)
    Path { page: Option<String> },
    /// Open a page's file in $VISUAL or $EDITOR, creating the page if needed
    Edit { page: Option<String> },
    /// Add blocks at the end of a page: the arguments as one block, or stdin (an outline or
    /// paragraphs become several blocks)
    Add {
        /// Page to add to
        #[arg(short, long)]
        page: Option<String>,
        text: Vec<String>,
    },
    /// Full-text search over blocks: `page<TAB>excerpt` per hit
    Search {
        #[arg(required = true)]
        query: Vec<String>,
        #[arg(short = 'n', long, default_value_t = 50)]
        limit: usize,
    },
    /// Page names matching the text
    Find {
        #[arg(required = true)]
        query: Vec<String>,
        #[arg(short = 'n', long, default_value_t = 50)]
        limit: usize,
    },
    /// Blocks referring to a page: `page<TAB>first line` per block
    #[command(visible_alias = "refs")]
    Backlinks { page: Option<String> },
    /// Pages referred to that don't exist
    Missing,
    /// Blocks with a tag, as work items: `page<TAB>path<TAB>status<TAB>first line`
    Tagged {
        tag: String,
        /// Which ones: open (not DONE or CANCELED), closed or all
        #[arg(short, long, value_enum, default_value_t = tagged::Which::Open)]
        which: tagged::Which,
    },
    /// Run a Lua query (from the argument, or stdin when it's `-` or left out)
    Query { source: Option<String> },
    /// Rename a page and rewrite references to it
    #[command(visible_alias = "mv")]
    Rename { from: String, to: String },
    /// Delete pages
    Rm {
        #[arg(required = true)]
        pages: Vec<String>,
    },
    /// Commit changes, pull and merge, push (as the app's sync)
    Sync,
    /// Print problems in the graph's files; fails if there are any
    Check,
    /// Remove files in `assets/` not referenced by any page or board
    Gc {
        /// List unused assets without deleting them
        #[arg(long)]
        dry_run: bool,
    },
    /// Import another app's notes into the graph (created if missing); existing pages are kept
    Import {
        #[arg(value_enum)]
        from: Source,
        /// Logseq: graph folder or db.sqlite; VoiceMemos: optional Recordings folder (defaults to macOS iCloud Voice Memos)
        path: Option<PathBuf>,
    },
    /// Interactive shell over the graph
    Repl,
    /// Model Context Protocol server on stdio, for agents (tagged blocks, pages, search)
    Mcp,
    /// Print a shell completion script
    Completions {
        #[arg(value_enum)]
        shell: Shell,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum Source {
    /// Logseq DB graph
    Logseq,
    /// Apple Voice Memos (iPhone / macOS iCloud Recordings)
    VoiceMemos,
}

#[derive(Clone, Copy, ValueEnum)]
enum Shell {
    Bash,
    Zsh,
    Fish,
    Elvish,
    Powershell,
    Nushell,
}

type Res<T = ()> = Result<T, String>;

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("ntpd: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Res<ExitCode> {
    let json = cli.json;
    match cli.cmd {
        Cmd::Completions { shell } => {
            completions(shell);
            return Ok(ExitCode::SUCCESS);
        }
        Cmd::Import {
            from: Source::Logseq,
            path,
        } => {
            let path = path.ok_or("path to Logseq graph folder or db.sqlite is required")?;
            let dir = match cli.graph {
                Some(d) => d,
                None => find_graph(None)?,
            };
            return import_logseq(&path, &dir, json).map(|_| ExitCode::SUCCESS);
        }
        Cmd::Import {
            from: Source::VoiceMemos,
            path,
        } => {
            let dir = match cli.graph {
                Some(d) => d,
                None => find_graph(None)?,
            };
            return import_voice_memos(path.as_deref(), &dir, json).map(|_| ExitCode::SUCCESS);
        }
        Cmd::Mcp => {
            mcp::serve(cli.graph);
            return Ok(ExitCode::SUCCESS);
        }
        _ => {}
    }

    let dir = find_graph(cli.graph)?;
    let (mut core, warnings) = Core::open(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if cli.verbose {
        for w in &warnings {
            eprintln!("ntpd: {}", warning(w));
        }
    }
    let e = |e: ntpd_api::Error| e.to_string();
    let page_or_today = |core: &Core, page: Option<String>| match page {
        Some(p) => Ok(p),
        None => core.journal_name(None).map_err(e),
    };

    match cli.cmd {
        Cmd::Pages {
            journals,
            no_journals,
        } => {
            let pages: Vec<_> = core
                .pages()
                .into_iter()
                .filter(|p| match p.kind {
                    ntpd_api::PageKind::Journal => !no_journals,
                    ntpd_api::PageKind::Page => !journals,
                })
                .collect();
            if json {
                print_json(&pages);
            } else {
                pages.iter().for_each(|p| say(&p.name));
            }
        }
        Cmd::Cat { page } => {
            let name = page_or_today(&core, page)?;
            let view = existing(&core, &name)?;
            if json {
                print_json(&view);
            } else if let Some(view) = view {
                let g = core.graph();
                let key = g.page_by_name(&view.name).expect("page exists");
                let text =
                    ntpd_syntax::serialize(&g.page_to_syntax(key).map_err(|e| e.to_string())?);
                out(text.trim_end());
            }
        }
        Cmd::Path { page } => {
            let name = page_or_today(&core, page)?;
            say(file_of(&core, &name).display());
        }
        Cmd::Edit { page } => {
            let name = page_or_today(&core, page)?;
            if !core.page(&name).map_err(e)?.exists {
                core.run(EditCmd::Append {
                    page: name.clone(),
                    content: String::new(),
                })
                .map_err(e)?;
                core.save().map_err(e)?;
            }
            return edit(&file_of(&core, &name));
        }
        Cmd::Add { page, text } => {
            let page = page_or_today(&core, page)?;
            let text = if text.is_empty() {
                stdin()?
            } else {
                text.join(" ")
            };
            add(&mut core, &page, text.trim_end_matches('\n'))?;
            core.save().map_err(e)?;
        }
        Cmd::Search { query, limit } => {
            let hits = core.search(&query.join(" "), limit).map_err(e)?;
            if json {
                print_json(&hits);
            } else {
                let bold = color();
                for h in hits {
                    let text: String = h
                        .snippet
                        .iter()
                        .map(|(t, m)| match (*m, bold) {
                            (true, true) => format!("\x1b[1m{t}\x1b[0m"),
                            _ => t.clone(),
                        })
                        .collect();
                    say(format_args!("{}\t{}", h.page, one_line(&text)));
                }
            }
        }
        Cmd::Find { query, limit } => {
            let names = core.find_pages(&query.join(" "), limit).map_err(e)?;
            if json {
                print_json(&names);
            } else {
                names.iter().for_each(say);
            }
        }
        Cmd::Backlinks { page } => {
            let name = page_or_today(&core, page)?;
            let groups = core.backlinks(&name).map_err(e)?;
            if json {
                print_json(&groups);
            } else {
                for g in &groups {
                    for b in &g.blocks {
                        say(format_args!("{}\t{}", g.page, first_line(b)));
                    }
                }
            }
        }
        Cmd::Missing => {
            let names = core.missing_pages().map_err(e)?;
            if json {
                print_json(&names);
            } else {
                names.iter().for_each(say);
            }
        }
        Cmd::Tagged { tag, which } => {
            let items = tagged::list(&core, &tag, which)?;
            if json {
                print_json(&items);
            } else {
                for i in &items {
                    let path: Vec<String> = i.at.path.iter().map(usize::to_string).collect();
                    let first = i.text.lines().next().unwrap_or("").trim_start_matches("- ");
                    say(format_args!(
                        "{}\t{}\t{}\t{first}",
                        i.at.page,
                        path.join("."),
                        i.status.as_deref().unwrap_or("-"),
                    ));
                }
            }
        }
        Cmd::Query { source } => {
            let source = match source.as_deref() {
                None | Some("-") => stdin()?,
                Some(s) => s.to_owned(),
            };
            let result = core.run_query(&source, None);
            if let QueryResult::Error { message } = &result {
                return Err(message.clone());
            }
            if json {
                print_json(&result);
            } else {
                print_query(&result);
            }
        }
        Cmd::Rename { from, to } => {
            core.run(EditCmd::RenamePage { from, to }).map_err(e)?;
            core.save().map_err(e)?;
        }
        Cmd::Rm { pages } => {
            for name in pages {
                if !core.page(&name).map_err(e)?.exists {
                    return Err(format!("no page {name:?}"));
                }
                core.run(EditCmd::DeletePage { name }).map_err(e)?;
            }
            core.save().map_err(e)?;
        }
        Cmd::Sync => {
            let cell = std::sync::Mutex::new(Some(core));
            let r = ntpd_api::git::sync(&cell).map_err(e)?;
            if let Some(core) = cell.lock().unwrap().as_mut() {
                core.save().map_err(e)?;
            }
            if json {
                print_json(&r);
            } else {
                if r.committed {
                    eprintln!("committed");
                }
                for p in r.changed.iter().chain(&r.boards) {
                    eprintln!("updated: {p}");
                }
                for p in &r.removed {
                    eprintln!("removed: {p}");
                }
                for c in &r.merge.conflicts {
                    eprintln!("conflict: {c}");
                }
                if r.pushed {
                    eprintln!("pushed");
                }
                if !r.merge.conflicts.is_empty() {
                    return Ok(ExitCode::FAILURE);
                }
            }
        }
        Cmd::Check => {
            warnings.iter().for_each(|w| say(warning(w)));
            if !warnings.is_empty() {
                return Ok(ExitCode::FAILURE);
            }
        }
        Cmd::Gc { dry_run } => {
            let unused = core.unused_assets().map_err(|e| e.to_string())?;
            let total_bytes: u64 = unused.iter().map(|u| u.bytes).sum();
            let deleted = if dry_run || unused.is_empty() {
                0
            } else {
                let paths: Vec<String> = unused.iter().map(|u| u.path.clone()).collect();
                core.delete_assets(&paths).map_err(|e| e.to_string())?
            };
            if cli.json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "dry_run": dry_run,
                        "deleted": deleted,
                        "total_bytes": total_bytes,
                        "assets": unused,
                    }))
                    .map_err(|e| e.to_string())?
                );
            } else {
                for a in &unused {
                    println!("{}\t{}", a.path, a.bytes);
                }
                if unused.is_empty() {
                    say("no unused assets");
                } else if dry_run {
                    say(format!(
                        "{} unused asset(s) ({:.1} KiB) — dry run, nothing deleted",
                        unused.len(),
                        total_bytes as f64 / 1024.0
                    ));
                } else {
                    say(format!(
                        "deleted {deleted} unused asset(s) ({:.1} KiB)",
                        total_bytes as f64 / 1024.0
                    ));
                }
            }
        }
        Cmd::Repl => repl::run(core, &dir),
        Cmd::Import { .. } | Cmd::Completions { .. } | Cmd::Mcp => unreachable!("handled above"),
    }
    Ok(ExitCode::SUCCESS)
}

/// `--graph`/`$NTPD_GRAPH` (clap merges them), else the graph the current directory is in,
/// else the app's last graph.
pub(crate) fn find_graph(explicit: Option<PathBuf>) -> Res<PathBuf> {
    if let Some(dir) = explicit {
        return if dir.is_dir() {
            Ok(dir)
        } else {
            Err(format!("{} is not a folder", dir.display()))
        };
    }
    if let Ok(cwd) = std::env::current_dir()
        && let Some(dir) = cwd.ancestors().find(|d| d.join(".ntpd").is_dir())
    {
        return Ok(dir.to_owned());
    }
    if let Some(dir) = app_config_dir()
        .and_then(|d| std::fs::read_to_string(d.join("last-graph")).ok())
        .map(|s| PathBuf::from(s.trim()))
        .filter(|d| d.is_dir())
    {
        return Ok(dir);
    }
    Err("no graph: pass --graph <dir>, set NTPD_GRAPH or run inside a graph".into())
}

/// Tauri's `app_config_dir()` for the app's identifier.
fn app_config_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let base = if cfg!(target_os = "macos") {
        home?.join("Library/Application Support")
    } else if cfg!(windows) {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| Some(home?.join(".config")))?
    };
    Some(base.join("dev.ntpd.app"))
}

/// The page if it exists; journals that don't are empty, other pages an error.
fn existing(core: &Core, name: &str) -> Res<Option<PageView>> {
    let view = core.page(name).map_err(|e| e.to_string())?;
    match (view.exists, view.kind) {
        (true, _) => Ok(Some(view)),
        (false, ntpd_api::PageKind::Journal) => Ok(None),
        (false, _) => Err(format!("no page {name:?}")),
    }
}

fn file_of(core: &Core, name: &str) -> PathBuf {
    let g = core.graph();
    let rel = match g.page_by_name(name) {
        Some(key) => g.file_path(key).expect("page exists"),
        None => {
            let kind = core
                .page(name)
                .map(|p| p.kind)
                .unwrap_or(ntpd_api::PageKind::Page);
            Path::new(kind.dir()).join(ntpd_model::name_to_path(name.trim()))
        }
    };
    core.root().join(rel)
}

/// One line is one block; more (an outline, paragraphs) go in as a paste into a new block.
fn add(core: &mut Core, page: &str, text: &str) -> Res {
    let e = |e: ntpd_api::Error| e.to_string();
    if text.trim().is_empty() {
        return Err("nothing to add".into());
    }
    let multi = text.contains('\n');
    let out = core
        .run(EditCmd::Append {
            page: page.to_owned(),
            content: if multi {
                String::new()
            } else {
                text.to_owned()
            },
        })
        .map_err(e)?;
    if multi {
        let block = out.focus.ok_or("the new block went missing")?.block;
        core.run(EditCmd::Paste {
            block,
            at: 0,
            end: None,
            text: text.to_owned(),
        })
        .map_err(e)?;
    }
    Ok(())
}

fn edit(file: &Path) -> Res<ExitCode> {
    let editor = std::env::var("VISUAL")
        .or_else(|_| std::env::var("EDITOR"))
        .unwrap_or_else(|_| "vi".into());
    let mut words = editor.split_whitespace();
    let program = words.next().ok_or("$EDITOR is empty")?;
    let status = std::process::Command::new(program)
        .args(words)
        .arg(file)
        .status()
        .map_err(|e| format!("{program}: {e}"))?;
    Ok(match status.code() {
        Some(0) => ExitCode::SUCCESS,
        Some(c) => ExitCode::from(c.clamp(1, 255) as u8),
        None => ExitCode::FAILURE,
    })
}

fn print_query(r: &QueryResult) {
    let item = |i: &ntpd_api::ItemView| match i.kind {
        "page" => i.name.clone(),
        _ => format!("{}\t{}", i.page, one_line(&i.name)),
    };
    match r {
        QueryResult::Items { items } => items.iter().for_each(|i| say(item(i))),
        QueryResult::Groups { groups, .. } => {
            for (group, items) in groups {
                items
                    .iter()
                    .for_each(|i| say(format_args!("{group}\t{}", item(i))));
            }
        }
        QueryResult::Text { text } => out(text),
        QueryResult::Error { .. } => {}
    }
}

fn import_logseq(path: &Path, dir: &Path, json: bool) -> Res {
    let db = if path.is_dir() {
        path.join("db.sqlite")
    } else {
        path.to_owned()
    };
    if !db.is_file() {
        return Err(format!(
            "{} not found (Logseq DB graphs keep db.sqlite in ~/logseq/graphs/<name>/)",
            db.display()
        ));
    }
    let r = ntpd_logseq::import(&db, dir).map_err(|e| format!("import failed: {e}"))?;
    if json {
        print_json(&serde_json::json!({
            "pages": r.pages, "journals": r.journals, "blocks": r.blocks, "assets": r.assets,
            "skipped": r.skipped, "warnings": r.warnings,
        }));
    } else {
        eprintln!(
            "imported {} pages, {} journals, {} blocks, {} asset files into {}",
            r.pages,
            r.journals,
            r.blocks,
            r.assets,
            dir.display()
        );
        for s in &r.skipped {
            eprintln!("skipped (page exists): {s}");
        }
        for w in &r.warnings {
            eprintln!("warning: {w}");
        }
    }
    Ok(())
}

fn import_voice_memos(from: Option<&Path>, dir: &Path, json: bool) -> Res {
    let (mut core, _) = Core::open(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let scan = core.scan_voice_memos(from);
    if let Some(msg) = &scan.message
        && scan.items.is_empty()
    {
        return Err(msg.clone());
    }
    let mut imported = Vec::new();
    let mut skipped = 0usize;
    for item in &scan.items {
        if item.imported {
            skipped += 1;
            continue;
        }
        let res = core
            .import_voice_memo(item, None, true)
            .map_err(|e| format!("failed to import {:?}: {e}", item.title))?;
        if res.skipped_duplicate {
            skipped += 1;
        } else {
            imported.push(res);
        }
    }
    if json {
        print_json(&serde_json::json!({
            "directory": scan.directory,
            "imported": imported,
            "skipped": skipped,
        }));
    } else {
        eprintln!(
            "imported {} voice memos ({skipped} already imported) into {}",
            imported.len(),
            dir.display()
        );
        for r in &imported {
            eprintln!("  {} -> {} ({})", r.title, r.page, r.asset_path.as_deref().unwrap_or(""));
        }
    }
    Ok(())
}

fn completions(shell: Shell) {
    use clap_complete::Shell as S;
    let mut cmd = Cli::command();
    let out = &mut std::io::stdout();
    match shell {
        Shell::Bash => clap_complete::generate(S::Bash, &mut cmd, "ntpd", out),
        Shell::Zsh => clap_complete::generate(S::Zsh, &mut cmd, "ntpd", out),
        Shell::Fish => clap_complete::generate(S::Fish, &mut cmd, "ntpd", out),
        Shell::Elvish => clap_complete::generate(S::Elvish, &mut cmd, "ntpd", out),
        Shell::Powershell => clap_complete::generate(S::PowerShell, &mut cmd, "ntpd", out),
        Shell::Nushell => {
            clap_complete::generate(clap_complete_nushell::Nushell, &mut cmd, "ntpd", out)
        }
    }
}

fn warning(w: &ntpd_api::LoadWarning) -> String {
    match w.line {
        0 => format!("{}: {}", w.path.display(), w.message),
        l => format!("{}:{l}: {}", w.path.display(), w.message),
    }
}

fn first_line(b: &BlockView) -> &str {
    b.content.lines().next().unwrap_or("")
}

pub(crate) fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn color() -> bool {
    std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none()
}

fn stdin() -> Res<String> {
    if std::io::stdin().is_terminal() {
        eprintln!("ntpd: reading stdin (^D to finish)");
    }
    let mut s = String::new();
    std::io::stdin()
        .read_to_string(&mut s)
        .map_err(|e| format!("stdin: {e}"))?;
    Ok(s)
}

/// A line on stdout. A closed pipe (`ntpd pages | head`) ends the program quietly.
fn say(line: impl Display) {
    out(format_args!("{line}"));
}

fn out(text: impl Display) {
    if writeln!(std::io::stdout().lock(), "{text}").is_err() {
        std::process::exit(0);
    }
}

fn print_json(v: &impl serde::Serialize) {
    out(serde_json::to_string_pretty(v).expect("views serialize"));
}
