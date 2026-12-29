fn main() {
    // Read when the script runs: a path compiled into the script would outlive a move of the checkout.
    let manifest_dir =
        std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let root = dunce::canonicalize(manifest_dir.parent().unwrap()).expect("worktree root");
    println!("cargo:rustc-env=OPENIDEA_WORKTREE_ROOT={}", root.display());
    // Windows (MSVC): link the Common-Controls v6 manifest into every binary of
    // this package, not only the app's resources, so test executables such as
    // `export_bindings` can load comctl32 and don't exit with
    // STATUS_ENTRYPOINT_NOT_FOUND.
    let mut windows = tauri_build::WindowsAttributes::new();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        windows = tauri_build::WindowsAttributes::new_without_app_manifest();
        let manifest = manifest_dir.join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        // Windows gives the main thread a 1 MB stack by default (macOS and Linux: 8 MB), which
        // unoptimized debug frames overflow (STATUS_STACK_OVERFLOW). Match the 8 MB elsewhere.
        println!("cargo:rustc-link-arg=/STACK:8388608");
    }
    #[cfg(target_os = "macos")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_dock_tile(&manifest_dir);
        let native = manifest_dir.join("src/input_ordering");
        println!("cargo:rerun-if-changed={}", native.display());
        cc::Build::new()
            .files([native.join("ordered-input.m"), native.join("bridge.m")])
            .flag("-fobjc-arc")
            .compile("openidea_input_ordering");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=WebKit");
    }
    // Tauri embeds the development Dock icon and the default window icon in the binary.
    println!("cargo:rerun-if-changed=icons/icon.icns");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows)).expect("tauri build");
}

/// Builds the Dock tile plug-in (`dock-tile/`) as a framework the bundler copies and signs
/// (`tauri.macos.conf.json`). Universal, so either release target can load it in the Dock. Only on a
/// macOS host: other hosts have no `xcrun` and cannot bundle a macOS app anyway.
#[cfg(target_os = "macos")]
fn build_dock_tile(manifest_dir: &std::path::Path) {
    let source = manifest_dir.join("dock-tile");
    println!("cargo:rerun-if-changed={}", source.display());
    let framework = manifest_dir.join("gen/dock-tile/OpenIDEADockTile.framework");
    let version = framework.join("Versions/A");
    let _ = std::fs::remove_dir_all(&framework);
    std::fs::create_dir_all(version.join("Resources")).expect("dock tile framework directory");
    std::fs::copy(source.join("Info.plist"), version.join("Resources/Info.plist")).expect("dock tile Info.plist");
    let status = std::process::Command::new("xcrun")
        .args(["clang", "-fobjc-arc", "-bundle", "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=11.0"])
        .args(["-framework", "AppKit", "-o"])
        .arg(version.join("OpenIDEADockTile"))
        .arg(source.join("OpenIDEADockTile.m"))
        .status()
        .expect("run xcrun clang");
    assert!(status.success(), "building the Dock tile plug-in failed");
    for (link, target) in [
        ("Versions/Current", "A"),
        ("OpenIDEADockTile", "Versions/Current/OpenIDEADockTile"),
        ("Resources", "Versions/Current/Resources"),
    ] {
        std::os::unix::fs::symlink(target, framework.join(link)).expect("dock tile framework link");
    }
}
