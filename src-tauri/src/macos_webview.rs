//! On macOS systems whose WebKit predates Safari 15.4, WKWebView keeps using
//! that old engine even after Safari itself is updated. Apple stages the newer
//! WebKit next to the Safari app; Safari.app points dyld at it, and we do the
//! same before Tauri creates a webview.
//!
//! dyld reads framework search paths at process start, so switching engines
//! means setting `DYLD_FRAMEWORK_PATH` and re-executing. The second process
//! clears the variable again: the new engine stays loaded (verified on macOS
//! 11.7.11 by dlopen'ing WebKit after unsetenv), while children such as
//! language servers and git helpers keep using the system frameworks.
//!
//! A system WebKit older than Safari 15.4 switches to a staged copy whenever
//! one is present: it cannot run the bundle at all. One older than Safari 16.2
//! (macOS 12.3+ without a newer system engine) runs it but lacks CSS
//! `color-mix()`, which the themes use for hover and selection colours; it
//! switches when the staged copy (a Safari 16.2+ update) has it. macOS 13+
//! ships a new enough engine and never restarts the process.

use std::ffi::OsStr;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;

const STAGED_FRAMEWORKS: &str = "/Library/Apple/System/Library/StagedFrameworks/Safari";
const STAGED_WEBKIT: &str = "/Library/Apple/System/Library/StagedFrameworks/Safari/WebKit.framework";
const STAGED_WEBKIT_PLIST: &str =
    "/Library/Apple/System/Library/StagedFrameworks/Safari/WebKit.framework/Resources/Info.plist";
const SYSTEM_WEBKIT_PLIST: &str = "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist";
const DYLD_FRAMEWORK_PATH: &str = "DYLD_FRAMEWORK_PATH";
/// Set to our process id on the re-exec, which keeps it, so we never loop and the second
/// pass knows to drop the dyld variable. A restart (after an update, say) inherits the
/// environment but is another process, and has to switch again.
const REEXEC_MARKER: &str = "OPENIDEA_WEBKIT_REEXEC";
const DISABLE: &str = "OPENIDEA_DISABLE_STAGED_WEBKIT";

/// WebKit's CFBundleVersion is `<OS><engine>.<minor>…`: the leading digits name
/// the macOS release (16 = Big Sur, 17 = Monterey, 20 = Sequoia) and the last
/// three the engine generation, so `17613.3.9.1.16` is WebKit 613.3 (Safari 15.6)
/// on Monterey. Engines below 613 (Safari 15.4) cannot parse the bundle
/// (`vite.config.ts`).
const MIN_SYSTEM_WEBKIT: u32 = 613;
/// The first engine with CSS `color-mix()` (Safari 16.2, WebKit 614.3).
const COLOR_MIX_WEBKIT: (u32, u32) = (614, 3);

/// Call at the very start of `main`, before Tauri creates a webview.
pub fn ensure_modern_webkit() {
    if let Some(marker) = std::env::var_os(REEXEC_MARKER) {
        // dyld snapshots DYLD_* at process start, so removing it here keeps
        // the engine we loaded without passing the override to children.
        clear_reexec_environment();
        if is_own_reexec(&marker, std::process::id()) {
            return;
        }
    }
    // The `openidea` CLI wrapper runs this binary too, but never opens a
    // webview; don't pay for a re-exec on every git hook invocation.
    if std::env::args_os().any(|arg| arg.as_os_str() == OsStr::new("--cli")) {
        return;
    }
    if std::env::var_os(DISABLE).is_some() {
        return;
    }
    // Check for the staged copy first: it is a stat, while reading the system
    // version spawns `defaults`, which every launch on a current macOS would pay.
    if !Path::new(STAGED_WEBKIT).is_dir() {
        return;
    }
    let system = bundle_version(SYSTEM_WEBKIT_PLIST);
    // The staged version is read only when the system engine runs the bundle anyway.
    if needs_staged_webkit(system, || bundle_version(STAGED_WEBKIT_PLIST), true) {
        relaunch();
    }
}

fn is_own_reexec(marker: &OsStr, pid: u32) -> bool {
    marker.to_str() == Some(pid.to_string().as_str())
}

/// `staged` is called only when its version decides.
fn needs_staged_webkit(
    system_bundle: Option<(u32, u32)>,
    staged: impl FnOnce() -> Option<(u32, u32)>,
    staged_present: bool,
) -> bool {
    // If we cannot read the system version, keep the system engine: an
    // unverifiable switch is worse than showing the startup failure page.
    let Some(system) = system_bundle.filter(|_| staged_present) else { return false };
    if system.0 < MIN_SYSTEM_WEBKIT {
        return true;
    }
    system < COLOR_MIX_WEBKIT && staged().is_some_and(|staged| staged >= COLOR_MIX_WEBKIT)
}

