// Commands are implemented in Swift (ios/Sources/InkPlugin); listed here for the ACL.
const COMMANDS: &[&str] = &[
    "available",
    "set_enabled",
    "set_camera",
    "set_tool",
    "ink_committed",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
