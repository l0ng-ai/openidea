//! WebKitGTK's DMA-BUF renderer fails on Wayland with the NVIDIA driver: the window
//! never shows and GDK logs "Error 71 (Protocol error) dispatching to Wayland display".
//! Turning the driver's explicit sync off for this process avoids it and keeps the
//! renderer, so that is done before the first web view is created. Turning the DMA-BUF
//! renderer off also avoids it, but then WebKit paints on the CPU and a tool window drag
//! stalls the UI for seconds; setting `WEBKIT_DISABLE_DMABUF_RENDERER=1` still does that.
//! Without explicit sync the driver waits for each frame to finish before handing it to
//! the compositor, so a full-window repaint (a tool window drag) is slow too. Driver 620
//! with WebKitGTK 2.54.3 starts without Error 71; which of the two fixed it is unknown, so
//! the workaround is skipped only when both are at least those versions.
//!
//! On Wayland, GTK's default input method goes through the compositor (text-input-v3).
//! With IBus behind it, a dead key waiting for its second key makes WebKit collapse every
//! new selection in the window to its caret (Select All, mouse drags, text fields) until a
//! composition completes. GTK's own IBus module does not, so IBus sessions use that.
//! Fcitx's GTK module is the other way round on GNOME: Wayland gives it only coordinates
//! inside the window, so with several monitors its candidate window opens on the wrong
//! one. Through the compositor (Mutter hands text-input to Fcitx's IBus frontend) it
//! follows the caret, so GNOME Wayland sessions drop `GTK_IM_MODULE=fcitx`.
//!
//! On X11 the same renderer with the NVIDIA proprietary driver can leave the web process
//! spinning inside the driver (`libnvidia-eglcore`) with the window frozen, and explicit
//! sync is a Wayland setting, so there the DMA-BUF renderer is turned off: slower panel
//! drags are better than a frozen window.
//!
//! WSLg's Wayland compositor has no usable GPU path for WebKitGTK (Mesa reports an
//! incompatible driver and the window stays blank); its X server works, so WSL uses X11
//! unless `GDK_BACKEND` is set.
//!
//! In VMware guests using the VMware SVGA II adapter (`vmwgfx`), WebKitGTK's DMA-BUF
//! renderer and accelerated compositing can leave the window blank on startup. Turning
//! both off falls back to software rendering unless the user already chose a setting.

const DISABLE_DMABUF: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
const DISABLE_COMPOSITING: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
const DISABLE_EXPLICIT_SYNC: &str = "__NV_DISABLE_EXPLICIT_SYNC";
const IM_MODULE: &str = "GTK_IM_MODULE";

/// The WebKitGTK release the app runs against, as the linked library reports it.
#[cfg(target_os = "linux")]
pub fn version() -> (u32, u32, u32) {
    // SAFETY: the version getters are pure functions compiled into the linked WebKitGTK.
    unsafe {
        (
            webkit2gtk_sys::webkit_get_major_version(),
            webkit2gtk_sys::webkit_get_minor_version(),
            webkit2gtk_sys::webkit_get_micro_version(),
        )
    }
}

/// Run before other threads start (`set_var`).
#[cfg(target_os = "linux")]
pub fn configure() {
    if use_x11_on_wsl(|k| std::env::var(k).ok()) {
        tracing::info!("WSLg: GDK_BACKEND=x11");
        unsafe { std::env::set_var("GDK_BACKEND", "x11") };
    }
    let nvidia = ["/proc/driver/nvidia/version", "/sys/module/nvidia"].iter().any(|p| std::path::Path::new(p).exists());
    if disable_explicit_sync(|k| std::env::var(k).ok(), nvidia, nvidia_driver_major(), version()) {
        tracing::info!("Wayland with the NVIDIA driver: {DISABLE_EXPLICIT_SYNC}=1");
        unsafe { std::env::set_var(DISABLE_EXPLICIT_SYNC, "1") };
    }
    if disable_dmabuf_on_x11(|k| std::env::var(k).ok(), nvidia) {
        tracing::info!("X11 with the NVIDIA driver: {DISABLE_DMABUF}=1");
        unsafe { std::env::set_var(DISABLE_DMABUF, "1") };
    }
    if disable_hardware_rendering_on_vmware(|k| std::env::var(k).ok(), has_vmware_gpu) {
        tracing::info!("VMware SVGA II (vmwgfx): {DISABLE_DMABUF}=1 {DISABLE_COMPOSITING}=1");
        unsafe {
            std::env::set_var(DISABLE_DMABUF, "1");
            std::env::set_var(DISABLE_COMPOSITING, "1");
        }
    }
    if use_ibus_module(|k| std::env::var(k).ok(), gtk_ibus_module_installed) {
        tracing::info!("Wayland with IBus: {IM_MODULE}=ibus");
        unsafe { std::env::set_var(IM_MODULE, "ibus") };
    }
    if drop_fcitx_module(|k| std::env::var(k).ok()) {
        tracing::info!("GNOME Wayland with Fcitx: input method through the compositor");
        unsafe { std::env::remove_var(IM_MODULE) };
    }
}

