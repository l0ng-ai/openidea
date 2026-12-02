// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "Tally",
    // Swift Testing needs macOS 10.15, above the default deployment target of older toolchains.
    platforms: [.macOS(.v10_15)],
    targets: [
        .target(name: "Tally"),
        .testTarget(name: "TallyTests", dependencies: ["Tally"]),
    ]
)
