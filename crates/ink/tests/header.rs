//! The iOS plugin compiles against its own copy of the C header (SwiftPM wants it inside the
//! package); it must stay the same as ours.

#[test]
fn plugin_header_is_a_copy() {
    let ours = include_str!("../include/ntpd_ink.h");
    let plugin =
        include_str!("../../../apps/app/plugins/ink/ios/Sources/InkFFI/include/ntpd_ink.h");
    assert_eq!(
        ours, plugin,
        "copy crates/ink/include/ntpd_ink.h to the plugin"
    );
}