/// GNOME on Wayland with Fcitx's GTK module selected (the session default `im-config` and
/// Fcitx's setup write).
fn drop_fcitx_module(var: impl Fn(&str) -> Option<String>) -> bool {
    let gnome = var("XDG_CURRENT_DESKTOP").is_some_and(|d| d.split(':').any(|d| d.eq_ignore_ascii_case("gnome")));
    gnome && var(IM_MODULE).is_some_and(|m| matches!(m.trim(), "fcitx" | "fcitx5")) && gdk_wayland(&var)
}

/// Under WSL with WSLg's X server available, unless the user chose a GDK backend.
fn use_x11_on_wsl(var: impl Fn(&str) -> Option<String>) -> bool {
    let set = |k: &str| var(k).is_some_and(|v| !v.is_empty());
    (set("WSL_DISTRO_NAME") || set("WSL_INTEROP")) && set("DISPLAY") && !set("GDK_BACKEND")
}

/// GTK 3's IBus input method module (`ibus-gtk3`), wherever the distribution keeps it.
#[cfg(target_os = "linux")]
fn gtk_ibus_module_installed() -> bool {
    const MODULE: &str = "gtk-3.0/3.0.0/immodules/im-ibus.so";
    let lib_dirs = ["/usr/lib", "/usr/lib64", "/usr/local/lib"];
    lib_dirs.iter().any(|dir| {
        let dir = std::path::Path::new(dir);
        dir.join(MODULE).exists()
            || std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .any(|multiarch| multiarch.path().join(MODULE).exists())
    })
}

/// A Wayland session whose input method is IBus, unless the user chose a GTK module.
fn use_ibus_module(var: impl Fn(&str) -> Option<String>, module_installed: impl FnOnce() -> bool) -> bool {
    if var(IM_MODULE).is_some_and(|v| !v.is_empty()) || !gdk_wayland(&var) {
        return false;
    }
    let ibus = var("XMODIFIERS").is_some_and(|v| v.split_whitespace().any(|m| m == "@im=ibus"));
    ibus && module_installed()
}

/// Applies Appearance › Smooth scrolling to every new web view and lets it keep up with its
/// monitor (`linux_frame_rate`)
#[cfg(target_os = "linux")]
pub fn smooth_scrolling_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri::Manager;
    tauri::plugin::Builder::new("linux-smooth-scrolling")
        .on_webview_ready(|webview| {
            let enabled = webview
                .try_state::<crate::state::AppState>()
                .is_some_and(|s| s.global_settings.effective().appearance.smooth_scrolling);
            let _ = webview.with_webview(move |platform| {
                set_smooth_scrolling(&platform, enabled);
                crate::linux_frame_rate::follow_monitor(&platform.inner());
            });
        })
        .build()
}

#[cfg(target_os = "linux")]
pub fn set_smooth_scrolling(platform: &tauri::webview::PlatformWebview, enabled: bool) {
    use webkit2gtk::{SettingsExt, WebViewExt};
    if let Some(settings) = platform.inner().settings() {
        settings.set_enable_smooth_scrolling(enabled);
    }
}

/// The first NVIDIA driver series and WebKitGTK release seen starting on Wayland without
/// Error 71 (together).
const EXPLICIT_SYNC_DRIVER: u32 = 620;
const EXPLICIT_SYNC_WEBKIT: (u32, u32, u32) = (2, 54, 3);

/// The loaded NVIDIA kernel module's major version (`620` for `620.73.04`).
#[cfg(target_os = "linux")]
fn nvidia_driver_major() -> Option<u32> {
    parse_driver_major(&std::fs::read_to_string("/sys/module/nvidia/version").ok()?)
}

fn parse_driver_major(version: &str) -> Option<u32> {
    version.trim().split('.').next()?.parse().ok()
}

