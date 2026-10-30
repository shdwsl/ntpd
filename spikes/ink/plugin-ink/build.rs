// Commands are implemented in Swift (ios/Sources/InkPlugin); listed here for the ACL.
const COMMANDS: &[&str] = &[
  "app_ready",
  "set_enabled",
  "set_camera",
  "set_tools",
  "set_debug",
  "ink_committed",
  "register_listener",
  "remove_listener",
];

fn main() {
  tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