fn relaunch() {
    let Ok(exe) = std::env::current_exe() else { return };
    let error = Command::new(exe)
        .args(std::env::args_os().skip(1))
        .env(DYLD_FRAMEWORK_PATH, STAGED_FRAMEWORKS)
        .env(REEXEC_MARKER, std::process::id().to_string())
        .exec();
    // `exec` returns only on failure. Continue on the system engine so the
    // startup failure page can tell the user to install the Safari update.
    eprintln!("OpenIDEA: could not relaunch with Safari's WebKit: {error}");
}

fn bundle_version(plist: &str) -> Option<(u32, u32)> {
    let out = Command::new("/usr/bin/defaults").arg("read").arg(plist).arg("CFBundleVersion").output().ok()?;
    if !out.status.success() {
        return None;
    }
    bundle_prefix(&String::from_utf8_lossy(&out.stdout))
}

/// The engine generation and its minor version (`17614.3.7.1.5` → `(614, 3)`).
fn bundle_prefix(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let generation = parts.next()?.parse::<u32>().ok()? % 1000;
    let minor = parts.next().and_then(|m| m.parse().ok()).unwrap_or(0);
    Some((generation, minor))
}

// `remove_var` is unsafe from edition 2024 on. This runs single-threaded at
// the start of main, before Tauri starts any workers.
#[allow(unused_unsafe)]
fn clear_reexec_environment() {
    unsafe {
        std::env::remove_var(DYLD_FRAMEWORK_PATH);
        std::env::remove_var(REEXEC_MARKER);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_webkit_bundle_versions() {
        assert_eq!(bundle_prefix("16611.3.10.1.19\n"), Some((611, 3)));
        assert_eq!(bundle_prefix("17613.3.9.1.16"), Some((613, 3)));
        assert_eq!(bundle_prefix("17614.3.7.1.7"), Some((614, 3)));
        assert_eq!(bundle_prefix("20621.3.11.11.3"), Some((621, 3)));
        assert_eq!(bundle_prefix("16615"), Some((615, 0)));
        assert_eq!(bundle_prefix(""), None);
        assert_eq!(bundle_prefix("unknown"), None);
    }

    #[test]
    fn only_the_reexecuted_process_itself_counts_as_switched() {
        assert!(is_own_reexec(OsStr::new("4711"), 4711));
        // A restarted app inherits the variable from the process before it; older versions set "1".
        assert!(!is_own_reexec(OsStr::new("4711"), 4712));
        assert!(!is_own_reexec(OsStr::new("1"), 4712));
        assert!(!is_own_reexec(OsStr::new(""), 4712));
    }

    #[test]
    fn switches_when_system_webkit_predates_safari_15_4() {
        // Big Sur and Monterey before 12.3: staged WebKit is needed, whatever its version.
        assert!(needs_staged_webkit(Some((611, 3)), || None, true));
        assert!(needs_staged_webkit(Some((612, 1)), || None, true));
        // No staged copy, or an unreadable system version: leave it alone.
        assert!(!needs_staged_webkit(Some((611, 3)), || Some((618, 3)), false));
        assert!(!needs_staged_webkit(None, || Some((618, 3)), true));
    }

    #[test]
    fn switches_to_a_staged_engine_with_color_mix_when_the_system_one_lacks_it() {
        // Monterey 12.3+ (WebKit 613) with a Safari 17 update staged.
        assert!(needs_staged_webkit(Some((613, 3)), || Some((618, 3)), true));
        assert!(needs_staged_webkit(bundle_prefix("17613.3.9.1.16"), || bundle_prefix("17618.3.11.11.7"), true));
        // Safari 16.0 / 16.1 engines lack color-mix() too.
        assert!(needs_staged_webkit(Some((614, 2)), || Some((614, 3)), true));
        // The staged copy has no color-mix() either, or its version is unknown: keep the system one.
        assert!(!needs_staged_webkit(Some((613, 3)), || Some((614, 1)), true));
        assert!(!needs_staged_webkit(Some((613, 3)), || None, true));
        // Safari 16.2+ and Ventura+ engines already have it; the staged version is not even read.
        let unread = || -> Option<(u32, u32)> { panic!("the staged version is not needed") };
        assert!(!needs_staged_webkit(Some((614, 3)), unread, true));
        assert!(!needs_staged_webkit(Some((615, 1)), unread, true));
    }
}
