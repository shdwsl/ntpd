//! `ntpd mcp` — a Model Context Protocol server on stdio (JSON-RPC, a message per line), so an
//! agent can read and write the graph and work through tagged blocks (`tagged.rs`). The graph is
//! opened afresh for every call: it's quick, and edits made in the app meanwhile are seen.

use crate::board;
use crate::tagged::{self, Address, Which};
use crate::voice;
use ntpd_api::{Core, EditCmd, PageKind};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::PathBuf;

const INSTRUCTIONS: &str = "\
The user's notes graph (ntpd: an outliner, Markdown files in git). Blocks carry tags like \
#ntpd-review or #voice; `tagged_blocks` lists them with an address (page, path, hash) that \
`set_block_status` takes. Close an item (DONE, or CANCELED) with a note on what was done, \
e.g. the commit; `clear_closed` then removes the closed ones, committing to the graph's git \
before and after so they stay in history. Clear only when the user asks.

Format of a page: an outline, nothing outside it. Each block is a `- ` line, nested by 2 spaces; \
its text is Markdown and may go on over more lines, indented to the text. Under a block's first \
line, `key:: value` lines are its properties. `^abc123` at the end of the first line is its id, \
only on blocks something refers to. A page's own properties are YAML frontmatter.
In the text: [[Page]] links a page, [[board:Board Name]] links a board, #tag or #[[two words]] \
tags (a page too), ((abc123)) refers to a block by id. A first word of TODO, DOING, DONE or \
CANCELED makes it a task. Code fences, tables, quotes, headings and mermaid fences work inside \
a block; images and audio are https or assets/file. Journals are pages named YYYY-MM-DD.

Checklists (distinct from tasks): a checklist is a parent block with property `checklist:: true` \
whose child blocks are checkable items (checked items start with `[x] `, unchecked items have no \
prefix — do NOT turn checklist items into TODO/DONE tasks). Use `list_checklists` to inspect \
checklists and their item addresses, `set_checklist_item` to check/uncheck items (parent progress \
and parent task status propagate automatically), `set_checklist` to enable/disable checklist mode \
on a block, and `reset_checklist` to uncheck all items. To create a checklist in `add_blocks` or \
`create_page`, pass an ntpd outline with `checklist:: true` under the parent line and plain `- item` \
children (or `- [x] item`).

Voice notes & group conversations: `voice_notes` lists recorded or imported voice notes \
(typically tagged `#voice`, often with `duration::`, `source::`, `participants::`, and live \
timestamped child notes taken during the conversation) together with the absolute path to each \
audio file (`abs_path`) and any configured transcription backend. If you can read audio files \
directly, inspect `abs_path`; otherwise call `transcribe_voice` (with `save: true` to store the \
transcript under the block). Summarize into a note (`create_page` / `add_blocks`, linking \
`[[board:...]]` or extracting `TODO` action items) or onto a board (`create_board` / \
`add_board_elements` using frames for topics, cards/stickies for key points & decisions, and \
arrows between them). When the user asks to free space after processing, call \
`delete_voice_audio` (keeps the note/summary/transcript, removes the audio binary).