/// A Wayland session on the NVIDIA driver, unless both the driver and WebKitGTK are at least
/// [`EXPLICIT_SYNC_DRIVER`] and [`EXPLICIT_SYNC_WEBKIT`] (an unknown driver version keeps the
/// workaround) or the user already chose a workaround (either variable set keeps their setting).
fn disable_explicit_sync(
    var: impl Fn(&str) -> Option<String>,
    nvidia: bool,
    driver: Option<u32>,
    webkit: (u32, u32, u32),
) -> bool {
    if !nvidia || var(DISABLE_DMABUF).is_some() || var(DISABLE_EXPLICIT_SYNC).is_some() {
        return false;
    }
    if driver.is_some_and(|major| major >= EXPLICIT_SYNC_DRIVER) && webkit >= EXPLICIT_SYNC_WEBKIT {
        return false;
    }
    gdk_wayland(&var)
}

/// An X11 session on the NVIDIA driver, unless the user already chose a workaround.
fn disable_dmabuf_on_x11(var: impl Fn(&str) -> Option<String>, nvidia: bool) -> bool {
    if !nvidia || var(DISABLE_DMABUF).is_some() || var(DISABLE_EXPLICIT_SYNC).is_some() || gdk_wayland(&var) {
        return false;
    }
    var("DISPLAY").is_some_and(|v| !v.is_empty())
}

/// A session on VMware's SVGA II (`vmwgfx`) virtual GPU, unless the user already chose a
/// WebKit rendering setting.
fn disable_hardware_rendering_on_vmware(
    var: impl Fn(&str) -> Option<String>,
    vmware_gpu: impl FnOnce() -> bool,
) -> bool {
    if var(DISABLE_DMABUF).is_some() || var(DISABLE_COMPOSITING).is_some() {
        return false;
    }
    vmware_gpu()
}

/// True when a DRM card is bound to VMware's SVGA II (`vmwgfx`) kernel driver.
#[cfg(target_os = "linux")]
fn has_vmware_gpu() -> bool {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry.file_name().to_str().is_some_and(is_drm_card_entry)
            && std::fs::read_link(entry.path().join("device/driver"))
                .ok()
                .is_some_and(|target| is_vmwgfx_driver_path(&target))
    })
}

