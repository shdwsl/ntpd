//! Stroke geometry: input points → filled outline polygon.
//!
//! Port of perfect-freehand 1.2.3 (`getStrokePoints` + `getStrokeOutlinePoints`), kept
//! operation-for-operation identical so the output matches the JS library (see `tests/`).
//! Extension: optional per-point tilt widening (`tilt_width`), off by default.
//!
//! All math is f64 so that the same input gives bit-identical output on every platform
//! and in both ink layers (native wet ink via [`ffi`], dry ink via the app).

pub mod ffi;
pub mod shapes;

use std::f64::consts::PI;

type Vec2 = [f64; 2];

const FIXED_PI: f64 = PI + 0.0001;
const RATE_OF_PRESSURE_CHANGE: f64 = 0.275;
const DEFAULT_PRESSURE: f64 = 0.5;
const DEFAULT_FIRST_PRESSURE: f64 = 0.25;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InputPoint {
    pub x: f64,
    pub y: f64,
    /// Normalized 0..=1. `None` (or negative over FFI) means "not reported".
    pub pressure: Option<f64>,
    /// 0 = pen vertical, 1 = pen flat. Only used when `tilt_width > 0`.
    pub tilt: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct StrokeOptions {
    pub size: f64,
    pub thinning: f64,
    pub smoothing: f64,
    pub streamline: f64,
    pub simulate_pressure: bool,
    pub cap_start: bool,
    pub cap_end: bool,
    /// Taper length; 0 = no taper.
    pub taper_start: f64,
    pub taper_end: f64,
    /// Stroke is finished: the last point is used as-is instead of being streamlined.
    pub last: bool,
    /// Radius multiplier `1 + tilt_width * tilt`. Not part of perfect-freehand.
    pub tilt_width: f64,
}

impl Default for StrokeOptions {
    fn default() -> Self {
        Self {
            size: 16.0,
            thinning: 0.5,
            smoothing: 0.5,
            streamline: 0.5,
            simulate_pressure: true,
            cap_start: true,
            cap_end: true,
            taper_start: 0.0,
            taper_end: 0.0,
            last: false,
            tilt_width: 0.0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct StrokePoint {
    pub point: Vec2,
    pub pressure: f64,
    pub tilt: f64,
    pub vector: Vec2,
    pub distance: f64,
    pub running_length: f64,
}

/// Outline polygon of a stroke, as flat `[x0, y0, x1, y1, …]`.
pub fn stroke(input: &[InputPoint], opts: &StrokeOptions) -> Vec<f64> {
    outline(&stroke_points(input, opts), opts)
        .into_iter()
        .flatten()
        .collect()
}

/// Stable hash of an outline (FNV-1a over f64 bits) — to check that two layers got the same geometry.
pub fn checksum(outline: &[f64]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for v in outline {
        for b in v.to_bits().to_le_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    h
}

// --- vector helpers (names follow perfect-freehand's vec.ts) ---

fn add(a: Vec2, b: Vec2) -> Vec2 {
    [a[0] + b[0], a[1] + b[1]]
}
fn sub(a: Vec2, b: Vec2) -> Vec2 {
    [a[0] - b[0], a[1] - b[1]]
}
fn mul(a: Vec2, n: f64) -> Vec2 {
    [a[0] * n, a[1] * n]
}
fn neg(a: Vec2) -> Vec2 {
    [-a[0], -a[1]]
}
fn per(a: Vec2) -> Vec2 {
    [a[1], -a[0]]
}
fn dpr(a: Vec2, b: Vec2) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}
fn len(a: Vec2) -> f64 {
    a[0].hypot(a[1])
}
fn uni(a: Vec2) -> Vec2 {
    let l = len(a);
    [a[0] / l, a[1] / l]
}
fn dist(a: Vec2, b: Vec2) -> f64 {
    (a[1] - b[1]).hypot(a[0] - b[0])
}
fn dist2(a: Vec2, b: Vec2) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    dx * dx + dy * dy
}
fn lrp(a: Vec2, b: Vec2, t: f64) -> Vec2 {
    add(a, mul(sub(b, a), t))
}
fn prj(a: Vec2, b: Vec2, c: f64) -> Vec2 {
    add(a, mul(b, c))
}
fn rot_around(a: Vec2, c: Vec2, r: f64) -> Vec2 {
    let s = r.sin();
    let co = r.cos();
    let px = a[0] - c[0];
    let py = a[1] - c[1];
    [px * co - py * s + c[0], px * s + py * co + c[1]]
}

fn stroke_radius(size: f64, thinning: f64, pressure: f64) -> f64 {
    size * (0.5 - thinning * (0.5 - pressure))
}

fn simulated_pressure(prev: f64, distance: f64, size: f64) -> f64 {
    let sp = (distance / size).min(1.0);
    let rp = (1.0 - sp).min(1.0);
    (prev + (rp - prev) * (sp * RATE_OF_PRESSURE_CHANGE)).min(1.0)
}

fn ease_taper_start(t: f64) -> f64 {
    t * (2.0 - t)
}
fn ease_taper_end(t: f64) -> f64 {
    let t = t - 1.0;
    t * t * t + 1.0
}

#[derive(Clone, Copy)]
struct Raw {
    p: Vec2,
    pressure: Option<f64>,
    tilt: f64,
}

/// perfect-freehand `getStrokePoints`.
pub fn stroke_points(input: &[InputPoint], opts: &StrokeOptions) -> Vec<StrokePoint> {
    if input.is_empty() {
        return Vec::new();
    }
    let t = 0.15 + (1.0 - opts.streamline) * 0.85;
    let valid = |p: Option<f64>| p.filter(|v| *v >= 0.0);

    let mut pts: Vec<Raw> = input
        .iter()
        .map(|p| Raw {
            p: [p.x, p.y],
            pressure: p.pressure,
            tilt: p.tilt,
        })
        .collect();

    if pts.len() == 2 {
        let last = pts[1];
        pts.truncate(1);
        for i in 1..5 {
            // JS lerp drops the pressure component.
            pts.push(Raw {
                p: lrp(pts[0].p, last.p, i as f64 / 4.0),
                pressure: None,
                tilt: last.tilt,
            });
        }
    }
    if pts.len() == 1 {
        let first = pts[0];
        pts.push(Raw {
            p: add(first.p, [1.0, 1.0]),
            ..first
        });
    }

    let mut out = vec![StrokePoint {
        point: pts[0].p,
        pressure: valid(pts[0].pressure).unwrap_or(DEFAULT_FIRST_PRESSURE),
        tilt: pts[0].tilt,
        vector: [1.0, 1.0],
        distance: 0.0,
        running_length: 0.0,
    }];
    let mut has_reached_min_length = false;
    let mut running_length = 0.0;
    let max = pts.len() - 1;

    for (i, raw) in pts.iter().enumerate().skip(1) {
        let prev = *out.last().unwrap();
        let point = if opts.last && i == max {
            raw.p
        } else {
            lrp(prev.point, raw.p, t)
        };
        if prev.point == point {
            continue;
        }
        let distance = dist(point, prev.point);
        running_length += distance;
        if i < max && !has_reached_min_length {
            if running_length < opts.size {
                continue;
            }
            has_reached_min_length = true;
        }
        out.push(StrokePoint {
            point,
            pressure: valid(raw.pressure).unwrap_or(DEFAULT_PRESSURE),
            tilt: raw.tilt,
            vector: uni(sub(prev.point, point)),
            distance,
            running_length,
        });
    }
    out[0].vector = out.get(1).map(|p| p.vector).unwrap_or([0.0, 0.0]);
    out
}

/// perfect-freehand `getStrokeOutlinePoints`.
pub fn outline(points: &[StrokePoint], opts: &StrokeOptions) -> Vec<Vec2> {
    let size = opts.size;
    if points.is_empty() || size <= 0.0 {
        return Vec::new();
    }
    let n = points.len();
    let total_length = points[n - 1].running_length;
    let taper_start = opts.taper_start;
    let taper_end = opts.taper_end;
    let min_distance = (size * opts.smoothing).powi(2);

    let mut left: Vec<Vec2> = Vec::new();
    let mut right: Vec<Vec2> = Vec::new();

    let mut prev_pressure = points.iter().take(10).fold(points[0].pressure, |acc, p| {
        let pressure = if opts.simulate_pressure {
            simulated_pressure(acc, p.distance, size)
        } else {
            p.pressure
        };
        (acc + pressure) / 2.0
    });

    let mut radius = stroke_radius(size, opts.thinning, points[n - 1].pressure);
    let mut first_radius: Option<f64> = None;
    let mut prev_vector = points[0].vector;
    let mut pl = points[0].point;
    let mut pr = pl;
    let mut tl;
    let mut tr;
    let mut is_prev_sharp = false;

    for i in 0..n {
        let StrokePoint {
            point,
            vector,
            distance,
            running_length,
            tilt,
            ..
        } = points[i];
        let mut pressure = points[i].pressure;
        let is_last = i == n - 1;
        if !is_last && total_length - running_length < 3.0 {
            continue;
        }

        if opts.thinning != 0.0 {
            if opts.simulate_pressure {
                pressure = simulated_pressure(prev_pressure, distance, size);
            }
            radius = stroke_radius(size, opts.thinning, pressure);
        } else {
            radius = size / 2.0;
        }
        if opts.tilt_width > 0.0 {
            radius *= 1.0 + opts.tilt_width * tilt;
        }
        if first_radius.is_none() {
            first_radius = Some(radius);
        }

        let ts = if running_length < taper_start {
            ease_taper_start(running_length / taper_start)
        } else {
            1.0
        };
        let te = if total_length - running_length < taper_end {
            ease_taper_end((total_length - running_length) / taper_end)
        } else {
            1.0
        };
        radius = (radius * ts.min(te)).max(0.01);

        let next_vector = if is_last {
            vector
        } else {
            points[i + 1].vector
        };
        let next_dpr = if is_last {
            1.0
        } else {
            dpr(vector, next_vector)
        };
        let is_sharp = dpr(vector, prev_vector) < 0.0 && !is_prev_sharp;
        let is_next_sharp = next_dpr < 0.0;

        if is_sharp || is_next_sharp {
            let offset = mul(per(prev_vector), radius);
            let mut t = 0.0;
            while t <= 1.0 {
                tl = rot_around(sub(point, offset), point, FIXED_PI * t);
                left.push(tl);
                tr = rot_around(add(point, offset), point, FIXED_PI * -t);
                right.push(tr);
                pl = tl;
                pr = tr;
                t += 0.07692307692307693;
            }
            if is_next_sharp {
                is_prev_sharp = true;
            }
            continue;
        }
        is_prev_sharp = false;

        if is_last {
            let offset = mul(per(vector), radius);
            left.push(sub(point, offset));
            right.push(add(point, offset));
            continue;
        }

        let offset = mul(per(lrp(next_vector, vector, next_dpr)), radius);
        tl = sub(point, offset);
        if i <= 1 || dist2(pl, tl) > min_distance {
            left.push(tl);
            pl = tl;
        }
        tr = add(point, offset);
        if i <= 1 || dist2(pr, tr) > min_distance {
            right.push(tr);
            pr = tr;
        }
        prev_pressure = pressure;
        prev_vector = vector;
    }

    let first_point = points[0].point;
    let last_point = if n > 1 {
        points[n - 1].point
    } else {
        add(points[0].point, [1.0, 1.0])
    };
    let mut start_cap: Vec<Vec2> = Vec::new();
    let mut end_cap: Vec<Vec2> = Vec::new();
    let tapered = taper_start != 0.0 || taper_end != 0.0;

    if n == 1 {
        if !tapered || opts.last {
            let r = first_radius.unwrap_or(radius);
            let start = prj(
                first_point,
                uni(per(sub(first_point, add(first_point, [1.0, 1.0])))),
                -r,
            );
            let mut dot = Vec::new();
            let step = 1.0 / 13.0;
            let mut t = step;
            while t <= 1.0 {
                dot.push(rot_around(start, first_point, FIXED_PI * 2.0 * t));
                t += step;
            }
            return dot;
        }
    } else {
        if taper_start != 0.0 {
            // tapered start: no cap
        } else if opts.cap_start {
            let step = 1.0 / 13.0;
            let mut t = step;
            while t <= 1.0 {
                start_cap.push(rot_around(right[0], first_point, FIXED_PI * t));
                t += step;
            }
        } else {
            let corners = sub(left[0], right[0]);
            let a = mul(corners, 0.5);
            let b = mul(corners, 0.51);
            start_cap.extend([
                sub(first_point, a),
                sub(first_point, b),
                add(first_point, b),
                add(first_point, a),
            ]);
        }

        let direction = per(neg(points[n - 1].vector));
        if taper_end != 0.0 {
            end_cap.push(last_point);
        } else if opts.cap_end {
            let start = prj(last_point, direction, radius);
            let step = 1.0 / 29.0;
            let mut t = step;
            while t < 1.0 {
                end_cap.push(rot_around(start, last_point, FIXED_PI * 3.0 * t));
                t += step;
            }
        } else {
            end_cap.extend([
                add(last_point, mul(direction, radius)),
                add(last_point, mul(direction, radius * 0.99)),
                sub(last_point, mul(direction, radius * 0.99)),
                sub(last_point, mul(direction, radius)),
            ]);
        }
    }

    right.reverse();
    left.extend(end_cap);
    left.extend(right);
    left.extend(start_cap);
    left
}
