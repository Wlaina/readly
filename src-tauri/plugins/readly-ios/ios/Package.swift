// swift-tools-version:5.3
import PackageDescription

let package = Package(
  name: "tauri-plugin-readly-ios",
  platforms: [
    .macOS(.v10_13),
    .iOS(.v14),
  ],
  products: [
    .library(
      name: "tauri-plugin-readly-ios",
      type: .static,
      targets: ["tauri-plugin-readly-ios"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-readly-ios",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources")
  ]
)
