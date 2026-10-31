//! Stylus strokes of a board (ARCHITECTURE §7): `boards/<name>.ink/<segment>.ink`.
//!
//! A segment is written once and never changed: new strokes go into a new segment, a removed
//! stroke is a tombstone in a later one. Segments from different devices have different names
//! (time + random), so merging is just having all files; reading doesn't depend on their order
//! (tombstones are collected first). Compaction rewrites everything live into one segment.
//!
//! A stroke never changes either: moving or recolouring makes a new stroke and a tombstone.
//!
//! Binary layout (little endian): `NTPI`, version byte, then records:
//! - `1` stroke: id u64, tool u8, flags u8 (1 = pressure, 2 = tilt), colour u32 (0xRRGGBB),
//!   size f32, point count (varint), points: x, y in 1/16 units as zigzag varints, the first
//!   absolute and then deltas; then a pressure byte per point (if flagged), then a tilt byte.
//! - `2` tombstone: id u64.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

const MAGIC: &[u8; 4] = b"NTPI";
const VERSION: u8 = 1;
/// Coordinates are stored in 1/16 board units.
const SCALE: f64 = 16.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    Pen = 0,
    Marker = 1,
}

impl Tool {
    pub fn name(self) -> &'static str {
        match self {
            Tool::Pen => "pen",
            Tool::Marker => "marker",
        }
    }

    pub fn from_name(s: &str) -> Option<Self> {
        match s {
            "pen" => Some(Tool::Pen),
            "marker" => Some(Tool::Marker),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
    /// 0..=1, `None` when the device doesn't report it.
    pub pressure: Option<f64>,
    /// 0 = upright, 1 = flat.
    pub tilt: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Stroke {
    pub id: u64,
    pub tool: Tool,
    /// 0xRRGGBB.
    pub color: u32,
    pub size: f32,
    pub points: Vec<Point>,
}

impl Stroke {
    /// Points as they come back from a segment (rounded to 1/16, pressure and tilt to 1/255).
    pub fn quantized(mut self) -> Self {
        let has_pressure = self.points.iter().any(|p| p.pressure.is_some());
        for p in &mut self.points {
            p.x = (p.x * SCALE).round() / SCALE;
            p.y = (p.y * SCALE).round() / SCALE;
            p.pressure = has_pressure.then(|| q8(p.pressure.unwrap_or(0.5)) as f64 / 255.0);
            p.tilt = q8(p.tilt) as f64 / 255.0;
        }
        self
    }

    /// Bounding box `[x1, y1, x2, y2]` of the points.
    pub fn bounds(&self) -> [f64; 4] {
        self.points.iter().fold(
            [f64::MAX, f64::MAX, f64::MIN, f64::MIN],
            |[a, b, c, d], p| [a.min(p.x), b.min(p.y), c.max(p.x), d.max(p.y)],
        )
    }
}

fn q8(v: f64) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// A fresh stroke id: milliseconds since 1970 above 20 random bits, so sorting by id (as the
/// live set does) is drawing order, and a moved stroke (a new one) comes out on top.
pub fn new_stroke_id() -> u64 {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    (ms << 20) | fastrand::u64(1..1 << 20)
}

/// File name for a new segment: sorts by time, unique across devices.
pub fn segment_name(now_ms: u64) -> String {
    let rand: String = (0..4)
        .map(|_| fastrand::alphanumeric().to_ascii_lowercase())
        .collect();
    format!("{now_ms:013}-{rand}.ink")
}

pub fn encode(strokes: &[&Stroke], tombstones: &[u64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        16 + strokes
            .iter()
            .map(|s| 20 + s.points.len() * 4)
            .sum::<usize>(),
    );
    out.extend_from_slice(MAGIC);
    out.push(VERSION);
    for s in strokes {
        out.push(1);
        out.extend_from_slice(&s.id.to_le_bytes());
        out.push(s.tool as u8);
        let pressure = s.points.iter().any(|p| p.pressure.is_some());
        let tilt = s.points.iter().any(|p| p.tilt != 0.0);
        out.push(pressure as u8 | (tilt as u8) << 1);
        out.extend_from_slice(&s.color.to_le_bytes());
        out.extend_from_slice(&s.size.to_le_bytes());
        varint(&mut out, s.points.len() as u64);
        let (mut px, mut py) = (0i64, 0i64);
        for p in &s.points {
            let (x, y) = ((p.x * SCALE).round() as i64, (p.y * SCALE).round() as i64);
            varint(&mut out, zigzag(x - px));
            varint(&mut out, zigzag(y - py));
            (px, py) = (x, y);
        }
        if pressure {
            out.extend(s.points.iter().map(|p| q8(p.pressure.unwrap_or(0.5))));
        }
        if tilt {
            out.extend(s.points.iter().map(|p| q8(p.tilt)));
        }
    }
    for id in tombstones {
        out.push(2);
        out.extend_from_slice(&id.to_le_bytes());
    }
    out
}

#[derive(Debug, Default, PartialEq)]
pub struct Segment {
    pub strokes: Vec<Stroke>,
    pub tombstones: Vec<u64>,
}

pub fn decode(data: &[u8]) -> Result<Segment, String> {
    let mut r = Reader { data, at: 0 };
    if r.take(4)? != MAGIC {
        return Err("not an ink segment".into());
    }
    let v = r.u8()?;
    if v != VERSION {
        return Err(format!("ink segment version {v} isn't supported"));
    }
    let mut seg = Segment::default();
    while r.at < data.len() {
        match r.u8()? {
            1 => {
                let id = r.u64()?;
                let tool = match r.u8()? {
                    0 => Tool::Pen,
                    1 => Tool::Marker,
                    t => return Err(format!("unknown ink tool {t}")),
                };
                let flags = r.u8()?;
                let color = u32::from_le_bytes(r.take(4)?.try_into().expect("4 bytes"));
                let size = f32::from_le_bytes(r.take(4)?.try_into().expect("4 bytes"));
                let n = r.varint()? as usize;
                if n > data.len() {
                    return Err("bad point count".into());
                }
                let (mut x, mut y) = (0i64, 0i64);
                let mut points = Vec::with_capacity(n);
                for _ in 0..n {
                    x += unzigzag(r.varint()?);
                    y += unzigzag(r.varint()?);
                    points.push(Point {
                        x: x as f64 / SCALE,
                        y: y as f64 / SCALE,
                        pressure: None,
                        tilt: 0.0,
                    });
                }
                if flags & 1 != 0 {
                    for (p, b) in points.iter_mut().zip(r.take(n)?) {
                        p.pressure = Some(*b as f64 / 255.0);
                    }
                }
                if flags & 2 != 0 {
                    for (p, b) in points.iter_mut().zip(r.take(n)?) {
                        p.tilt = *b as f64 / 255.0;
                    }
                }
                seg.strokes.push(Stroke {
                    id,
                    tool,
                    color,
                    size,
                    points,
                });
            }
            2 => seg.tombstones.push(r.u64()?),
            k => return Err(format!("unknown ink record {k}")),
        }
    }
    Ok(seg)
}

/// Live strokes of a set of segments, whatever their order: everything added minus everything
/// tombstoned. A stroke in two segments (two devices compacted) counts once.
pub fn live(segments: &[Segment]) -> BTreeMap<u64, Stroke> {
    let dead: HashSet<u64> = segments
        .iter()
        .flat_map(|s| s.tombstones.iter().copied())
        .collect();
    segments
        .iter()
        .flat_map(|s| &s.strokes)
        .filter(|s| !dead.contains(&s.id))
        .map(|s| (s.id, s.clone()))
        .collect()
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let s = self
            .data
            .get(self.at..self.at + n)
            .ok_or("ink segment is cut short")?;
        self.at += n;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(
            self.take(8)?.try_into().expect("8 bytes"),
        ))
    }
    fn varint(&mut self) -> Result<u64, String> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let b = self.u8()?;
            v |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Ok(v);
            }
        }
        Err("bad varint".into())
    }
}

