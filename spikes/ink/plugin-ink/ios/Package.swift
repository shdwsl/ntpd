// swift-tools-version:5.7

import PackageDescription

let package = Package(
  name: "tauri-plugin-ink",
  platforms: [
    .macOS(.v10_13),
    .iOS(.v16),
  ],
  products: [
    .library(name: "tauri-plugin-ink", type: .static, targets: ["tauri-plugin-ink"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    // C declarations of crates/ink (the symbols come from the app's Rust static lib).
    .target(name: "InkFFI", path: "Sources/InkFFI"),
    .target(
      name: "tauri-plugin-ink",
      dependencies: [.byName(name: "Tauri"), "InkFFI"],
      path: "Sources/InkPlugin")
  ]
)
