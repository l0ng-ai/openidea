//! Desktop glue for the internal host-native input-method adapter (item 224 S2a).
//!
//! This module wires the Windows TSF backend to the Tauri main thread that owns the
//! WebView2 STA apartment. No desktop command, binding, plugin API or WIT surface is
//! added here: S2b owns the cross-boundary wiring once S1/Harbor coordinate it. The
//! legacy IMM32 commands in `commands/input_method.rs` are independent and untouched.

use ide_ime::{DispatchError, MainThread, WindowsTsfIme};
use std::sync::Arc;
use tauri::AppHandle;

struct TauriMainThread {
    app: AppHandle,
}

impl MainThread for TauriMainThread {
    fn run(&self, job: Box<dyn FnOnce() + Send + 'static>) -> Result<(), DispatchError> {
        // Queue only; the backend waits on its own bounded channel off the UI thread.
        self.app.run_on_main_thread(job).map_err(|error| DispatchError(error.to_string()))
    }
}

/// Builds the in-process Windows TSF backend bound to the Tauri main thread. This slice
/// has no caller yet, so nothing is activated until S2b wires it.
pub fn windows_tsf(app: &AppHandle) -> WindowsTsfIme {
    WindowsTsfIme::new(Arc::new(TauriMainThread { app: app.clone() }))
}
