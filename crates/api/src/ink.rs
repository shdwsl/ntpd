//! Board ink at the API boundary: strokes as outlines to fill (computed here, in Rust, so they
//! match the native wet-ink layer exactly), and the commands that draw, erase and transform.
//!
//! Tool presets live here and are mirrored by the app's wet ink (`ink.ts`, the iOS plugin).

use crate::{Core, Result};
use ntpd_board::ink::{Point, Stroke, Tool, new_stroke_id};
use ntpd_model::{BoardKey, Graph, Op, edit};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize)]
pub struct StrokeView {
    /// Hex (ids are 64-bit; JS numbers aren't).
    pub id: String,
    pub tool: &'static str,
    pub color: String,
    pub size: f32,
    /// Filled polygon `[x0, y0, x1, y1, …]` in board units (left out on request).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outline: Option<std::sync::Arc<Vec<f32>>>,
    /// `[x1, y1, x2, y2]` of the outline.
    pub bounds: [f32; 4],
}

/// A stroke as drawn: points `[x, y, pressure (< 0: none), tilt]`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NewStroke {
    pub tool: String,
    pub color: String,
    pub size: f32,
    pub points: Vec<[f64; 4]>,
}

pub fn id_hex(id: u64) -> String {
    format!("{id:016x}")
}

pub(crate) fn parse_id(s: &str) -> Result<u64> {
    u64::from_str_radix(s, 16).map_err(|_| ntpd_model::Error::NoElement(s.to_owned()).into())
}

fn parse_color(s: &str) -> u32 {
    u32::from_str_radix(s.trim_start_matches('#'), 16).unwrap_or(0x1d1d1f) & 0xffffff
}

/// Geometry options of a tool (`last`: the stroke is finished).
pub fn options(tool: Tool, size: f32, pressure: bool) -> ntpd_ink::StrokeOptions {
    let base = ntpd_ink::StrokeOptions {
        size: size as f64,
        smoothing: 0.5,
        simulate_pressure: !pressure,
        last: true,
        ..Default::default()
    };
    match tool {
        Tool::Pen => ntpd_ink::StrokeOptions {
            thinning: 0.6,
            streamline: 0.3,
            ..base
        },
        Tool::Marker => ntpd_ink::StrokeOptions {
            thinning: 0.0,
            streamline: 0.4,
            simulate_pressure: false,
            tilt_width: 1.5,
            ..base
        },
    }
}

pub(crate) fn outline(s: &Stroke) -> Vec<f32> {
    let pressure = s.points.iter().any(|p| p.pressure.is_some());
    let input: Vec<ntpd_ink::InputPoint> = s
        .points
        .iter()
        .map(|p| ntpd_ink::InputPoint {
            x: p.x,
            y: p.y,
            pressure: p.pressure,
            tilt: p.tilt,
        })
        .collect();
    ntpd_ink::stroke(&input, &options(s.tool, s.size, pressure))
        .into_iter()
        .map(|v| v as f32)
        .collect()
}

impl Core {
    /// Outlines of some strokes of a board, by id; unknown ids are left out.
    pub fn stroke_outlines(
        &self,
        board: &str,
        ids: &[String],
    ) -> Result<std::collections::HashMap<String, std::sync::Arc<Vec<f32>>>> {
        let key = self.board_key(board)?;
        let b = self.graph.board(key).expect("exists");
        let mut cache = self.outlines.borrow_mut();
        Ok(ids
            .iter()
            .filter_map(|h| {
                let s = b.strokes.get(&parse_id(h).ok()?)?;
                let o = cache
                    .entry(s.id)
                    .or_insert_with(|| std::sync::Arc::new(outline(s)));
                Some((h.clone(), o.clone()))
            })
            .collect())
    }

