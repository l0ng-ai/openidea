//! Native maximize bounds for every Windows frameless window, including state restoration.
//!
//! A work area larger than the primary monitor cannot be expressed with `ptMaxSize`: the window
//! manager adds the monitor-size difference again. Those windows maximize onto the whole display
//! and are trimmed to their work area after the resize instead.

#[cfg(windows)]
pub use native::init;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl Rect {
    fn width(self) -> i32 {
        self.right - self.left
    }

    fn height(self) -> i32 {
        self.bottom - self.top
    }
}

/// Whether the window manager would compensate this work-area request. It adds the difference
/// between the window's monitor and the primary monitor to `ptMaxSize` when the requested size
/// covers the primary monitor in both directions. On a larger monitor that frame straddles both
/// displays (and every Restore Down would scale it by the DPI difference), so the window is
/// maximized onto the whole display and trimmed to its work area after the resize instead.
///
/// The threshold is the primary monitor's rect, not its work area: measured on Windows 11, a
/// 1920x1079 `ptMaxSize` next to a 1920x1080 primary is used as-is, while 1920x1080 is compensated.
fn needs_work_area_clamp(monitor: Rect, work: Rect, primary: Rect) -> bool {
    (monitor.width() != primary.width() || monitor.height() != primary.height())
        && work.width() >= primary.width()
        && work.height() >= primary.height()
}

/// All coordinates are physical pixels in the selected monitor's coordinate space.
/// Auto-hide needs one exposed pixel, but an already reserved edge needs no extra inset.
fn bounds(monitor: Rect, work: Rect, auto_hide: [bool; 4], fullscreen: bool) -> Rect {
    if fullscreen {
        return monitor;
    }
    let [left, top, right, bottom] = auto_hide;
    Rect {
        left: work.left + i32::from(left && work.left == monitor.left),
        top: work.top + i32::from(top && work.top == monitor.top),
        right: work.right - i32::from(right && work.right == monitor.right),
        bottom: work.bottom - i32::from(bottom && work.bottom == monitor.bottom),
    }
}

fn maximize_geometry(monitor: Rect, area: Rect) -> (i32, i32, i32, i32) {
    (area.left - monitor.left, area.top - monitor.top, area.width(), area.height())
}

