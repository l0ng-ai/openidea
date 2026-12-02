# tauri-plugin-mcp-bridge (patched copy)

Unmodified source of `tauri-plugin-mcp-bridge` 0.13.2 from crates.io
(https://github.com/hypothesi/mcp-server-tauri, MIT), used only by debug builds for E2E automation.

Changes in this copy, all in `Cargo.toml`:

- `tauri` requirement `~2.12.2` → `~2.13.0`
- Linux: `webkit2gtk` 2 → 3, `gio` and `cairo-rs` 0.18 → 0.22 (the gtk-rs versions tauri 2.13 uses)

The guest-js package files were left out (the app doesn't use them). Remove this directory and the
`[patch.crates-io]` entry in the root `Cargo.toml` once a release supporting tauri 2.13 is published.
