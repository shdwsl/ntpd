//! "Hold at the end" shape recognition: a rough stroke becomes a straight line, a triangle,
//! a rectangle (or another quadrilateral) or an ellipse — still ink, just clean points.

use crate::InputPoint;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    Line,
    Triangle,
    Rectangle,
    Quad,
    Ellipse,
}

type P = [f64; 2];

fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

/// Distance from `p` to segment `a`–`b`.
fn seg_dist(p: P, a: P, b: P) -> f64 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let len2 = dx * dx + dy * dy;
    if len2 == 0.0 {
        return dist(p, a);
    }
    let t = (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2).clamp(0.0, 1.0);
    dist(p, [a[0] + t * dx, a[1] + t * dy])
}

/// Ramer–Douglas–Peucker: indices of the kept points.
fn rdp(pts: &[P], eps: f64, from: usize, to: usize, out: &mut Vec<usize>) {
    let (mut best, mut at) = (0.0, from);
    for i in from + 1..to {
        let d = seg_dist(pts[i], pts[from], pts[to]);
        if d > best {
            (best, at) = (d, i);
        }
    }
    if best > eps {
        rdp(pts, eps, from, at, out);
        out.push(at);
        rdp(pts, eps, at, to, out);
    }
}

/// Points along a polyline, about `step` apart.
fn densify(corners: &[P], step: f64) -> Vec<P> {
    let mut out = vec![corners[0]];
    for w in corners.windows(2) {
        let n = (dist(w[0], w[1]) / step).ceil().max(1.0) as usize;
        for i in 1..=n {
            let t = i as f64 / n as f64;
            out.push([
                w[0][0] + (w[1][0] - w[0][0]) * t,
                w[0][1] + (w[1][1] - w[0][1]) * t,
            ]);
        }
    }
    out
}