fn varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push((v as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn zigzag(v: i64) -> u64 {
    ((v << 1) ^ (v >> 63)) as u64
}

fn unzigzag(v: u64) -> i64 {
    ((v >> 1) as i64) ^ -((v & 1) as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke(id: u64, n: usize, pressure: bool) -> Stroke {
        Stroke {
            id,
            tool: if pressure { Tool::Pen } else { Tool::Marker },
            color: 0x1d1d1f,
            size: 4.0,
            points: (0..n)
                .map(|i| Point {
                    x: 100.0 + i as f64 * 1.37,
                    y: -50.0 + (i as f64 * 0.3).sin() * 20.0,
                    pressure: pressure.then_some(i as f64 / n as f64),
                    tilt: if pressure { 0.0 } else { 0.4 },
                })
                .collect(),
        }
        .quantized()
    }

    #[test]
    fn round_trip_and_size() {
        let a = stroke(1, 200, true);
        let b = stroke(u64::MAX, 50, false);
        let data = encode(&[&a, &b], &[7, 8]);
        let seg = decode(&data).unwrap();
        assert_eq!(seg.strokes, vec![a.clone(), b]);
        assert_eq!(seg.tombstones, vec![7, 8]);
        // Small steps take ~2 bytes per coordinate plus pressure: far below 16 bytes of f64s.
        assert!(data.len() < 200 * 6 + 50 * 6 + 100, "{} bytes", data.len());
        assert!(decode(&data[..data.len() - 3]).is_err());
        assert!(decode(b"nope").is_err());
    }

    #[test]
    fn live_set_ignores_segment_order() {
        let s1 = Segment {
            strokes: vec![stroke(1, 3, true), stroke(2, 3, true)],
            tombstones: vec![],
        };
        let s2 = Segment {
            strokes: vec![stroke(3, 3, true)],
            tombstones: vec![1],
        };
        // Another device's compaction still has 1 and 2.
        let s3 = Segment {
            strokes: vec![stroke(1, 3, true), stroke(2, 3, true)],
            tombstones: vec![],
        };
        for order in [[&s1, &s2, &s3], [&s3, &s2, &s1]] {
            let segs: Vec<Segment> = order
                .iter()
                .map(|s| Segment {
                    strokes: s.strokes.clone(),
                    tombstones: s.tombstones.clone(),
                })
                .collect();
            assert_eq!(live(&segs).keys().copied().collect::<Vec<_>>(), vec![2, 3]);
        }
    }

    #[test]
    fn stroke_ids_sort_by_time() {
        let a = new_stroke_id();
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert!(new_stroke_id() > a && a != 0);
    }

    #[test]
    fn segment_names_sort_by_time() {
        let a = segment_name(1_700_000_000_000);
        let b = segment_name(1_800_000_000_000);
        assert!(a < b && a.ends_with(".ink"));
    }
}
