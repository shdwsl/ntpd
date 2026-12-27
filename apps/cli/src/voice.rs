//! Voice notes discovery, optional transcription, and post-processing audio cleanup for
//! `ntpd mcp` and CLI workflows.

use crate::tagged::{self, Address, Which};
use ntpd_api::{
    BlockKey, BlockView, Core, EditCmd, collect_audio_asset_refs, detect_transcribe_backend,
};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Serialize)]
pub struct VoiceAssetInfo {
    /// Relative path inside the graph, e.g. `assets/voice-20261227-190512.m4a`.
    pub asset_path: String,
    /// Absolute filesystem path to the audio file (usable directly by multimodal AI agents).
    pub abs_path: String,
    /// Whether the file currently exists on disk.
    pub exists: bool,
    /// File size in bytes, if present on disk.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// Lowercased file extension (`m4a`, `webm`, `ogg`, `mp3`, `wav`, …).
    pub ext: String,
}

#[derive(Debug, Serialize)]
pub struct VoiceNote {
    #[serde(flatten)]
    pub at: Address,
    pub status: Option<String>,
    pub closed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participants: Option<String>,
    pub audio: Vec<VoiceAssetInfo>,
    /// Configured/detected STT backend ready for `transcribe_voice`, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcribe_backend: Option<String>,
    /// Full block outline including properties, live timestamp markers, and any transcript.
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct TranscribeOutput {
    pub asset_path: String,
    pub backend: String,
    pub text: String,
    pub saved: bool,
}

#[derive(Debug, Serialize)]
pub struct DeletedAudio {
    pub deleted_files: Vec<String>,
    pub skipped_still_referenced: Vec<String>,
    pub updated_block: bool,
}

type Res<T = ()> = Result<T, String>;

fn err(e: ntpd_api::Error) -> String {
    e.to_string()
}

fn collect_block_audio(b: &BlockView, out: &mut Vec<String>) {
    for rel in collect_audio_asset_refs(&b.content) {
        if !out.contains(&rel) {
            out.push(rel);
        }
    }
    for (_, v) in &b.properties {
        for rel in collect_audio_asset_refs(v) {
            if !out.contains(&rel) {
                out.push(rel);
            }
        }
    }
    for child in &b.children {
        collect_block_audio(child, out);
    }
}

fn asset_info(core: &Core, rel: &str) -> VoiceAssetInfo {
    let abs = core
        .resolve_asset_path(rel)
        .unwrap_or_else(|_| core.root().join(rel));
    let meta = std::fs::metadata(&abs).ok();
    let exists = meta.as_ref().is_some_and(|m| m.is_file());
    let bytes = meta.filter(|m| m.is_file()).map(|m| m.len());
    let ext = abs
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    VoiceAssetInfo {
        asset_path: rel.to_owned(),
        abs_path: abs.display().to_string(),
        exists,
        bytes,
        ext,
    }
}

fn prop_value(b: &BlockView, key: &str) -> Option<String> {
    b.properties
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

fn build_voice_note(
    core: &Core,
    b: &BlockView,
    backend: &Option<String>,
) -> Res<VoiceNote> {
    let (status, closed) = tagged::status(core, b.key);
    let mut audio_refs = Vec::new();
    collect_block_audio(b, &mut audio_refs);
    let audio = audio_refs.iter().map(|r| asset_info(core, r)).collect();
    let mut text = String::new();
    tagged::outline(b, 0, &mut text);
    Ok(VoiceNote {
        at: tagged::address(core, b.key)?,
        status,
        closed,
        duration: prop_value(b, "duration"),
        source: prop_value(b, "source"),
        participants: prop_value(b, "participants"),
        audio,
        transcribe_backend: backend.clone(),
        text: text.trim_end().to_owned(),
    })
}

/// Lists voice notes: blocks carrying `#<tag>` (default from `[voice] tag = "voice"`) as well
/// as any blocks referencing audio files in `assets/` (if not already covered by a parent).
pub fn list(core: &Core, tag: Option<&str>, which: Which) -> Res<Vec<VoiceNote>> {
    let cfg = core.voice_config();
    let tag = tag
        .map(|t| t.trim().trim_start_matches('#'))
        .filter(|t| !t.is_empty())
        .unwrap_or(&cfg.tag);
    let backend = detect_transcribe_backend(&cfg);

    let mut seen: HashSet<BlockKey> = HashSet::new();
    let mut out = Vec::new();

    // 1. All blocks explicitly tagged `#<tag>`.
    for group in core.backlinks(tag).map_err(err)? {
        for b in &group.blocks {
            if !seen.insert(b.key) {
                continue;
            }
            mark_descendants(b, &mut seen);
            let (_, closed) = tagged::status(core, b.key);
            if keep_by_which(closed, which) {
                out.push(build_voice_note(core, b, &backend)?);
            }
        }
    }

    // 2. Untagged blocks that directly reference an audio file in `assets/`.
    let mut page_names: Vec<String> = core.pages().into_iter().map(|p| p.name).collect();
    page_names.sort();
    for name in page_names {
        let Ok(page) = core.page(&name) else { continue };
        scan_untagged_audio(core, &page.blocks, which, &backend, &mut seen, &mut out)?;
    }

    Ok(out)
}

fn keep_by_which(closed: bool, which: Which) -> bool {
    match which {
        Which::Open => !closed,
        Which::Closed => closed,
        Which::All => true,
    }
}

fn mark_descendants(b: &BlockView, seen: &mut HashSet<BlockKey>) {
    for c in &b.children {
        seen.insert(c.key);
        mark_descendants(c, seen);
    }
}

fn scan_untagged_audio(
    core: &Core,
    blocks: &[BlockView],
    which: Which,
    backend: &Option<String>,
    seen: &mut HashSet<BlockKey>,
    out: &mut Vec<VoiceNote>,
) -> Res {
    for b in blocks {
        if seen.contains(&b.key) {
            continue;
        }
        let own_audio = !collect_audio_asset_refs(&b.content).is_empty()
            || b.properties
                .iter()
                .any(|(_, v)| !collect_audio_asset_refs(v).is_empty());
        if own_audio {
            seen.insert(b.key);
            mark_descendants(b, seen);
            let (_, closed) = tagged::status(core, b.key);
            if keep_by_which(closed, which) {
                out.push(build_voice_note(core, b, backend)?);
            }
        } else {
            scan_untagged_audio(core, &b.children, which, backend, seen, out)?;
        }
    }
    Ok(())
}

/// Transcribes a voice note (by block address or `assets/...` path) via the configured STT
/// backend. When `save` is true and an address is provided, saves the transcript as a child
/// block under the voice note.
pub fn transcribe(
    core: &mut Core,
    at: Option<&Address>,
    asset_path: Option<&str>,
    language: Option<&str>,
    save: bool,
) -> Res<TranscribeOutput> {
    let resolved_asset = match asset_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(a) => a.to_owned(),
        None => {
            let addr = at.ok_or("either `asset_path` or block address (`page`, `path`, `hash`) is required")?;
            let key = tagged::resolve(core, addr)?;
            let assets = audio_refs_for_key(core, key)?;
            assets
                .into_iter()
                .next()
                .ok_or("no audio asset found on this block")?
        }
    };

    let result = core
        .transcribe_asset(&resolved_asset, language)
        .map_err(err)?;

    let mut saved = false;
    if save && let Some(addr) = at {
        let key = tagged::resolve(core, addr)?;
        let page = addr.page.clone();
        let paragraphs: Vec<&str> = result
            .text
            .split("\n\n")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let mut outline = String::from("- Transcript\n");
        if paragraphs.is_empty() {
            outline.push_str(&format!("  - {}\n", result.text.trim()));
        } else {
            for p in paragraphs {
                let mut lines = p.lines();
                if let Some(first) = lines.next() {
                    outline.push_str(&format!("  - {first}\n"));
                    for rest in lines {
                        outline.push_str(&format!("    {rest}\n"));
                    }
                }
            }
        }
        core.run(EditCmd::AddText {
            page,
            under: Some(key),
            text: outline,
        })
        .map_err(err)?;
        core.save().map_err(err)?;
        saved = true;
    }

    Ok(TranscribeOutput {
        asset_path: resolved_asset,
        backend: result.backend,
        text: result.text,
        saved,
    })
}

fn audio_refs_for_key(core: &Core, key: BlockKey) -> Res<Vec<String>> {
    let g = core.graph();
    let b = g.block(key).ok_or("block is gone")?;
    let mut refs = collect_audio_asset_refs(&b.content);
    for (_, v) in &b.properties {
        for rel in collect_audio_asset_refs(v) {
            if !refs.contains(&rel) {
                refs.push(rel);
            }
        }
    }
    let page = b.page;
    for child in g.children(page, Some(key)).map_err(|e| e.to_string())? {
        if let Some(cb) = g.block(*child) {
            for rel in collect_audio_asset_refs(&cb.content) {
                if !refs.contains(&rel) {
                    refs.push(rel);
                }
            }
        }
    }
    Ok(refs)
}

/// Removes Markdown links/embeds referencing any of `assets` from `text`.
fn strip_audio_links(text: &str, assets: &[String]) -> String {
    let mut lines: Vec<String> = Vec::new();
    for line in text.lines() {
        let mut cur = line.to_owned();
        for rel in assets {
            // Remove `![alt](assets/...)` and `[alt](assets/...)` occurrences.
            loop {
                let target = format!("({rel})");
                let Some(paren_pos) = cur.find(&target) else {
                    break;
                };
                let before = &cur[..paren_pos];
                let start = if let Some(bracket) = before.rfind('[') {
                    if bracket > 0 && before.as_bytes()[bracket - 1] == b'!' {
                        bracket - 1
                    } else {
                        bracket
                    }
                } else {
                    break;
                };
                let end = paren_pos + target.len();
                cur = format!("{}{}", cur[..start].trim_end(), cur[end..].trim_start());
            }
            // Fallback: bare asset path.
            if cur.contains(rel.as_str()) {
                cur = cur.replace(rel.as_str(), "").trim().to_owned();
            }
        }
        if !cur.trim().is_empty() {
            lines.push(cur);
        }
    }
    lines.join("\n")
}

/// Deletes the audio file(s) attached to a voice note block after processing/summarizing,
/// keeping the block text, children (markers/summary/transcript), and optionally marking it
/// `DONE` with a summary note.
pub fn delete_audio(
    core: &mut Core,
    at: &Address,
    mark_done: bool,
    note: Option<&str>,
) -> Res<DeletedAudio> {
    let key = tagged::resolve(core, at)?;
    let assets = audio_refs_for_key(core, key)?;
    if assets.is_empty() {
        return Err("no audio asset referenced by this block".into());
    }

    // 1. Clean references from the block content and properties so the note stays clean.
    let (old_content, old_props) = {
        let b = core.graph().block(key).ok_or("block is gone")?;
        (b.content.clone(), b.properties.clone())
    };
    let mut new_content = strip_audio_links(&old_content, &assets);
    if new_content.trim().is_empty() {
        new_content = "Voice note #voice".to_owned();
    }
    if new_content != old_content {
        core.run(EditCmd::SetContent {
            block: key,
            content: new_content,
        })
        .map_err(err)?;
    }

    let mut new_props: Vec<(String, String)> = old_props
        .into_iter()
        .filter(|(_, v)| !assets.iter().any(|a| v.contains(a.as_str())))
        .collect();
    if let Some((_, val)) = new_props.iter_mut().find(|(k, _)| k == "audio") {
        *val = "deleted".to_owned();
    } else {
        new_props.push(("audio".to_owned(), "deleted".to_owned()));
    }
    core.run(EditCmd::SetProperties {
        block: key,
        properties: new_props,
    })
    .map_err(err)?;

    // Also strip standalone audio-only child blocks if any.
    let child_keys: Vec<BlockKey> = {
        let g = core.graph();
        let page = g.block(key).ok_or("block is gone")?.page;
        g.children(page, Some(key))
            .map_err(|e| e.to_string())?
            .to_vec()
    };
    let mut empty_children = Vec::new();
    for ck in child_keys {
        let old = core
            .graph()
            .block(ck)
            .map(|b| b.content.clone())
            .unwrap_or_default();
        if assets.iter().any(|a| old.contains(a.as_str())) {
            let cleaned = strip_audio_links(&old, &assets);
            if cleaned.trim().is_empty() {
                empty_children.push(ck);
            } else {
                core.run(EditCmd::SetContent {
                    block: ck,
                    content: cleaned,
                })
                .map_err(err)?;
            }
        }
    }
    if !empty_children.is_empty() {
        core.run(EditCmd::Delete {
            blocks: empty_children,
        })
        .map_err(err)?;
    }

    if mark_done {
        // Recompute address after content update before calling set_status.
        let updated_at = tagged::address(core, key)?;
        tagged::set_status(core, &updated_at, Some(Some("DONE")), note)?;
    } else if let Some(note) = note.map(str::trim).filter(|n| !n.is_empty()) {
        tagged::add_child(core, key, note)?;
        core.save().map_err(err)?;
    } else {
        core.save().map_err(err)?;
    }

    // 2. Delete files from `assets/` only if no other page/board still references them.
    let all_assets = core.assets().map_err(err)?;
    let mut to_delete = Vec::new();
    let mut skipped = Vec::new();
    for rel in &assets {
        let still_used = all_assets
            .iter()
            .find(|a| a.path == *rel)
            .is_some_and(|a| !a.used_in.is_empty());
        if still_used {
            skipped.push(rel.clone());
        } else {
            to_delete.push(rel.clone());
        }
    }
    if !to_delete.is_empty() {
        core.delete_assets(&to_delete).map_err(err)?;
    }

    Ok(DeletedAudio {
        deleted_files: to_delete,
        skipped_still_referenced: skipped,
        updated_block: true,
    })
}
