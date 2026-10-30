//! Native "wet ink" layer: on iOS a Swift overlay over the WKWebView renders the stroke
//! being drawn and hands the finished stroke to JS. All commands are implemented in Swift;
//! on desktop the plugin is a no-op (the web canvas path is used).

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
