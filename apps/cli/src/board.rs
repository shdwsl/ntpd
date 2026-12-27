//! Board read/write helpers for `ntpd mcp`, so an AI agent can inspect boards and summarize
//! meetings or notes directly into structured cards, frames, stickies, refs, and arrows.

use ntpd_api::{BoardSummary, Core, EditCmd, Element};
use serde::Serialize;
use serde_json::Value;

type Res<T = ()> = Result<T, String>;

fn err(e: ntpd_api::Error) -> String {
    e.to_string()
}

#[derive(Debug, Serialize)]
pub struct McpBoardView {
    pub name: String,
    pub elements: Vec<Element>,
    pub stroke_count: usize,
}

pub fn list(core: &Core) -> Vec<BoardSummary> {
    core.boards()
}

pub fn get(core: &Core, name: &str) -> Res<McpBoardView> {
    let view = core.board_view(name, false).map_err(err)?;
    Ok(McpBoardView {
        name: view.name,
        elements: view.elements,
        stroke_count: view.strokes.len(),
    })
}

/// Parses board elements from JSON, filling sensible default sizes and empty `id` (which
/// `Core` replaces with fresh 6-char ids while remapping `from`/`to` references in the batch).
pub fn parse_elements(raw: &Value, require_id: bool) -> Res<Vec<Element>> {
    let arr = raw
        .as_array()
        .ok_or("`elements` must be an array of board element objects")?;
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let mut obj = item
            .as_object()
            .ok_or_else(|| format!("element[{idx}] must be an object"))?
            .clone();
        if !obj.contains_key("id") {
            if require_id {
                return Err(format!("element[{idx}] is missing `id`"));
            }
            obj.insert("id".into(), Value::String(String::new()));
        }
        let kind = obj
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("card")
            .to_owned();
        if !obj.contains_key("type") {
            obj.insert("type".into(), Value::String(kind.clone()));
        }
        // Apply clean default dimensions for boxes when omitted by an agent.
        let is_conn = kind == "arrow" || kind == "line";
        if !is_conn {
            let (dw, dh) = match kind.as_str() {
                "frame" => (640, 420),
                "sticky" => (220, 160),
                "text" => (240, 48),
                "shape" => (180, 100),
                "ref" => (280, 140),
                "query" => (380, 260),
                _ => (280, 160),
            };
            obj.entry("w").or_insert_with(|| Value::from(dw));
            obj.entry("h").or_insert_with(|| Value::from(dh));
        }
        let el: Element = serde_json::from_value(Value::Object(obj))
            .map_err(|e| format!("element[{idx}]: {e}"))?;
        out.push(el);
    }
    Ok(out)
}

#[derive(Debug, Serialize)]
pub struct CreatedBoard {
    pub name: String,
    pub elements: Vec<String>,
}

pub fn create(core: &mut Core, name: &str, elements: Option<&Value>) -> Res<CreatedBoard> {
    if core.graph().board_by_name(name).is_some() {
        return Err(format!("board {name:?} already exists"));
    }
    let out = core
        .run(EditCmd::CreateBoard {
            name: name.to_owned(),
        })
        .map_err(err)?;
    let created_name = out
        .boards
        .into_iter()
        .next()
        .unwrap_or_else(|| name.to_owned());

    let added = if let Some(raw) = elements
        && !raw.is_null()
    {
        let els = parse_elements(raw, false)?;
        if els.is_empty() {
            Vec::new()
        } else {
            core.run(EditCmd::AddElements {
                board: created_name.clone(),
                elements: els,
            })
            .map_err(err)?
            .elements
        }
    } else {
        Vec::new()
    };

    core.save().map_err(err)?;
    Ok(CreatedBoard {
        name: created_name,
        elements: added,
    })
}

pub fn add_elements(core: &mut Core, board: &str, raw: &Value) -> Res<Vec<String>> {
    let elements = parse_elements(raw, false)?;
    if elements.is_empty() {
        return Ok(Vec::new());
    }
    let out = core
        .run(EditCmd::AddElements {
            board: board.to_owned(),
            elements,
        })
        .map_err(err)?;
    core.save().map_err(err)?;
    Ok(out.elements)
}

/// Updates existing elements by id. Fields omitted in the input are preserved from the existing
/// element on the board, so agents can tweak just `text`, `x`/`y`, `color`, etc.
pub fn update_elements(core: &mut Core, board: &str, raw: &Value) -> Res<Vec<String>> {
    let arr = raw
        .as_array()
        .ok_or("`elements` must be an array of element patches with `id`")?;
    let current = core.board_view(board, false).map_err(err)?;
    let by_id: std::collections::HashMap<String, Element> = current
        .elements
        .into_iter()
        .map(|e| (e.id.clone(), e))
        .collect();

    let mut updated = Vec::with_capacity(arr.len());
    let mut ids = Vec::with_capacity(arr.len());
    for (idx, patch) in arr.iter().enumerate() {
        let patch_obj = patch
            .as_object()
            .ok_or_else(|| format!("element[{idx}] must be an object"))?;
        let id = patch_obj
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("element[{idx}] is missing `id`"))?;
        let existing = by_id
            .get(id)
            .ok_or_else(|| format!("no element {id:?} on board {board:?}"))?;
        let mut merged = serde_json::to_value(existing)
            .map_err(|e| e.to_string())?
            .as_object()
            .cloned()
            .unwrap_or_default();
        for (k, v) in patch_obj {
            if v.is_null() {
                merged.remove(k);
            } else {
                merged.insert(k.clone(), v.clone());
            }
        }
        let el: Element = serde_json::from_value(Value::Object(merged))
            .map_err(|e| format!("element[{idx}]: {e}"))?;
        ids.push(el.id.clone());
        updated.push(el);
    }

    core.run(EditCmd::PutElements {
        board: board.to_owned(),
        elements: updated,
        typing: false,
    })
    .map_err(err)?;
    core.save().map_err(err)?;
    Ok(ids)
}

pub fn remove_elements(core: &mut Core, board: &str, ids: Vec<String>) -> Res {
    if ids.is_empty() {
        return Ok(());
    }
    core.run(EditCmd::RemoveElements {
        board: board.to_owned(),
        ids,
    })
    .map_err(err)?;
    core.save().map_err(err)?;
    Ok(())
}
