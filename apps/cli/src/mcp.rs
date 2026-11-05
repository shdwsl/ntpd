//! `ntpd mcp` — a Model Context Protocol server on stdio (JSON-RPC, a message per line), so an
//! agent can read and write the graph and work through tagged blocks (`tagged.rs`). The graph is
//! opened afresh for every call: it's quick, and edits made in the app meanwhile are seen.

use crate::tagged::{self, Address, Which};
use ntpd_api::{Core, EditCmd, PageKind};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::PathBuf;

const INSTRUCTIONS: &str = "\
The user's notes graph (ntpd: an outliner, Markdown files in git). Blocks carry tags like \
#ntpd-review; `tagged_blocks` lists them with an address (page, path, hash) that \
`set_block_status` takes. Close an item (DONE, or CANCELED) with a note on what was done, \
e.g. the commit; `clear_closed` then removes the closed ones, committing to the graph's git \
before and after so they stay in history. Clear only when the user asks.

Format of a page: an outline, nothing outside it. Each block is a `- ` line, nested by 2 spaces; \
its text is Markdown and may go on over more lines, indented to the text. Under a block's first \
line, `key:: value` lines are its properties. `^abc123` at the end of the first line is its id, \
only on blocks something refers to. A page's own properties are YAML frontmatter.
In the text: [[Page]] links a page, #tag or #[[two words]] tags (a page too), ((abc123)) refers \
to a block by id. A first word of TODO, DOING, DONE or CANCELED makes it a task. Code fences, \
tables, quotes, headings and mermaid fences work inside a block; images are https or assets/file. \
Journals are pages named YYYY-MM-DD.

Writing: `content` of create_page and add_blocks is that outline or plain Markdown, which is \
converted: what follows a heading nests under it by level, lists become blocks, `[ ]` and `[x]` \
become TODO and DONE, each paragraph, code block, quote and table is one block. Prefer short \
blocks and nesting to long text. `content` of update_block is one block's text: no `- `.";

/// `graph`: `--graph`/`$NTPD_GRAPH`; without it each call finds the graph again (see
/// `find_graph`), so it follows the graph opened in the app.
pub fn serve(graph: Option<PathBuf>) {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(&graph, &msg),
            Err(e) => Some(error(Value::Null, -32700, &format!("parse error: {e}"))),
        };
        if let Some(reply) = reply {
            let ok = writeln!(stdout, "{reply}").and_then(|_| stdout.flush());
            if ok.is_err() {
                break;
            }
        }
    }
}

