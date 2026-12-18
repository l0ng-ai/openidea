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

use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;

const STAGED_FRAMEWORKS: &str = "/Library/Apple/System/Library/StagedFrameworks/Safari";
const STAGED_WEBKIT: &str = "/Library/Apple/System/Library/StagedFrameworks/Safari/WebKit.framework";
const STAGED_WEBKIT_PLIST: &str =
    "/Library/Apple/System/Library/StagedFrameworks/Safari/WebKit.framework/Resources/Info.plist";
const SYSTEM_WEBKIT_PLIST: &str = "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist";
const DYLD_FRAMEWORK_PATH: &str = "DYLD_FRAMEWORK_PATH";
/// Set on the re-exec so we never loop, and so the second process knows to
/// drop the dyld variable before spawning children.
const REEXEC_MARKER: &str = "OPENIDEA_WEBKIT_REEXEC";
const DISABLE: &str = "OPENIDEA_DISABLE_STAGED_WEBKIT";

/// WebKit's CFBundleVersion starts with `166NN.M`, where NN is the engine
/// generation and M its minor: 16611 = Safari 14.1 / WebKit 611, 16613 = Safari
/// 15.4 / WebKit 613, 16614.3 = Safari 16.2 / WebKit 614.3. Anything below 16613
/// cannot parse the Safari 15.4 bundle (`vite.config.ts`).
const MIN_SYSTEM_WEBKIT_BUNDLE: u32 = 16613;
/// The first engine with CSS `color-mix()` (Safari 16.2).
const COLOR_MIX_WEBKIT_BUNDLE: (u32, u32) = (16614, 3);

/// Call at the very start of `main`, before Tauri creates a webview.
pub fn ensure_modern_webkit() {
    if std::env::var_os(REEXEC_MARKER).is_some() {
        // dyld snapshots DYLD_* at process start, so removing it here keeps
        // the engine we loaded without passing the override to children.
        clear_dyld_framework_path();
        return;
    }
    // The `openidea` CLI wrapper runs this binary too, but never opens a
    // webview; don't pay for a re-exec on every git hook invocation.
    if std::env::args_os().any(|arg| arg.as_os_str() == std::ffi::OsStr::new("--cli")) {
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

/// `staged` is called only when its version decides.
fn needs_staged_webkit(
    system_bundle: Option<(u32, u32)>,
    staged: impl FnOnce() -> Option<(u32, u32)>,
    staged_present: bool,
) -> bool {
    // If we cannot read the system version, keep the system engine: an
    // unverifiable switch is worse than showing the startup failure page.
    let Some(system) = system_bundle.filter(|_| staged_present) else { return false };
    if system.0 < MIN_SYSTEM_WEBKIT_BUNDLE {
        return true;
    }
    system < COLOR_MIX_WEBKIT_BUNDLE && staged().is_some_and(|staged| staged >= COLOR_MIX_WEBKIT_BUNDLE)
}

fn relaunch() {
    let Ok(exe) = std::env::current_exe() else { return };
    let error = Command::new(exe)
        .args(std::env::args_os().skip(1))
        .env(DYLD_FRAMEWORK_PATH, STAGED_FRAMEWORKS)
        .env(REEXEC_MARKER, "1")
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

/// The engine generation and its minor version (`16614.3.7.1.5` → `(16614, 3)`).
fn bundle_prefix(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let generation = parts.next()?.parse().ok()?;
    let minor = parts.next().and_then(|m| m.parse().ok()).unwrap_or(0);
    Some((generation, minor))
}

// `remove_var` is unsafe from edition 2024 on. This runs single-threaded at
// the start of main, before Tauri starts any workers.
#[allow(unused_unsafe)]
fn clear_dyld_framework_path() {
    unsafe { std::env::remove_var(DYLD_FRAMEWORK_PATH) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_webkit_bundle_versions() {
        assert_eq!(bundle_prefix("16611.3.10.1.19\n"), Some((16611, 3)));
        assert_eq!(bundle_prefix("16613.4.9.1.12"), Some((16613, 4)));
        assert_eq!(bundle_prefix("16615"), Some((16615, 0)));
        assert_eq!(bundle_prefix(""), None);
        assert_eq!(bundle_prefix("unknown"), None);
    }

    #[test]
    fn switches_when_system_webkit_predates_safari_15_4() {
        // Big Sur and Monterey before 12.3: staged WebKit is needed, whatever its version.
        assert!(needs_staged_webkit(Some((16611, 3)), || None, true));
        assert!(needs_staged_webkit(Some((16612, 1)), || None, true));
        // No staged copy, or an unreadable system version: leave it alone.
        assert!(!needs_staged_webkit(Some((16611, 3)), || Some((16618, 3)), false));
        assert!(!needs_staged_webkit(None, || Some((16618, 3)), true));
    }

    #[test]
    fn switches_to_a_staged_engine_with_color_mix_when_the_system_one_lacks_it() {
        // Monterey 12.3+ (WebKit 613) with a Safari 17 update staged.
        assert!(needs_staged_webkit(Some((16613, 3)), || Some((16618, 3)), true));
        // Safari 16.0 / 16.1 engines lack color-mix() too.
        assert!(needs_staged_webkit(Some((16614, 2)), || Some((16614, 3)), true));
        // The staged copy has no color-mix() either, or its version is unknown: keep the system one.
        assert!(!needs_staged_webkit(Some((16613, 3)), || Some((16614, 1)), true));
        assert!(!needs_staged_webkit(Some((16613, 3)), || None, true));
        // Safari 16.2+ and Ventura+ engines already have it; the staged version is not even read.
        let unread = || -> Option<(u32, u32)> { panic!("the staged version is not needed") };
        assert!(!needs_staged_webkit(Some((16614, 3)), unread, true));
        assert!(!needs_staged_webkit(Some((16615, 1)), unread, true));
    }
}
