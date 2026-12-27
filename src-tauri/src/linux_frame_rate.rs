//! Presents web views at the monitor's refresh rate on Wayland.
//!
//! Two limits keep a WebKitGTK window near 60 frames a second on a faster monitor:
//!
//! - GTK 3 learns the refresh interval from Wayland frame callbacks, which it doesn't request
//!   for windows painted with OpenGL, as WebKit's are. The interval stays 0 and the frame clock
//!   falls back to 16667 µs. There is no setter, so after each paint the interval is written
//!   into GDK's private `GdkFrameTimings`, once its layout has been checked against GDK's own
//!   getters. If it doesn't match, nothing is written and the window keeps GTK's pace.
//! - WebKit halves its updates above 60 Hz (72 on a 144 Hz monitor) with the
//!   `PreferPageRenderingUpdatesNear60FPS` feature, which is turned off.
//!
//! Without the GPU, WebKit paints on the CPU, where more frames only cost more; those windows
//! are left alone.

use std::ffi::{CStr, c_char, c_int, c_void};

use gtk::gdk::ffi;
use gtk::glib::translate::ToGlibPtr;
use gtk::prelude::*;
use webkit2gtk::WebViewExt;

const NEAR_60_FPS: &CStr = c"PreferPageRenderingUpdatesNear60FPS";
/// GDK's fallback interval in µs: monitors no faster than this need nothing.
const GDK_FALLBACK_INTERVAL: i64 = 16_667;

/// Lets the web view's window and page keep up with its monitor.
pub fn follow_monitor(view: &webkit2gtk::WebView) {
    if !crate::linux_webkit::paints_on_gpu_on_wayland(|k| std::env::var(k).ok()) {
        return;
    }
    if let Some(settings) = WebViewExt::settings(view) {
        disable_near_60_fps(&settings);
    }
    if let Some(toplevel) = view.toplevel() {
        if toplevel.is_realized() {
            pace(&toplevel);
        }
        toplevel.connect_realize(pace);
    }
}

/// Keeps the frame clock of a realized window at the refresh rate of the monitor it is on.
fn pace(toplevel: &gtk::Widget) {
    let (Some(clock), Some(window)) = (toplevel.frame_clock(), toplevel.window()) else { return };
    let window = window.downgrade();
    let supported = std::cell::Cell::new(true);
    clock.connect_after_paint(move |clock| {
        if !supported.get() {
            return;
        }
        let interval = window
            .upgrade()
            .and_then(|w| w.display().monitor_at_window(&w))
            .and_then(|monitor| refresh_interval(monitor.refresh_rate()));
        if let (Some(interval), Some(timings)) = (interval, clock.current_timings())
            && !set_refresh_interval(&timings, interval)
        {
            tracing::warn!("unknown GdkFrameTimings layout: keeping GTK's frame rate");
            supported.set(false);
        }
    });
}

/// The frame interval in µs of a refresh rate in mHz, for monitors faster than GDK's fallback.
fn refresh_interval(millihertz: i32) -> Option<i64> {
    let interval = 1_000_000_000_i64.checked_div(millihertz.into())?;
    (1..GDK_FALLBACK_INTERVAL).contains(&interval).then_some(interval)
}

/// The start of GTK 3.24's `struct _GdkFrameTimings` (`gdk/gdkframeclockprivate.h`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct FrameTimings {
    ref_count: u32,
    frame_counter: i64,
    cookie: u64,
    frame_time: i64,
    smoothed_frame_time: i64,
    drawn_time: i64,
    presentation_time: i64,
    refresh_interval: i64,
    predicted_presentation_time: i64,
}

/// The same values as GDK's public getters return them.
struct Reported {
    frame_counter: i64,
    frame_time: i64,
    presentation_time: i64,
    refresh_interval: i64,
    predicted_presentation_time: i64,
}

impl FrameTimings {
    /// Whether the fields sit where GDK reads them. The frame time before the interval and the
    /// predicted time right after it aren't 0 here, so they pin its position.
    fn matches(&self, reported: &Reported) -> bool {
        self.frame_counter == reported.frame_counter
            && self.frame_time == reported.frame_time
            && self.presentation_time == reported.presentation_time
            && self.refresh_interval == reported.refresh_interval
            && self.predicted_presentation_time == reported.predicted_presentation_time
    }
}