/// The cleaned-up stroke, or `None` if it doesn't look like any shape.
pub fn recognize(input: &[InputPoint]) -> Option<(Shape, Vec<InputPoint>)> {
    if input.len() < 3 {
        return None;
    }
    let pts: Vec<P> = input.iter().map(|p| [p.x, p.y]).collect();
    let len: f64 = pts.windows(2).map(|w| dist(w[0], w[1])).sum();
    if len < 12.0 {
        return None;
    }
    let pressure = {
        let ps: Vec<f64> = input.iter().filter_map(|p| p.pressure).collect();
        (!ps.is_empty()).then(|| ps.iter().sum::<f64>() / ps.len() as f64)
    };
    let tilt = input.iter().map(|p| p.tilt).sum::<f64>() / input.len() as f64;
    let out = |shape, corners: Vec<P>| {
        let step = (len / 64.0).clamp(2.0, 8.0);
        let points = densify(&corners, step)
            .into_iter()
            .map(|[x, y]| InputPoint {
                x,
                y,
                pressure,
                tilt,
            })
            .collect();
        Some((shape, points))
    };
    let (first, last) = (pts[0], pts[pts.len() - 1]);
    let gap = dist(first, last);

    // Open: a line if nothing strays far from the chord.
    if gap > 0.25 * len {
        let stray = pts
            .iter()
            .map(|&p| seg_dist(p, first, last))
            .fold(0.0, f64::max);
        return (stray < 0.08 * gap)
            .then(|| out(Shape::Line, vec![first, last]))
            .flatten();
    }

    // Closed: corners by simplification.
    let mut keep = vec![0];
    rdp(&pts, 0.06 * len, 0, pts.len() - 1, &mut keep);
    keep.push(pts.len() - 1);
    let mut corners: Vec<P> = keep.iter().map(|&i| pts[i]).collect();
    // The start and end are the same corner (or the start sits on a side).
    corners.pop();
    if corners.len() >= 3 {
        let (a, b, c) = (corners[corners.len() - 1], corners[0], corners[1]);
        if seg_dist(b, a, c) < 0.06 * len {
            corners.remove(0);
        }
    }
    let ellipse = || {
        let (mut x1, mut y1, mut x2, mut y2) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for p in &pts {
            (x1, y1, x2, y2) = (x1.min(p[0]), y1.min(p[1]), x2.max(p[0]), y2.max(p[1]));
        }
        let (cx, cy, rx, ry) = (
            (x1 + x2) / 2.0,
            (y1 + y2) / 2.0,
            (x2 - x1) / 2.0,
            (y2 - y1) / 2.0,
        );
        if rx < 3.0 || ry < 3.0 {
            return None;
        }
        // Mean distance from the ellipse, in units of its radius.
        let err = pts
            .iter()
            .map(|p| ((((p[0] - cx) / rx).powi(2) + ((p[1] - cy) / ry).powi(2)).sqrt() - 1.0).abs())
            .sum::<f64>()
            / pts.len() as f64;
        // A rectangle's corners stick out ~0.15 on average; a drawn ellipse stays well under.
        if err > 0.07 {
            return None;
        }
        // Start where the stroke started, going the same way round.
        let a0 = (first[1] - cy).atan2(first[0] - cx);
        let mid = pts[pts.len() / 4];
        let dir = if ((mid[0] - cx) * (first[1] - cy) - (mid[1] - cy) * (first[0] - cx)) < 0.0 {
            1.0
        } else {
            -1.0
        };
        let n = ((len / 4.0) as usize).clamp(24, 128);
        let ring = (0..=n)
            .map(|i| {
                let a = a0 + dir * std::f64::consts::TAU * i as f64 / n as f64;
                [cx + rx * a.cos(), cy + ry * a.sin()]
            })
            .collect::<Vec<_>>();
        out(Shape::Ellipse, ring)
    };
    if let Some(e) = ellipse() {
        return Some(e);
    }
    match corners.len() {
        3 => {
            corners.push(corners[0]);
            out(Shape::Triangle, corners)
        }
        4 => {
            let right = (0..4).all(|i| {
                let (a, b, c) = (corners[(i + 3) % 4], corners[i], corners[(i + 1) % 4]);
                let (u, v) = ([a[0] - b[0], a[1] - b[1]], [c[0] - b[0], c[1] - b[1]]);
                let cos = (u[0] * v[0] + u[1] * v[1]) / (u[0].hypot(u[1]) * v[0].hypot(v[1]));
                cos.abs() < 0.35
            });
            if right {
                // A true rectangle along its first side.
                let (o, a, c) = (corners[0], corners[1], corners[3]);
                let ux = [(a[0] - o[0]), (a[1] - o[1])];
                let ul = ux[0].hypot(ux[1]);
                let u = [ux[0] / ul, ux[1] / ul];
                let v = [-u[1], u[0]];
                let w = ul;
                let h = (c[0] - o[0]) * v[0] + (c[1] - o[1]) * v[1];
                let at = |s: f64, t: f64| [o[0] + u[0] * s + v[0] * t, o[1] + u[1] * s + v[1] * t];
                // Snap a nearly level rectangle to the axes.
                let level = u[1].abs() < 0.12 || u[0].abs() < 0.12;
                let rect = if level {
                    let xs = corners.iter().map(|p| p[0]);
                    let ys = corners.iter().map(|p| p[1]);
                    let mean = |v: Vec<f64>| v.iter().sum::<f64>() / v.len() as f64;
                    let mut xv: Vec<f64> = xs.collect();
                    let mut yv: Vec<f64> = ys.collect();
                    xv.sort_by(f64::total_cmp);
                    yv.sort_by(f64::total_cmp);
                    let (x1, x2) = (mean(xv[..2].to_vec()), mean(xv[2..].to_vec()));
                    let (y1, y2) = (mean(yv[..2].to_vec()), mean(yv[2..].to_vec()));
                    vec![[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]]
                } else {
                    vec![at(0.0, 0.0), at(w, 0.0), at(w, h), at(0.0, h), at(0.0, 0.0)]
                };
                out(Shape::Rectangle, rect)
            } else {
                corners.push(corners[0]);
                out(Shape::Quad, corners)
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wobbly(f: impl Fn(f64) -> P, n: usize) -> Vec<InputPoint> {
        (0..=n)
            .map(|i| {
                let t = i as f64 / n as f64;
                let [x, y] = f(t);
                let j = ((i * 7919) % 13) as f64 / 13.0 - 0.5;
                InputPoint {
                    x: x + j * 2.0,
                    y: y - j * 1.5,
                    pressure: Some(0.5),
                    tilt: 0.0,
                }
            })
            .collect()
    }

    fn poly(corners: &[P]) -> impl Fn(f64) -> P + '_ {
        move |t| {
            let n = corners.len() - 1;
            let s = (t * n as f64).min(n as f64 - 1e-9);
            let i = s as usize;
            let f = s - i as f64;
            [
                corners[i][0] + (corners[i + 1][0] - corners[i][0]) * f,
                corners[i][1] + (corners[i + 1][1] - corners[i][1]) * f,
            ]
        }
    }

    #[test]
    fn recognizes_shapes() {
        let line = wobbly(|t| [10.0 + 200.0 * t, 20.0 + 50.0 * t], 60);
        let (s, pts) = recognize(&line).unwrap();
        assert_eq!(s, Shape::Line);
        assert!((pts[0].x - line[0].x).abs() < 0.01);

        let rect = [
            [0.0, 0.0],
            [200.0, 4.0],
            [203.0, 120.0],
            [-2.0, 118.0],
            [1.0, 2.0],
        ];
        let (s, pts) = recognize(&wobbly(poly(&rect), 200)).unwrap();
        assert_eq!(s, Shape::Rectangle);
        // Snapped to the axes.
        assert!(pts.iter().all(|p| p.x.abs() < 4.0
            || (p.x - 201.0).abs() < 4.0
            || p.y.abs() < 5.0
            || (p.y - 119.0).abs() < 5.0));

        let tri = [[0.0, 0.0], [150.0, 10.0], [60.0, 140.0], [0.0, 0.0]];
        assert_eq!(
            recognize(&wobbly(poly(&tri), 150)).unwrap().0,
            Shape::Triangle
        );

        let circle = wobbly(
            |t| {
                [
                    100.0 + 80.0 * (t * std::f64::consts::TAU).cos(),
                    100.0 + 50.0 * (t * std::f64::consts::TAU).sin(),
                ]
            },
            120,
        );
        let (s, pts) = recognize(&circle).unwrap();
        assert_eq!(s, Shape::Ellipse);
        assert!(pts.len() > 24);

        // A scribble isn't a shape.
        let scribble = wobbly(|t| [t * 100.0, (t * 40.0).sin() * 30.0], 200);
        assert!(recognize(&scribble).is_none());
    }
}
