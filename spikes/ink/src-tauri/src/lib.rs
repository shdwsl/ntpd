use ntpd_ink::{StrokeOptions, checksum, ffi::read_points, stroke};
use serde::{Deserialize, Serialize};

/// Mirrors `ToolDef` in the Swift plugin and `Tool` in `src/tools.ts`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolOptions {
    size: f64,
    thinning: f64,
    smoothing: f64,
    streamline: f64,
    simulate_pressure: bool,
    tilt_width: f64,
}

#[derive(Serialize)]
struct Outline {
    /// Flat x,y pairs in board coordinates.
    points: Vec<f64>,
    /// Hex, comparable with the checksum reported by the native wet layer.
    checksum: String,
}

/// Dry-ink geometry: same crates/ink code the native wet layer calls through the C ABI.
#[tauri::command]
async fn stroke_outline(points: Vec<f64>, stride: usize, options: ToolOptions, last: bool) -> Outline {
    let opts = StrokeOptions {
        size: options.size,
        thinning: options.thinning,
        smoothing: options.smoothing,
        streamline: options.streamline,
        simulate_pressure: options.simulate_pressure,
        tilt_width: options.tilt_width,
        last,
        ..StrokeOptions::default()
    };
    let points = stroke(&read_points(&points, stride.clamp(2, 4)), &opts);
    Outline { checksum: format!("{:x}", checksum(&points)), points }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_ink::init())
        .invoke_handler(tauri::generate_handler![stroke_outline])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
