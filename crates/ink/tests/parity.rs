//! Output must match the reference perfect-freehand 1.2.3.
//! Fixtures: `spikes/ink/scripts/gen-ink-fixtures.mjs`.

use ntpd_ink::{InputPoint, StrokeOptions, stroke};
use serde_json::Value;

fn options(o: &Value) -> StrokeOptions {
    let d = StrokeOptions::default();
    let f = |k: &str, def: f64| o.get(k).and_then(Value::as_f64).unwrap_or(def);
    let cap = |side: &str| {
        o.get(side)
            .and_then(|s| s.get("cap"))
            .and_then(Value::as_bool)
            .unwrap_or(true)
    };
    let taper = |side: &str| {
        o.get(side)
            .and_then(|s| s.get("taper"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
    };
    StrokeOptions {
        size: f("size", d.size),
        thinning: f("thinning", d.thinning),
        smoothing: f("smoothing", d.smoothing),
        streamline: f("streamline", d.streamline),
        simulate_pressure: o
            .get("simulatePressure")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        last: o.get("last").and_then(Value::as_bool).unwrap_or(false),
        cap_start: cap("start"),
        cap_end: cap("end"),
        taper_start: taper("start"),
        taper_end: taper("end"),
        tilt_width: 0.0,
    }
}

#[test]
fn matches_perfect_freehand() {
    let fixtures: Value =
        serde_json::from_str(include_str!("fixtures/perfect_freehand.json")).unwrap();
    let cases = fixtures["cases"].as_array().unwrap();
    let mut max_err: f64 = 0.0;
    for (i, case) in cases.iter().enumerate() {
        let input: Vec<InputPoint> = case["input"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| InputPoint {
                x: p[0].as_f64().unwrap(),
                y: p[1].as_f64().unwrap(),
                pressure: p.get(2).and_then(Value::as_f64),
                tilt: 0.0,
            })
            .collect();
        let expected: Vec<f64> = case["outline"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|p| [p[0].as_f64().unwrap(), p[1].as_f64().unwrap()])
            .collect();
        let actual = stroke(&input, &options(&case["options"]));
        assert_eq!(
            actual.len(),
            expected.len(),
            "case {i}: point count ({})",
            case["options"]
        );
        for (a, e) in actual.iter().zip(&expected) {
            max_err = max_err.max((a - e).abs());
        }
    }
    eprintln!("{} cases, max abs error {max_err:e}", cases.len());
    assert!(max_err < 1e-9, "max abs error {max_err}");
}
