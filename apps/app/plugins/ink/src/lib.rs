//! Native "wet ink" for the board (ARCHITECTURE §7): on iOS a Swift overlay over the WKWebView
//! draws the Pencil stroke being made and hands the finished one to JS (`ink.ts`). Commands are
//! implemented in Swift; elsewhere the plugin does nothing and the web canvas is used.
//!
//! Geometry is crates/ink through its C ABI (the symbols come with the app's static library).

use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_ink);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("ink")
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_ink)?;
            Ok(())
        })
        .build()
}