/// A DRM card directory name under `/sys/class/drm` (e.g. `card0`), excluding connectors
/// like `card0-Virtual-1` and render nodes like `renderD128`.
fn is_drm_card_entry(name: &str) -> bool {
    name.strip_prefix("card").is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether a `/sys/class/drm/card*/device/driver` symlink target resolves to `vmwgfx`.
fn is_vmwgfx_driver_path(target: &std::path::Path) -> bool {
    target.file_name().and_then(|n| n.to_str()) == Some("vmwgfx")
}

/// A Wayland session where neither the user nor [`configure`] turned WebKit's GPU painting off.
pub fn paints_on_gpu_on_wayland(var: impl Fn(&str) -> Option<String>) -> bool {
    // WebKit reads "0" as not set.
    let off = |k: &str| var(k).is_some_and(|v| v != "0");
    !off(DISABLE_DMABUF) && !off(DISABLE_COMPOSITING) && gdk_wayland(&var)
}

/// GDK will open a Wayland display (it tries the backends of `GDK_BACKEND` in order).
fn gdk_wayland(var: &impl Fn(&str) -> Option<String>) -> bool {
    let wayland_display = var("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
    let backend =
        var("GDK_BACKEND").is_none_or(|b| matches!(b.split(',').next().map(str::trim), Some("wayland" | "*" | "")));
    wayland_display && backend
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decide(vars: &[(&str, &str)], nvidia: bool) -> bool {
        decide_driver(vars, nvidia, Some(615))
    }

    fn decide_driver(vars: &[(&str, &str)], nvidia: bool, driver: Option<u32>) -> bool {
        decide_versions(vars, nvidia, driver, (2, 54, 3))
    }

    fn decide_versions(vars: &[(&str, &str)], nvidia: bool, driver: Option<u32>, webkit: (u32, u32, u32)) -> bool {
        let var = |k: &str| vars.iter().find(|(name, _)| *name == k).map(|(_, v)| v.to_string());
        disable_explicit_sync(var, nvidia, driver, webkit)
    }

    #[test]
    fn paints_on_the_gpu_unless_it_is_turned_off() {
        let on = |vars: &[(&str, &str)]| {
            paints_on_gpu_on_wayland(|k| vars.iter().find(|(name, _)| *name == k).map(|(_, v)| v.to_string()))
        };
        let wayland = ("WAYLAND_DISPLAY", "wayland-0");
        assert!(on(&[wayland]));
        assert!(on(&[wayland, (DISABLE_DMABUF, "0")]));
        assert!(!on(&[wayland, (DISABLE_DMABUF, "1")]));
        assert!(!on(&[wayland, (DISABLE_COMPOSITING, "1")]));
        assert!(!on(&[wayland, ("GDK_BACKEND", "x11")]));
        assert!(!on(&[("DISPLAY", ":0")]));
    }

    #[test]
    fn keeps_explicit_sync_on_only_with_newer_driver_and_webkit() {
        let wayland = [("WAYLAND_DISPLAY", "wayland-0")];
        assert!(decide_driver(&wayland, true, Some(615)));
        assert!(decide_driver(&wayland, true, None), "unknown version: keep the workaround");
        assert!(!decide_driver(&wayland, true, Some(620)));
        assert!(!decide_driver(&wayland, true, Some(625)));
        assert!(!decide_versions(&wayland, true, Some(620), (2, 56, 0)));
        assert!(decide_versions(&wayland, true, Some(620), (2, 54, 1)), "older WebKitGTK: keep the workaround");
        assert!(decide_versions(&wayland, true, Some(625), (2, 52, 9)));
        assert!(decide_versions(&wayland, true, None, (2, 56, 0)));
    }

    #[test]
    fn reads_the_driver_major_version() {
        assert_eq!(parse_driver_major("620.73.04\n"), Some(620));
        assert_eq!(parse_driver_major("615.78.08"), Some(615));
        assert_eq!(parse_driver_major(""), None);
        assert_eq!(parse_driver_major("garbage"), None);
    }

    #[test]
    fn turns_explicit_sync_off_on_wayland_with_nvidia_only() {
        assert!(decide(&[("WAYLAND_DISPLAY", "wayland-0")], true));
        assert!(decide(&[("WAYLAND_DISPLAY", "wayland-0"), ("GDK_BACKEND", "wayland,x11")], true));
        assert!(!decide(&[("WAYLAND_DISPLAY", "wayland-0")], false));
        assert!(!decide(&[("DISPLAY", ":0")], true));
        assert!(!decide(&[("WAYLAND_DISPLAY", "")], true));
        assert!(!decide(&[("WAYLAND_DISPLAY", "wayland-0"), ("GDK_BACKEND", "x11")], true));
    }

    #[test]
    fn keeps_the_users_own_setting() {
        assert!(!decide(&[("WAYLAND_DISPLAY", "wayland-0"), (DISABLE_DMABUF, "1")], true));
        assert!(!decide(&[("WAYLAND_DISPLAY", "wayland-0"), (DISABLE_EXPLICIT_SYNC, "0")], true));
    }

    fn decide_x11(vars: &[(&str, &str)], nvidia: bool) -> bool {
        disable_dmabuf_on_x11(|k| vars.iter().find(|(name, _)| *name == k).map(|(_, v)| v.to_string()), nvidia)
    }

    #[test]
    fn turns_the_dmabuf_renderer_off_on_x11_with_nvidia_only() {
        assert!(decide_x11(&[("DISPLAY", ":0")], true));
        assert!(decide_x11(&[("DISPLAY", ":0"), ("WAYLAND_DISPLAY", "wayland-0"), ("GDK_BACKEND", "x11")], true));
        assert!(!decide_x11(&[("DISPLAY", ":0")], false));
        assert!(!decide_x11(&[("DISPLAY", ":0"), ("WAYLAND_DISPLAY", "wayland-0")], true), "Wayland: explicit sync");
        assert!(!decide_x11(&[("DISPLAY", "")], true));
        assert!(!decide_x11(&[("DISPLAY", ":0"), (DISABLE_DMABUF, "0")], true), "the user's own setting");
        assert!(!decide_x11(&[("DISPLAY", ":0"), (DISABLE_EXPLICIT_SYNC, "1")], true));
    }

    fn decide_im(vars: &[(&str, &str)], installed: bool) -> bool {
        use_ibus_module(|k| vars.iter().find(|(name, _)| *name == k).map(|(_, v)| v.to_string()), || installed)
    }

    #[test]
    fn uses_the_ibus_module_on_wayland_with_ibus_only() {
        let gnome = [("WAYLAND_DISPLAY", "wayland-0"), ("XMODIFIERS", "@im=ibus")];
        assert!(decide_im(&gnome, true));
        assert!(decide_im(&[gnome[0], gnome[1], (IM_MODULE, "")], true));
        assert!(!decide_im(&gnome, false));
        assert!(!decide_im(&[("WAYLAND_DISPLAY", "wayland-0"), ("XMODIFIERS", "@im=fcitx")], true));
        assert!(!decide_im(&[("WAYLAND_DISPLAY", "wayland-0")], true));
        assert!(!decide_im(&[("DISPLAY", ":0"), ("XMODIFIERS", "@im=ibus")], true));
        assert!(!decide_im(&[gnome[0], gnome[1], ("GDK_BACKEND", "x11")], true));
    }

    fn env(vars: &[(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        let vars = vars.to_vec();
        move |k| vars.iter().find(|(name, _)| *name == k).map(|(_, v)| v.to_string())
    }

    #[test]
    fn gnome_wayland_drops_the_fcitx_module() {
        let gnome = [("XDG_CURRENT_DESKTOP", "ubuntu:GNOME"), ("WAYLAND_DISPLAY", "wayland-0"), (IM_MODULE, "fcitx")];
        assert!(drop_fcitx_module(env(&gnome)));
        assert!(drop_fcitx_module(env(&[gnome[0], gnome[1], (IM_MODULE, "fcitx5")])));
        assert!(!drop_fcitx_module(env(&[("XDG_CURRENT_DESKTOP", "KDE"), gnome[1], gnome[2]])));
        assert!(!drop_fcitx_module(env(&[gnome[0], gnome[2], ("DISPLAY", ":0")])), "X11 session");
        assert!(!drop_fcitx_module(env(&[gnome[0], gnome[1], gnome[2], ("GDK_BACKEND", "x11")])));
        assert!(!drop_fcitx_module(env(&[gnome[0], gnome[1], (IM_MODULE, "ibus")])));
    }

    #[test]
    fn wsl_uses_x11_unless_a_backend_is_chosen() {
        let wslg = [("WSL_DISTRO_NAME", "Ubuntu-24.04"), ("WAYLAND_DISPLAY", "wayland-0"), ("DISPLAY", ":0")];
        assert!(use_x11_on_wsl(env(&wslg)));
        assert!(use_x11_on_wsl(env(&[("WSL_INTEROP", "/run/WSL/1_interop"), ("DISPLAY", ":0")])));
        assert!(!use_x11_on_wsl(env(&[wslg[0], wslg[1], wslg[2], ("GDK_BACKEND", "wayland")])));
        assert!(!use_x11_on_wsl(env(&[wslg[0], wslg[1]])), "no X server");
        assert!(!use_x11_on_wsl(env(&[wslg[1], wslg[2]])), "not WSL");
    }

    #[test]
    fn keeps_the_users_input_method_module() {
        let vars = [("WAYLAND_DISPLAY", "wayland-0"), ("XMODIFIERS", "@im=ibus"), (IM_MODULE, "wayland")];
        assert!(!decide_im(&vars, true));
    }

    #[test]
    fn disables_hardware_rendering_on_vmware_unless_user_overrides() {
        assert!(disable_hardware_rendering_on_vmware(env(&[("DISPLAY", ":0")]), || true));
        assert!(disable_hardware_rendering_on_vmware(env(&[("WAYLAND_DISPLAY", "wayland-0")]), || true));
        assert!(!disable_hardware_rendering_on_vmware(env(&[("DISPLAY", ":0")]), || false));
        assert!(
            !disable_hardware_rendering_on_vmware(env(&[("DISPLAY", ":0"), (DISABLE_DMABUF, "0")]), || true),
            "keeps user's DMABUF setting"
        );
        assert!(
            !disable_hardware_rendering_on_vmware(env(&[("DISPLAY", ":0"), (DISABLE_COMPOSITING, "0")]), || true),
            "keeps user's compositing setting"
        );
        assert!(!disable_hardware_rendering_on_vmware(
            env(&[(DISABLE_DMABUF, "1"), (DISABLE_COMPOSITING, "1")]),
            || panic!("should not probe GPU when user already set a workaround"),
        ));
    }

    #[test]
    fn detects_vmwgfx_drm_card_and_driver_path() {
        use std::path::Path;

        assert!(is_drm_card_entry("card0"));
        assert!(is_drm_card_entry("card12"));
        assert!(!is_drm_card_entry("card"));
        assert!(!is_drm_card_entry("card0-Virtual-1"));
        assert!(!is_drm_card_entry("renderD128"));
        assert!(!is_drm_card_entry("version"));

        assert!(is_vmwgfx_driver_path(Path::new("../../../bus/pci/drivers/vmwgfx")));
        assert!(is_vmwgfx_driver_path(Path::new("/sys/bus/pci/drivers/vmwgfx")));
        assert!(!is_vmwgfx_driver_path(Path::new("../../../bus/pci/drivers/i915")));
        assert!(!is_vmwgfx_driver_path(Path::new("../../../bus/pci/drivers/nvidia")));
        assert!(!is_vmwgfx_driver_path(Path::new("../../../bus/pci/drivers/vmwgfx_extra")));
    }
}