Boards: elements have `type` (`card`, `sticky`, `text`, `shape`, `frame`, `ref`, `query`, \
`arrow`, `line`), integer `x`, `y`, `w`, `h`, optional `color` (`yellow`, `blue`, `green`, \
`pink`, `purple`, `orange`, `red`, `gray` or `#rrggbb`), `text`, `page`/`block` (for `ref`), \
and `from`/`to` (for `arrow`/`line`). In `create_board` and `add_board_elements`, you may give \
temporary `id` strings (e.g. \"t1\", \"t2\") and reference them in `from`/`to` in the same call: \
the core assigns final 6-char ids and rewires the arrows automatically.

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
    let mut set_checklist_props = address.as_object().unwrap().clone();
    set_checklist_props.insert(
        "enabled".into(),
        json!({ "type": "boolean", "default": true, "description": "true sets checklist:: true (and converts descendant tasks to checklist items); false removes it" }),
    );
    let mut check_item_props = address.as_object().unwrap().clone();
    check_item_props.insert(
        "checked".into(),
        json!({ "type": "boolean", "description": "true adds `[x] `, false removes it" }),
    );
    check_item_props.insert(
        "note".into(),
        json!({ "type": "string", "description": "optional note saved as `note::` property on the item (does not create a sub-item checkbox)" }),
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
        {
            "name": "list_checklists",
            "description": "Lists checklists (`checklist:: true`) across the graph or on one page, with progress (`done`/`total`) and every item's address and `checked` state for `set_checklist_item`.",
            "inputSchema": { "type": "object", "properties": {
                "page": { "type": "string", "description": "optional page name (omit to list checklists across the whole graph)" },
            }},
        },
        {
            "name": "set_checklist",
            "description": "Enables or disables checklist mode (`checklist:: true`) on a block. Returns the block's updated address.",
            "inputSchema": { "type": "object", "required": ["page", "path", "hash"], "properties": set_checklist_props },
        },
        {
            "name": "set_checklist_item",
            "description": "Checks or unchecks a checklist item (`[x] ` prefix) and optionally sets a `note::` property. Parent checklist progress and parent TODO/DONE status update automatically. Returns the updated block address.",
            "inputSchema": { "type": "object", "required": ["page", "path", "hash", "checked"], "properties": check_item_props },
        },
        {
            "name": "reset_checklist",
            "description": "Unchecks all `[x]` items inside a checklist container in one step.",
            "inputSchema": { "type": "object", "required": ["page", "path", "hash"], "properties": address },
        },
        {
            "name": "voice_notes",
            "description": "Lists voice notes (tagged #voice by default, plus any blocks with audio assets), including absolute audio file paths on disk, metadata (duration, source, participants), live notes, and available transcription backend.",
            "inputSchema": { "type": "object", "properties": {
                "tag": { "type": "string", "description": "tag without # (defaults to graph [voice] tag, usually 'voice')" },
                "which": { "type": "string", "enum": ["all", "open", "closed"], "default": "all",
                           "description": "all (default), or filter by task status if the user added TODO/DONE" },
            }},
        },
        {
            "name": "transcribe_voice",
            "description": "Transcribes a voice note's audio via the configured local Whisper CLI or STT API, optionally saving the transcript as child blocks under the voice note.",
            "inputSchema": { "type": "object", "properties": {
                "page": { "type": "string", "description": "voice block page (from voice_notes)" },
                "path": { "type": "array", "items": { "type": "integer" }, "description": "voice block path (from voice_notes)" },
                "hash": { "type": "string", "description": "voice block hash (from voice_notes)" },
                "asset_path": { "type": "string", "description": "optional direct assets/<file> path instead of block address" },
                "language": { "type": "string", "description": "optional language code (e.g. ru, en)" },
                "save": { "type": "boolean", "default": true, "description": "save transcript as child blocks under the voice note when a block address is given" },
            }},
        },
        {
            "name": "delete_voice_audio",
            "description": "Deletes the audio file(s) of a processed voice note from assets/ while keeping the note text, markers, transcript, and summary. Only deletes files not referenced elsewhere. Call when the user wants to free space / keep git clean.",
            "inputSchema": { "type": "object", "required": ["page", "path", "hash"], "properties": {
                "page": { "type": "string" },
                "path": { "type": "array", "items": { "type": "integer" } },
                "hash": { "type": "string" },
                "mark_done": { "type": "boolean", "default": false, "description": "optionally set block status to DONE (default false)" },
                "note": { "type": "string", "description": "optional child note, e.g. link to the summary page or [[board:...]]" },
            }},
        },
        {
            "name": "list_boards",
            "description": "Lists boards in the graph with their element counts.",
            "inputSchema": { "type": "object", "properties": {} },
        },
        {
            "name": "get_board",
            "description": "Returns a board's elements (cards, stickies, frames, shapes, arrows, refs, queries) and stroke count.",
            "inputSchema": { "type": "object", "required": ["name"], "properties": {
                "name": { "type": "string" },
            }},
        },
        {
            "name": "create_board",
            "description": "Creates a new board, optionally populated with initial elements (frames, cards, stickies, arrows, refs). Temporary ids in `id`/`from`/`to` are remapped automatically.",
            "inputSchema": { "type": "object", "required": ["name"], "properties": {
                "name": { "type": "string" },
                "elements": { "type": "array", "items": { "type": "object" }, "description": "optional initial board elements" },
            }},
        },
        {
            "name": "add_board_elements",
            "description": "Adds elements (card, sticky, text, shape, frame, ref, query, arrow, line) to an existing board. Returns assigned 6-char element ids. Temporary ids in `from`/`to` connect newly added elements in the same call.",
            "inputSchema": { "type": "object", "required": ["board", "elements"], "properties": {
                "board": { "type": "string" },
                "elements": { "type": "array", "items": { "type": "object" } },
            }},
        },
        {
            "name": "update_board_elements",
            "description": "Partially updates existing elements on a board by `id` (unspecified fields are preserved; set a field to null to clear it).",
            "inputSchema": { "type": "object", "required": ["board", "elements"], "properties": {
                "board": { "type": "string" },
                "elements": { "type": "array", "items": { "type": "object" } },
            }},
        },
        {
            "name": "remove_board_elements",
            "description": "Removes elements (and any arrows attached to them) from a board by id.",
            "inputSchema": { "type": "object", "required": ["board", "ids"], "properties": {
                "board": { "type": "string" },
                "ids": { "type": "array", "items": { "type": "string" } },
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
        "list_checklists" => Ok(pretty(&tagged::list_checklists(
            &core,
            str_arg("page").as_deref(),
        )?)),
        "set_checklist" => {
            let at: Address = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            let enabled = args["enabled"].as_bool().unwrap_or(true);
            Ok(pretty(&tagged::set_checklist(&mut core, &at, enabled)?))
        }
        "set_checklist_item" => {
            let at: Address = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            let checked = args["checked"]
                .as_bool()
                .ok_or("`checked` boolean is required")?;
            Ok(pretty(&tagged::set_checklist_item(
                &mut core,
                &at,
                checked,
                str_arg("note").as_deref(),
            )?))
        }
        "reset_checklist" => {
            let at: Address = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            tagged::reset_checklist(&mut core, &at)?;
            Ok("ok".into())
        }
        "voice_notes" => {
            let which: Which = serde_json::from_value(args["which"].clone()).unwrap_or(Which::All);
            let items = voice::list(&core, str_arg("tag").as_deref(), which)?;
            Ok(pretty(&items))
        }
        "transcribe_voice" => {
            let at = args
                .get("page")
                .and(args.get("path"))
                .and(args.get("hash"))
                .map(|_| serde_json::from_value::<Address>(args.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let save = args["save"].as_bool().unwrap_or(true);
            let out = voice::transcribe(
                &mut core,
                at.as_ref(),
                str_arg("asset_path").as_deref(),
                str_arg("language").as_deref(),
                save,
            )?;
            Ok(pretty(&out))
        }
        "delete_voice_audio" => {
            let at: Address = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
            let mark_done = args["mark_done"].as_bool().unwrap_or(false);
            let out = voice::delete_audio(&mut core, &at, mark_done, str_arg("note").as_deref())?;
            Ok(pretty(&out))
        }
        "list_boards" => Ok(pretty(&board::list(&core))),
        "get_board" => Ok(pretty(&board::get(&core, &need("name")?)?)),
        "create_board" => Ok(pretty(&board::create(
            &mut core,
            &need("name")?,
            args.get("elements"),
        )?)),
        "add_board_elements" => Ok(pretty(&board::add_elements(
            &mut core,
            &need("board")?,
            &args["elements"],
        )?)),
        "update_board_elements" => Ok(pretty(&board::update_elements(
            &mut core,
            &need("board")?,
            &args["elements"],
        )?)),
        "remove_board_elements" => {
            let ids: Vec<String> = serde_json::from_value(args["ids"].clone())
                .map_err(|e| format!("`ids`: {e}"))?;
            board::remove_elements(&mut core, &need("board")?, ids)?;
            Ok("ok".into())
        }
        _ => Err(format!("unknown tool {name:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_voice_and_board_workflow() {
        let root = std::env::temp_dir().join(format!(
            "ntpd-mcp-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        struct Rm(PathBuf);
        impl Drop for Rm {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _guard = Rm(root.clone());
        let root = root.as_path();
        std::fs::create_dir_all(root.join(".ntpd")).unwrap();
        std::fs::write(
            root.join(".ntpd/config.toml"),
            "[voice]\ntranscribe_cmd = [\"printf\", \"Speaker 1: Hello\\n\\nSpeaker 2: Let's ship v2\"]\n",
        )
        .unwrap();

        let (mut core, _) = Core::open(root).unwrap();
        let rel = core
            .save_asset_named("voice", "m4a", b"dummy-audio-bytes")
            .unwrap();
        core.run(EditCmd::AddText {
            page: "2026-12-27".into(),
            under: None,
            text: format!(
                "- Group sync #voice\n  duration:: 05:12\n  source:: mic+system\n  participants:: Alice, Bob\n  ![]({rel})\n  - 01:30 Discussed release\n"
            ),
        })
        .unwrap();
        core.save().unwrap();

        // 1. List voice notes via MCP.
        let list_json = call(root, "voice_notes", &json!({})).unwrap();
        let list: Vec<Value> = serde_json::from_str(&list_json).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["duration"], "05:12");
        assert_eq!(list[0]["source"], "mic+system");
        assert_eq!(list[0]["participants"], "Alice, Bob");
        assert_eq!(list[0]["audio"][0]["asset_path"], rel);
        assert_eq!(list[0]["audio"][0]["exists"], true);

        // 2. Transcribe and save under block.
        let tr_json = call(
            root,
            "transcribe_voice",
            &json!({
                "page": list[0]["page"],
                "path": list[0]["path"],
                "hash": list[0]["hash"],
                "save": true,
            }),
        )
        .unwrap();
        let tr: Value = serde_json::from_str(&tr_json).unwrap();
        assert_eq!(tr["saved"], true);
        assert!(tr["text"].as_str().unwrap().contains("Let's ship v2"));

        // 3. Summarize onto a new board with frames, cards, and connected arrows.
        let created_json = call(
            root,
            "create_board",
            &json!({
                "name": "Group Sync Summary",
                "elements": [
                    { "id": "f1", "type": "frame", "x": 0, "y": 0, "w": 700, "h": 400, "text": "Decisions" },
                    { "id": "c1", "type": "card", "x": 40, "y": 60, "text": "## Ship v2\n- Agreed by Alice & Bob" },
                    { "id": "c2", "type": "sticky", "x": 380, "y": 60, "color": "yellow", "text": "Action: cut release" },
                    { "type": "arrow", "from": "c1", "to": "c2", "text": "next" }
                ]
            }),
        )
        .unwrap();
        let created: Value = serde_json::from_str(&created_json).unwrap();
        assert_eq!(created["name"], "Group Sync Summary");
        assert_eq!(created["elements"].as_array().unwrap().len(), 4);

        let board_json = call(root, "get_board", &json!({ "name": "Group Sync Summary" })).unwrap();
        let board_val: Value = serde_json::from_str(&board_json).unwrap();
        let els = board_val["elements"].as_array().unwrap();
        assert_eq!(els.len(), 4);
        let arrow = els.iter().find(|e| e["type"] == "arrow").unwrap();
        let card_ids: Vec<&str> = els
            .iter()
            .filter(|e| e["type"] == "card" || e["type"] == "sticky")
            .map(|e| e["id"].as_str().unwrap())
            .collect();
        assert!(card_ids.contains(&arrow["from"].as_str().unwrap()));
        assert!(card_ids.contains(&arrow["to"].as_str().unwrap()));

        // 4. Delete voice audio after summarizing, leaving status untouched by default.
        let del_json = call(
            root,
            "delete_voice_audio",
            &json!({
                "page": list[0]["page"],
                "path": list[0]["path"],
                "hash": list[0]["hash"],
                "note": "Summarized on [[board:Group Sync Summary]]"
            }),
        )
        .unwrap();
        let del: Value = serde_json::from_str(&del_json).unwrap();
        assert_eq!(del["deleted_files"], json!([rel]));
        assert!(!root.join(&rel).exists());

        // Transcript & summary link remain in the note, without forcing a task status.
        let page_md = call(root, "get_page", &json!({ "name": "2026-12-27" })).unwrap();
        assert!(page_md.contains("- Group sync #voice"));
        assert!(!page_md.contains("DONE Group sync"));
        assert!(page_md.contains("audio:: deleted"));
        assert!(page_md.contains("Transcript"));
        assert!(page_md.contains("[[board:Group Sync Summary]]"));
        assert!(!page_md.contains(&rel));
    }

    #[test]
    fn mcp_checklist_workflow() {
        let root = std::env::temp_dir().join(format!(
            "ntpd-mcp-checklist-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        struct Rm(PathBuf);
        impl Drop for Rm {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _guard = Rm(root.clone());
        let root = root.as_path();

        // Create a checklist via add_blocks (with a TODO container to verify propagation too).
        call(
            root,
            "add_blocks",
            &json!({
                "page": "Release",
                "content": "- TODO Релиз v2\n  checklist:: true\n  - Прогнать тесты\n  - Собрать бинарник\n"
            }),
        )
        .unwrap();

        // get_page(addresses: true) exposes checklist flag, properties, and item checked state.
        let addr_json = call(
            root,
            "get_page",
            &json!({ "name": "Release", "addresses": true }),
        )
        .unwrap();
        let listed: Vec<Value> = serde_json::from_str(&addr_json).unwrap();
        assert_eq!(listed[0]["checklist"], true);
        assert_eq!(listed[1]["checked"], false);
        assert_eq!(listed[2]["checked"], false);

        // list_checklists returns progress and item addresses.
        let cl_json = call(root, "list_checklists", &json!({})).unwrap();
        let cls: Vec<Value> = serde_json::from_str(&cl_json).unwrap();
        assert_eq!(cls.len(), 1);
        assert_eq!(cls[0]["done"], 0);
        assert_eq!(cls[0]["total"], 2);

        // Check both items -> parent TODO container automatically flips to DONE.
        call(
            root,
            "set_checklist_item",
            &json!({
                "page": cls[0]["items"][0]["page"],
                "path": cls[0]["items"][0]["path"],
                "hash": cls[0]["items"][0]["hash"],
                "checked": true,
                "note": "cargo test ok"
            }),
        )
        .unwrap();
        call(
            root,
            "set_checklist_item",
            &json!({
                "page": cls[0]["items"][1]["page"],
                "path": cls[0]["items"][1]["path"],
                "hash": cls[0]["items"][1]["hash"],
                "checked": true
            }),
        )
        .unwrap();

        let cl_done: Vec<Value> =
            serde_json::from_str(&call(root, "list_checklists", &json!({ "page": "Release" })).unwrap())
                .unwrap();
        assert_eq!(cl_done[0]["done"], 2);
        assert!(cl_done[0]["title"].as_str().unwrap().starts_with("DONE "));

        // Reset checklist unchecks all items.
        call(
            root,
            "reset_checklist",
            &json!({
                "page": cl_done[0]["page"],
                "path": cl_done[0]["path"],
                "hash": cl_done[0]["hash"]
            }),
        )
        .unwrap();
        let cl_reset: Vec<Value> =
            serde_json::from_str(&call(root, "list_checklists", &json!({ "page": "Release" })).unwrap())
                .unwrap();
        assert_eq!(cl_reset[0]["done"], 0);
    }
}
