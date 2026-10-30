//! C ABI for native ink layers (Swift on iOS, later Kotlin/JNI on Android).
//! Header: `include/ntpd_ink.h` — keep in sync.

use crate::{InputPoint, StrokeOptions, checksum, stroke};

#[repr(C)]
#[derive(Clone, Copy)]
pub struct NtpdInkOptions {
    pub size: f64,
    pub thinning: f64,
    pub smoothing: f64,
    pub streamline: f64,
    pub taper_start: f64,
    pub taper_end: f64,
    pub tilt_width: f64,
    pub simulate_pressure: bool,
    pub cap_start: bool,
    pub cap_end: bool,
    pub last: bool,
}

impl From<&NtpdInkOptions> for StrokeOptions {
    fn from(o: &NtpdInkOptions) -> Self {
        Self {
            size: o.size,
            thinning: o.thinning,
            smoothing: o.smoothing,
            streamline: o.streamline,
            simulate_pressure: o.simulate_pressure,
            cap_start: o.cap_start,
            cap_end: o.cap_end,
            taper_start: o.taper_start,
            taper_end: o.taper_end,
            last: o.last,
            tilt_width: o.tilt_width,
        }
    }
}

/// Reads `count` points of `stride` doubles each: x, y[, pressure[, tilt]]. Negative pressure = not reported.
pub fn read_points(points: &[f64], stride: usize) -> Vec<InputPoint> {
    points
        .chunks_exact(stride)
        .map(|c| InputPoint {
            x: c[0],
            y: c[1],
            pressure: c.get(2).copied().filter(|p| *p >= 0.0),
            tilt: c.get(3).copied().unwrap_or(0.0),
        })
        .collect()
}

/// Computes the outline of a stroke into `out` as x,y pairs.
///
/// Returns the number of outline points. If it is larger than `out_cap` (in points),
/// nothing is written — call again with a bigger buffer.
///
/// # Safety
/// `points` must hold `count * stride` doubles, `out` must hold `out_cap * 2` doubles.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ntpd_ink_outline(
    points: *const f64,
    count: usize,
    stride: usize,
    options: *const NtpdInkOptions,
    out: *mut f64,
    out_cap: usize,
) -> usize {
    if points.is_null() || options.is_null() || count == 0 || !(2..=4).contains(&stride) {
        return 0;
    }
    let input = unsafe { std::slice::from_raw_parts(points, count * stride) };
    let opts = StrokeOptions::from(unsafe { &*options });
    let outline = stroke(&read_points(input, stride), &opts);
    let n = outline.len() / 2;
    if n <= out_cap && !out.is_null() {
        unsafe { std::ptr::copy_nonoverlapping(outline.as_ptr(), out, outline.len()) };
    }
    n
}

/// [`checksum`] of `count` outline points (x,y pairs).
///
/// # Safety
/// `outline` must hold `count * 2` doubles.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ntpd_ink_checksum(outline: *const f64, count: usize) -> u64 {
    if outline.is_null() {
        return 0;
    }
    checksum(unsafe { std::slice::from_raw_parts(outline, count * 2) })
}