/// The reply to a request; `None` for notifications.
fn handle(graph: &Option<PathBuf>, msg: &Value) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let params = msg.get("params").cloned().unwrap_or(json!({}));
    let result = match msg["method"].as_str().unwrap_or("") {
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "ntpd", "version": env!("CARGO_PKG_VERSION") },
            "instructions": match crate::find_graph(graph.clone()) {
                Ok(dir) => format!("{INSTRUCTIONS}\n\nGraph: {}", dir.display()),
                Err(e) => format!("{INSTRUCTIONS}\n\n{e}"),
            },
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match crate::find_graph(graph.clone()).and_then(|dir| call(&dir, name, &args)) {
                Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
                Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
            }
        }
        m => return Some(error(id, -32601, &format!("unknown method {m:?}"))),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn pretty(v: &impl serde::Serialize) -> String {
    serde_json::to_string_pretty(v).expect("serializes")
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn tools() -> Value {
    let address = json!({
        "page": { "type": "string" },
        "path": { "type": "array", "items": { "type": "integer" },
                  "description": "1-based positions from the top level down, as listed" },
        "hash": { "type": "string", "description": "as listed" },
    });
    let mut status_props = address.as_object().unwrap().clone();
    status_props.insert(
        "status".into(),
        json!({ "type": ["string", "null"],
                "description": "TODO, DOING, DONE, CANCELED (or the tag's own workflow); null removes it" }),
    );
    status_props.insert(
        "note".into(),
        json!({ "type": "string", "description": "added as the block's last child" }),
    );
    let content = json!({ "type": "string", "description": "the page outline or plain Markdown (see the server's instructions)" });
    let mut add_props = address.as_object().unwrap().clone();
    add_props.insert("content".into(), content.clone());
    let mut update_props = address.as_object().unwrap().clone();
    update_props.insert(
        "content".into(),
        json!({ "type": "string", "description": "the block's Markdown, without `- `" }),
    );
    json!([
        {
            "name": "tagged_blocks",
            "description": "Blocks with a tag (and their children), with addresses for set_block_status.",
            "inputSchema": { "type": "object", "required": ["tag"], "properties": {
                "tag": { "type": "string", "description": "without #, e.g. ntpd-review" },
                "which": { "type": "string", "enum": ["open", "closed", "all"], "default": "open",
                           "description": "closed = DONE or CANCELED" },
            }},
        },
        {
            "name": "set_block_status",
            "description": "Sets a listed block's status and/or adds a note under it. Fails if the block changed since it was listed.",
            "inputSchema": { "type": "object", "required": ["page", "path", "hash"], "properties": status_props },
        },
        {
            "name": "clear_closed",
            "description": "Removes the closed blocks with a tag. Commits their pages to the graph's git first, then the removal (the message lists them). Only when the user asks.",
            "inputSchema": { "type": "object", "required": ["tag"], "properties": {
                "tag": { "type": "string" },
            }},
        },
        {
            "name": "get_page",
            "description": "A page as the outline in its file; today's journal if no name. Journals are named YYYY-MM-DD. With addresses: its blocks as a list, with addresses for add_blocks and update_block.",
            "inputSchema": { "type": "object", "properties": {
                "name": { "type": "string" },
                "addresses": { "type": "boolean", "default": false },
            }},
        },
        {
            "name": "create_page",
            "description": "A new page; fails if it exists. A name of YYYY-MM-DD makes a journal.",
            "inputSchema": { "type": "object", "required": ["name"], "properties": {
                "name": { "type": "string" },
                "content": content.clone(),
            }},
        },
        {
            "name": "add_blocks",
            "description": "Adds blocks at the end of a page (today's journal if no page; created if missing), or, with path and hash, as the last children of that block.",
            "inputSchema": { "type": "object", "required": ["content"], "properties": add_props },
        },
        {
            "name": "update_block",
            "description": "Replaces a block's text, keeping its properties and children. Fails if the block changed since it was listed.",
            "inputSchema": { "type": "object", "required": ["page", "path", "hash", "content"], "properties": update_props },
        },
        {
            "name": "search",
            "description": "Full-text search over blocks: page and excerpt per hit.",
            "inputSchema": { "type": "object", "required": ["query"], "properties": {
                "query": { "type": "string" },
                "limit": { "type": "integer", "default": 30 },
            }},
        },
        {
            "name": "list_pages",
            "description": "Page names.",
            "inputSchema": { "type": "object", "properties": {
                "journals": { "type": "boolean", "default": false, "description": "include journals" },
            }},
        },
    ])
}

fn call(dir: &std::path::Path, name: &str, args: &Value) -> Result<String, String> {
    let (mut core, _) = Core::open(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let e = |e: ntpd_api::Error| e.to_string();
    let str_arg = |k: &str| args[k].as_str().map(str::to_owned);
    let need = |k: &str| str_arg(k).ok_or_else(|| format!("`{k}` is required"));
    match name {
        "tagged_blocks" => {
            let which: Which = serde_json::from_value(args["which"].clone()).unwrap_or_default();
            let items = tagged::list(&core, &need("tag")?, which)?;
            Ok(pretty(&items))
        }
        "set_block_status" => {
            let at: Address = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            // Left out: kept as it is; null: removed.
            let status = match args.get("status") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(Value::String(s)) => Some(Some(s.as_str())),
                _ => return Err("`status` is a string or null".into()),
            };
            tagged::set_status(&mut core, &at, status, str_arg("note").as_deref())?;
            Ok("ok".into())
        }
        "clear_closed" => Ok(pretty(&tagged::clear_closed(&mut core, &need("tag")?)?)),
        "get_page" => {
            let name = match str_arg("name") {
                Some(n) => n,
                None => core.journal_name(None).map_err(e)?,
            };
            if args["addresses"].as_bool().unwrap_or(false) {
                return Ok(pretty(&tagged::blocks(&core, &name)?));
            }
            let g = core.graph();
            let key = g
                .page_by_name(&name)
                .ok_or_else(|| format!("no page {name:?}"))?;
            Ok(ntpd_syntax::serialize(
                &g.page_to_syntax(key).map_err(|e| e.to_string())?,
            ))
        }
        "create_page" => {
            let name = need("name")?;
            if core.graph().page_by_name(&name).is_some() {
                return Err(format!("page {name:?} exists"));
            }
            match str_arg("content").filter(|c| !c.trim().is_empty()) {
                Some(text) => tagged::add_blocks(&mut core, &name, None, &text)?,
                None => {
                    core.run(EditCmd::CreatePage { name }).map_err(e)?;
                    core.save().map_err(e)?;
                }
            }
            Ok("ok".into())
        }
        "add_blocks" => {
            let page = match str_arg("page") {
                Some(p) => p,
                None => core.journal_name(None).map_err(e)?,
            };
            let under = args.get("path").is_some().then(|| Address {
                page: page.clone(),
                path: serde_json::from_value(args["path"].clone()).unwrap_or_default(),
                hash: str_arg("hash").unwrap_or_default(),
            });
            tagged::add_blocks(&mut core, &page, under.as_ref(), &need("content")?)?;
            Ok("ok".into())
        }
        "update_block" => {
            let at: Address = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            tagged::update_block(&mut core, &at, &need("content")?)?;
            Ok("ok".into())
        }
        "search" => {
            let limit = args["limit"].as_u64().unwrap_or(30) as usize;
            let hits = core.search(&need("query")?, limit).map_err(e)?;
            Ok(hits
                .iter()
                .map(|h| {
                    let text: String = h.snippet.iter().map(|(t, _)| t.as_str()).collect();
                    format!("{}\t{}", h.page, crate::one_line(&text))
                })
                .collect::<Vec<_>>()
                .join("\n"))
        }
        "list_pages" => {
            let journals = args["journals"].as_bool().unwrap_or(false);
            Ok(core
                .pages()
                .into_iter()
                .filter(|p| journals || p.kind != PageKind::Journal)
                .map(|p| p.name)
                .collect::<Vec<_>>()
                .join("\n"))
        }
        _ => Err(format!("unknown tool {name:?}")),
    }
}