    pub(crate) fn stroke_views(&self, board: BoardKey, outlines: bool) -> Vec<StrokeView> {
        let b = self.graph.board(board).expect("exists");
        let mut cache = self.outlines.borrow_mut();
        b.strokes
            .values()
            .map(|s| {
                let outline = cache
                    .entry(s.id)
                    .or_insert_with(|| std::sync::Arc::new(outline(s)))
                    .clone();
                let mut bounds = [f32::MAX, f32::MAX, f32::MIN, f32::MIN];
                for c in outline.chunks(2) {
                    bounds = [
                        bounds[0].min(c[0]),
                        bounds[1].min(c[1]),
                        bounds[2].max(c[0]),
                        bounds[3].max(c[1]),
                    ];
                }
                StrokeView {
                    id: id_hex(s.id),
                    tool: s.tool.name(),
                    color: format!("#{:06x}", s.color),
                    size: s.size,
                    outline: outlines.then_some(outline),
                    bounds,
                }
            })
            .collect()
    }
}

pub(crate) fn add(
    g: &Graph,
    board: BoardKey,
    s: NewStroke,
    attach_to: Option<&str>,
) -> Result<(edit::Edit, String)> {
    let tool = Tool::from_name(&s.tool)
        .ok_or_else(|| ntpd_model::Error::BadElement(format!("unknown ink tool {}", s.tool)))?;
    let stroke = Stroke {
        id: new_stroke_id(),
        tool,
        color: parse_color(&s.color),
        size: s.size.clamp(0.5, 200.0),
        points: s
            .points
            .iter()
            .map(|&[x, y, p, t]| Point {
                x,
                y,
                pressure: (p >= 0.0).then_some(p),
                tilt: t,
            })
            .collect(),
    }
    .quantized();
    let id = id_hex(stroke.id);
    let mut ops = vec![Op::AddStrokes {
        board,
        strokes: vec![stroke],
    }];
    if let Some(el_id) = attach_to
        && let Some(b) = g.board(board)
        && let Some(el) = b.elements.get(el_id)
    {
        let mut updated = el.clone();
        let mut strokes: Vec<serde_json::Value> = updated
            .extra
            .get("strokes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|v| {
                        v.as_str()
                            .and_then(|hex| u64::from_str_radix(hex, 16).ok())
                            .is_some_and(|sid| b.strokes.contains_key(&sid))
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        strokes.push(serde_json::Value::String(id.clone()));
        updated
            .extra
            .insert("strokes".to_string(), serde_json::Value::Array(strokes));
        ops.push(Op::PutElement {
            board,
            element: Box::new(updated),
        });
    }
    Ok((edit::Edit { ops, focus: None }, id))
}

pub(crate) fn remove(board: BoardKey, ids: &[String]) -> Result<edit::Edit> {
    let ids = ids
        .iter()
        .map(|s| parse_id(s))
        .collect::<Result<Vec<_>>>()?;
    Ok(edit::Edit {
        ops: vec![Op::RemoveStrokes { board, ids }],
        focus: None,
    })
}

/// Lasso: moved by `(dx, dy)` after scaling by `scale` around `(ox, oy)`, maybe recoloured.
/// Strokes don't change, so these become new strokes (one step). Returns the new ids.
#[allow(clippy::too_many_arguments)]
pub(crate) fn transform(
    g: &Graph,
    board: BoardKey,
    ids: &[String],
    dx: f64,
    dy: f64,
    scale: f64,
    origin: [f64; 2],
    color: Option<&str>,
) -> Result<(edit::Edit, Vec<String>)> {
    let b = g.board(board).expect("checked");
    let ids = ids
        .iter()
        .map(|s| parse_id(s))
        .collect::<Result<Vec<_>>>()?;
    let scale = if scale.is_finite() && scale > 0.01 {
        scale
    } else {
        1.0
    };
    let mut new = vec![];
    for id in &ids {
        let s = b
            .strokes
            .get(id)
            .ok_or_else(|| ntpd_model::Error::NoElement(id_hex(*id)))?;
        new.push(
            Stroke {
                id: new_stroke_id(),
                color: color.map_or(s.color, parse_color),
                size: (s.size as f64 * scale) as f32,
                points: s
                    .points
                    .iter()
                    .map(|p| Point {
                        x: origin[0] + (p.x - origin[0]) * scale + dx,
                        y: origin[1] + (p.y - origin[1]) * scale + dy,
                        ..*p
                    })
                    .collect(),
                ..s.clone()
            }
            .quantized(),
        );
    }
    let out = new.iter().map(|s| id_hex(s.id)).collect();
    Ok((
        edit::Edit {
            ops: vec![
                Op::RemoveStrokes { board, ids },
                Op::AddStrokes {
                    board,
                    strokes: new,
                },
            ],
            focus: None,
        },
        out,
    ))
}

fn seg_dist(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let len2 = dx * dx + dy * dy;
    let t = if len2 == 0.0 {
        0.0
    } else {
        (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2).clamp(0.0, 1.0)
    };
    (p[0] - a[0] - t * dx).hypot(p[1] - a[1] - t * dy)
}

/// Eraser along `path`: whole strokes it touches, or (`partial`) only the touched parts, the
/// rest of each stroke staying as new strokes.
pub(crate) fn erase(
    g: &Graph,
    board: BoardKey,
    path: &[[f64; 2]],
    radius: f64,
    partial: bool,
) -> edit::Edit {
    let b = g.board(board).expect("checked");
    let segs: Vec<([f64; 2], [f64; 2])> = match path {
        [] => vec![],
        [p] => vec![(*p, *p)],
        _ => path.windows(2).map(|w| (w[0], w[1])).collect(),
    };
    let (mut x1, mut y1, mut x2, mut y2) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for p in path {
        (x1, y1, x2, y2) = (x1.min(p[0]), y1.min(p[1]), x2.max(p[0]), y2.max(p[1]));
    }
    let mut gone = vec![];
    let mut pieces = vec![];
    for s in b.strokes.values() {
        let r = radius + s.size as f64 / 2.0;
        let [sx1, sy1, sx2, sy2] = s.bounds();
        if sx2 < x1 - r || sx1 > x2 + r || sy2 < y1 - r || sy1 > y2 + r {
            continue;
        }
        let hit: Vec<bool> = s
            .points
            .iter()
            .map(|p| segs.iter().any(|&(a, c)| seg_dist([p.x, p.y], a, c) <= r))
            .collect();
        if !hit.contains(&true) {
            continue;
        }
        gone.push(s.id);
        if partial {
            let mut run = vec![];
            for (p, h) in s.points.iter().zip(&hit) {
                if *h {
                    if run.len() >= 2 {
                        pieces.push(Stroke {
                            id: new_stroke_id(),
                            points: std::mem::take(&mut run),
                            ..s.clone()
                        });
                    }
                    run.clear();
                } else {
                    run.push(*p);
                }
            }
            if run.len() >= 2 {
                pieces.push(Stroke {
                    id: new_stroke_id(),
                    points: run,
                    ..s.clone()
                });
            }
        }
    }
    let mut ops = vec![];
    if !gone.is_empty() {
        ops.push(Op::RemoveStrokes { board, ids: gone });
    }
    if !pieces.is_empty() {
        ops.push(Op::AddStrokes {
            board,
            strokes: pieces,
        });
    }
    edit::Edit { ops, focus: None }
}

/// "Hold at the end": the stroke's points as a clean shape, if it looks like one.
pub fn recognize(points: &[[f64; 4]]) -> Option<(String, Vec<[f64; 4]>)> {
    let input: Vec<ntpd_ink::InputPoint> = points
        .iter()
        .map(|&[x, y, p, t]| ntpd_ink::InputPoint {
            x,
            y,
            pressure: (p >= 0.0).then_some(p),
            tilt: t,
        })
        .collect();
    let (shape, pts) = ntpd_ink::shapes::recognize(&input)?;
    Some((
        format!("{shape:?}").to_lowercase(),
        pts.iter()
            .map(|p| [p.x, p.y, p.pressure.unwrap_or(-1.0), p.tilt])
            .collect(),
    ))
}