/// Fills in an interval GDK doesn't know. False when the private layout isn't the expected one.
fn set_refresh_interval(timings: &gtk::gdk::FrameTimings, interval: i64) -> bool {
    let raw: *mut ffi::GdkFrameTimings = timings.to_glib_none().0;
    // SAFETY: `raw` is alive for as long as `timings`, and GDK only uses it on this thread.
    let reported = unsafe {
        Reported {
            frame_counter: ffi::gdk_frame_timings_get_frame_counter(raw),
            frame_time: ffi::gdk_frame_timings_get_frame_time(raw),
            presentation_time: ffi::gdk_frame_timings_get_presentation_time(raw),
            refresh_interval: ffi::gdk_frame_timings_get_refresh_interval(raw),
            predicted_presentation_time: ffi::gdk_frame_timings_get_predicted_presentation_time(raw),
        }
    };
    // Known already, or nothing to check the layout against in this frame.
    if reported.refresh_interval != 0 || reported.frame_time == 0 || reported.predicted_presentation_time == 0 {
        return true;
    }
    let private = raw.cast::<FrameTimings>();
    // SAFETY: as above; every GTK 3.24 allocates at least these fields. The write only happens
    // once they are where the getters read them, and is undone if the getter doesn't see it.
    unsafe {
        if !private.read().matches(&reported) {
            return false;
        }
        (*private).refresh_interval = interval;
        if ffi::gdk_frame_timings_get_refresh_interval(raw) != interval {
            (*private).refresh_interval = 0;
            return false;
        }
    }
    true
}

/// Turns WebKit's near-60 limit off. The feature API is new in WebKitGTK 2.42, so it is looked
/// up at run time: linking to it would keep the app from starting on older releases.
fn disable_near_60_fps(settings: &webkit2gtk::Settings) {
    type Features = *mut c_void;
    type Feature = *mut c_void;

    unsafe extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }
    macro_rules! symbol {
        ($name:literal as $ty:ty) => {{
            // SAFETY: a null handle searches the loaded libraries (RTLD_DEFAULT); the types are
            // those of WebKitFeature.h and WebKitSettings.h.
            let address = unsafe { dlsym(std::ptr::null_mut(), $name.as_ptr()) };
            if address.is_null() {
                return;
            }
            unsafe { std::mem::transmute::<*mut c_void, $ty>(address) }
        }};
    }
    let all = symbol!(c"webkit_settings_get_all_features" as unsafe extern "C" fn() -> Features);
    let len = symbol!(c"webkit_feature_list_get_length" as unsafe extern "C" fn(Features) -> usize);
    let get = symbol!(c"webkit_feature_list_get" as unsafe extern "C" fn(Features, usize) -> Feature);
    let unref = symbol!(c"webkit_feature_list_unref" as unsafe extern "C" fn(Features));
    let identifier = symbol!(c"webkit_feature_get_identifier" as unsafe extern "C" fn(Feature) -> *const c_char);
    let set_enabled =
        symbol!(c"webkit_settings_set_feature_enabled" as unsafe extern "C" fn(*mut c_void, Feature, c_int));

    // SAFETY: the list owns its features and outlives their use; `settings` is a live object.
    unsafe {
        let features = all();
        for i in 0..len(features) {
            let feature = get(features, i);
            if CStr::from_ptr(identifier(feature)) == NEAR_60_FPS {
                set_enabled(settings.as_ptr().cast(), feature, 0);
            }
        }
        unref(features);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAINTED: FrameTimings = FrameTimings {
        ref_count: 1,
        frame_counter: 41,
        cookie: 0,
        frame_time: 9_000_100,
        smoothed_frame_time: 9_000_000,
        drawn_time: 0,
        presentation_time: 0,
        refresh_interval: 0,
        predicted_presentation_time: 9_011_000,
    };
    const REPORTED: Reported = Reported {
        frame_counter: 41,
        frame_time: 9_000_100,
        presentation_time: 0,
        refresh_interval: 0,
        predicted_presentation_time: 9_011_000,
    };

    #[test]
    fn only_monitors_faster_than_the_fallback_get_an_interval() {
        assert_eq!(refresh_interval(144_000), Some(6_944));
        assert_eq!(refresh_interval(75_000), Some(13_333));
        assert_eq!(refresh_interval(59_978), None);
        assert_eq!(refresh_interval(0), None, "unknown rate");
        assert_eq!(refresh_interval(-1), None);
    }

    #[test]
    fn a_different_layout_is_not_written_to() {
        assert!(PAINTED.matches(&REPORTED));
        // The same values with one field fewer before the interval, then with one more.
        let fewer = FrameTimings {
            smoothed_frame_time: 0,
            refresh_interval: 9_011_000,
            predicted_presentation_time: 0,
            ..PAINTED
        };
        assert!(!fewer.matches(&REPORTED));
        assert!(!FrameTimings { predicted_presentation_time: 0, ..PAINTED }.matches(&REPORTED));
        assert!(!FrameTimings { frame_counter: 0, ..PAINTED }.matches(&REPORTED));
    }
}