#[cfg(windows)]
mod native {
    use super::{Rect, bounds, maximize_geometry, needs_work_area_clamp};
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::{
            GetMonitorInfoW, HMONITOR, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, MONITORINFO,
            MonitorFromPoint, MonitorFromRect, MonitorFromWindow,
        },
        UI::{
            Shell::{
                ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETAUTOHIDEBAREX, APPBARDATA, DefSubclassProc,
                RemoveWindowSubclass, SHAppBarMessage, SetWindowSubclass,
            },
            WindowsAndMessaging::{
                GWL_STYLE, GetWindowLongPtrW, IsZoomed, MINMAXINFO, NCCALCSIZE_PARAMS, SIZE_MAXIMIZED, SWP_NOACTIVATE,
                SWP_NOZORDER, SetWindowPos, WM_GETMINMAXINFO, WM_NCCALCSIZE, WM_NCDESTROY, WM_SIZE, WS_CAPTION,
            },
        },
    };

    const SUBCLASS: usize = 0x410;

    pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
        tauri::plugin::Builder::new("window-work-area")
            .on_window_ready(|window| {
                if window.is_decorated().unwrap_or(true) {
                    return;
                }
                let install = || -> tauri::Result<()> {
                    let hwnd = window.hwnd()?.0 as usize;
                    window.run_on_main_thread(move || {
                        // Subclasses must be installed and removed on the owning GUI thread. The
                        // guard is per window: another window's maximize must not skip its trim.
                        let guard = Box::into_raw(Box::new(AtomicBool::new(false))) as usize;
                        if unsafe { SetWindowSubclass(hwnd as HWND, Some(window_proc), SUBCLASS, guard) } == 0 {
                            unsafe { drop(Box::from_raw(guard as *mut AtomicBool)) };
                            tracing::warn!(
                                "cannot install window work area handler: {}",
                                std::io::Error::last_os_error()
                            );
                        }
                    })
                };
                if let Err(error) = install() {
                    tracing::warn!("cannot install window work area handler: {error}");
                }
            })
            .build()
    }

    fn rect(rect: RECT) -> Rect {
        Rect { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    }

    fn native_rect(rect: Rect) -> RECT {
        RECT { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    }

    unsafe fn monitor_bounds(monitor: HMONITOR, fullscreen: bool) -> Option<(Rect, Rect)> {
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
            return None;
        }
        let mut auto_hide = [false; 4];
        if !fullscreen {
            for (index, edge) in [ABE_LEFT, ABE_TOP, ABE_RIGHT, ABE_BOTTOM].into_iter().enumerate() {
                let mut data = APPBARDATA {
                    cbSize: size_of::<APPBARDATA>() as u32,
                    uEdge: edge,
                    rc: info.rcMonitor,
                    ..Default::default()
                };
                auto_hide[index] = unsafe { SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut data) } != 0;
            }
        }
        let monitor = rect(info.rcMonitor);
        Some((monitor, bounds(monitor, rect(info.rcWork), auto_hide, fullscreen)))
    }

    /// The primary monitor's rectangle. Only its size is read: the window manager compares
    /// `ptMaxSize` with it.
    unsafe fn primary_monitor_size() -> Option<Rect> {
        let monitor = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
        let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
        (unsafe { GetMonitorInfoW(monitor, &mut info) } != 0).then_some(rect(info.rcMonitor))
    }

    /// The work area to trim a maximized frame to, when `ptMaxSize` cannot name it.
    unsafe fn work_area_to_clamp(hwnd: HWND) -> Option<Rect> {
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        let (monitor, area) = unsafe { monitor_bounds(monitor, false) }?;
        let primary = unsafe { primary_monitor_size() }?;
        // A monitor with no reserved edge already maximizes onto its whole work area.
        (area != monitor && needs_work_area_clamp(monitor, area, primary)).then_some(area)
    }

    /// Trims the maximized frame to the work area. The window manager cannot express a work area
    /// larger than the primary monitor with `ptMaxSize` (see `needs_work_area_clamp`), so the
    /// window maximizes onto the whole display first. Only the maximized frame moves: Restore Down
    /// still returns to the unchanged normal rectangle.
    unsafe fn clamp_maximized(hwnd: HWND, guard: usize) {
        let guard = unsafe { &*(guard as *const AtomicBool) };
        if guard.swap(true, Ordering::SeqCst) {
            return;
        }
        if unsafe { IsZoomed(hwnd) } != 0
            && let Some(area) = unsafe { work_area_to_clamp(hwnd) }
        {
            unsafe {
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    area.left,
                    area.top,
                    area.width(),
                    area.height(),
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        }
        guard.store(false, Ordering::SeqCst);
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        data: usize,
    ) -> LRESULT {
        // Tao keeps WS_CAPTION on frameless windows and removes it for native fullscreen.
        // Read native styles here: a Tauri state query from its window procedure can deadlock.
        let fullscreen = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32 & WS_CAPTION == 0;
        match message {
            WM_GETMINMAXINFO if !fullscreen => {
                // Keep Tao's min/max tracking constraints, then set the outer maximize bounds.
                let result = unsafe { DefSubclassProc(hwnd, message, wparam, lparam) };
                let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
                if let Some((monitor, area)) = unsafe { monitor_bounds(monitor, false) }
                    && unsafe { primary_monitor_size() }
                        .is_none_or(|primary| !needs_work_area_clamp(monitor, area, primary))
                {
                    let (x, y, width, height) = maximize_geometry(monitor, area);
                    let info = unsafe { &mut *(lparam as *mut MINMAXINFO) };
                    info.ptMaxPosition.x = x;
                    info.ptMaxPosition.y = y;
                    info.ptMaxSize.x = width;
                    info.ptMaxSize.y = height;
                }
                result
            }
            WM_SIZE if !fullscreen && wparam as u32 == SIZE_MAXIMIZED => {
                // Tao records the maximized state and emits the resize event first; then trim a
                // frame the window manager maximized onto the whole display.
                let result = unsafe { DefSubclassProc(hwnd, message, wparam, lparam) };
                unsafe { clamp_maximized(hwnd, data) };
                result
            }
            WM_NCCALCSIZE if wparam != 0 && (fullscreen || unsafe { IsZoomed(hwnd) } != 0) => {
                let params = unsafe { &mut *(lparam as *mut NCCALCSIZE_PARAMS) };
                // Use the proposed rectangle: a move/snap/DPI change can target another monitor.
                let monitor = unsafe { MonitorFromRect(&params.rgrc[0], MONITOR_DEFAULTTONEAREST) };
                if let Some((_, area)) = unsafe { monitor_bounds(monitor, fullscreen) } {
                    // Replace Tao's client-only clamp and global auto-hide query. Fullscreen
                    // must retain the entire display, even when entered from a maximized window.
                    params.rgrc[0] = native_rect(area);
                    0
                } else {
                    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
                }
            }
            WM_NCDESTROY => {
                unsafe { RemoveWindowSubclass(hwnd, Some(window_proc), SUBCLASS) };
                if data != 0 {
                    unsafe { drop(Box::from_raw(data as *mut AtomicBool)) };
                }
                unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
            }
            _ => unsafe { DefSubclassProc(hwnd, message, wparam, lparam) },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(left: i32, top: i32, right: i32, bottom: i32) -> Rect {
        Rect { left, top, right, bottom }
    }

    #[test]
    fn taskbars_on_every_edge_and_secondary_displays() {
        for (monitor, work, expected) in [
            // Reported case: maximized window must leave the bottom taskbar visible.
            (r(0, 0, 1920, 1080), r(0, 0, 1920, 1040), (0, 0, 1920, 1040)),
            (r(0, 0, 1920, 1080), r(48, 0, 1920, 1080), (48, 0, 1872, 1080)),
            (r(0, 0, 1920, 1080), r(0, 40, 1920, 1080), (0, 40, 1920, 1040)),
            (r(0, 0, 1920, 1080), r(0, 0, 1872, 1080), (0, 0, 1872, 1080)),
            // Negative origin, top taskbar, 150% display beside a 100% display.
            (r(-2560, -1440, 0, 0), r(-2560, -1380, 0, 0), (0, 60, 2560, 1380)),
            // 250% display: physical bounds must not be scaled with the previous monitor's DPI.
            (r(1920, 0, 5760, 2160), r(1920, 0, 5760, 2060), (0, 0, 3840, 2060)),
        ] {
            let area = bounds(monitor, work, [false; 4], false);
            assert_eq!(area, work);
            assert_eq!(maximize_geometry(monitor, area), expected);
        }
    }

    #[test]
    fn a_work_area_larger_than_the_primary_is_trimmed_after_the_maximize() {
        let primary = r(0, 0, 1920, 1080);
        // The reported setup: a 4K display at 150% left of a 1080p primary. The requested
        // 3840x2088 covers the primary monitor, so `ptMaxSize` would become 5760x3168; this
        // window is maximized onto the display and trimmed instead.
        let four_k = r(-3840, -1070, 0, 1090);
        assert!(needs_work_area_clamp(four_k, r(-3840, -1070, 0, 1018), primary));
        // A wider but shorter display is not compensated either: the requested size has to
        // cover the primary in both directions.
        assert!(!needs_work_area_clamp(r(0, 0, 2560, 1080), r(0, 0, 2560, 1020), primary));
        // The manager compares against the primary monitor rect, not its work area: 1920x1030
        // and 1920x1079 are used as-is, while 1920x1080 (the primary's monitor size) is
        // compensated.
        assert!(!needs_work_area_clamp(four_k, r(-3840, -1070, -1920, -40), primary));
        assert!(!needs_work_area_clamp(four_k, r(-3840, -1070, -1920, -1), primary));
        assert!(needs_work_area_clamp(four_k, r(-3840, -1070, -1920, 10), primary));
        // A taller-than-primary display is covered in both directions.
        assert!(needs_work_area_clamp(r(0, 0, 1920, 2160), r(0, 0, 1920, 2160), primary));
        // The primary itself, smaller displays and a same-size monitor keep the direct request.
        assert!(!needs_work_area_clamp(primary, r(0, 0, 1920, 1020), primary));
        assert!(!needs_work_area_clamp(r(0, 0, 1536, 864), r(0, 0, 1536, 816), primary));
        assert!(!needs_work_area_clamp(r(-1920, 0, 0, 1080), r(-1920, 0, 0, 1080), primary));
    }

    #[test]
    fn auto_hide_leaves_a_physical_pixel_only_on_its_own_monitor_edge() {
        let monitor = r(-1920, 0, 0, 1080);
        for (edges, expected) in [
            ([true, false, false, false], r(-1919, 0, 0, 1080)),
            ([false, true, false, false], r(-1920, 1, 0, 1080)),
            ([false, false, true, false], r(-1920, 0, -1, 1080)),
            ([false, false, false, true], r(-1920, 0, 0, 1079)),
            ([false; 4], monitor),
            ([true; 4], r(-1919, 1, -1, 1079)),
        ] {
            assert_eq!(bounds(monitor, monitor, edges, false), expected);
        }
        let reserved = r(-1920, 0, 0, 1040);
        assert_eq!(bounds(monitor, reserved, [false, false, false, true], false), reserved);
    }

    #[test]
    fn fullscreen_covers_taskbars_including_when_entered_from_maximized() {
        let monitor = r(1920, -100, 5760, 2060);
        let work = r(1980, -100, 5760, 1960);
        assert_eq!(bounds(monitor, work, [true; 4], true), monitor);
        assert_eq!(bounds(monitor, work, [false; 4], false), work);
    }
}
