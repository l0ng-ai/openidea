fn main() {
    // Allow Rust-only workspace checks (e.g. CI without running `pnpm mobile:build`) to succeed.
    let manifest_dir = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap_or_default());
    let dist_dir = manifest_dir.join("../dist");
    if !dist_dir.exists() {
        let _ = std::fs::create_dir_all(&dist_dir);
    }
    tauri_build::build();
}
