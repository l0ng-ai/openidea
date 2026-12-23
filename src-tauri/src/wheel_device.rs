//! Tells the pages whether the user scrolls with a notched mouse wheel. Only its steps are animated
//! (Settings › Appearance › Smooth scrolling), and WebKit doesn't show scripts what separates them
//! from a trackpad or a Magic Mouse: `-[NSEvent hasPreciseScrollingDeltas]`.

/// A notched wheel is reported again after a pause this long, for pages loaded in the meantime.
const REPEAT_AFTER_SECS: f64 = 1.0;

#[derive(Default)]
struct Device {
    notched: bool,
    last: f64,
}

impl Device {
    /// What to tell the pages before they see this scroll event, if anything.
    fn scrolled(&mut self, precise: bool, at: f64) -> Option<bool> {
        let changed = self.notched == precise;
        let paused = at - self.last > REPEAT_AFTER_SECS;
        self.notched = !precise;
        self.last = at;
        (changed || (self.notched && paused)).then_some(self.notched)
    }
}

/// Watches the app's scroll events for as long as it runs.
#[cfg(target_os = "macos")]
pub fn watch(app: &tauri::AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask};
    use std::{cell::RefCell, ptr::NonNull};
    use tauri::Manager;

    let app = app.clone();
    let device = RefCell::new(Device::default());
    let block = block2::RcBlock::new(move |event: NonNull<NSEvent>| {
        let scroll = unsafe { event.as_ref() };
        let report = device.borrow_mut().scrolled(scroll.hasPreciseScrollingDeltas(), scroll.timestamp());
        if let Some(notched) = report {
            let script = format!("window.dispatchEvent(new CustomEvent('ide:wheel-device',{{detail:{notched}}}))");
            for window in app.webview_windows().values() {
                let _ = window.eval(&script);
            }
        }
        event.as_ptr()
    });
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &block) };
    // Never removed: it lasts as long as the app.
    std::mem::forget(monitor);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_a_change_of_device_and_each_new_run_of_notches() {
        let mut device = Device::default();
        assert_eq!(device.scrolled(true, 10.0), None, "a trackpad is what pages assume");
        assert_eq!(device.scrolled(false, 10.1), Some(true));
        assert_eq!(device.scrolled(false, 10.2), None);
        assert_eq!(device.scrolled(false, 12.0), Some(true), "a page may have loaded since");
        assert_eq!(device.scrolled(true, 12.1), Some(false));
        assert_eq!(device.scrolled(true, 20.0), None);
    }
}
