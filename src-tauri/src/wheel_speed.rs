//! Appearance › Mouse wheel scrolling speed (macOS): changes how far a step of a notched wheel
//! scrolls before the web view sees it. Trackpads and Magic Mouse report exact pixels and stay as
//! they are, and so do steps that zoom or run a wheel shortcut.
use crate::state::AppState;
use objc2::{MainThreadMarker, rc::Retained};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags};
use objc2_core_graphics::{CGEvent, CGEventField};
use std::ptr::NonNull;
use tauri::{AppHandle, Manager};

/// Watches the app's scroll events for as long as it runs.
pub fn install(app: &AppHandle) {
    let app = app.clone();
    let block = block2::RcBlock::new(move |event: NonNull<NSEvent>| {
        let step = unsafe { event.as_ref() };
        if !is_wheel_step(step) {
            return event.as_ptr();
        }
        scaled(step, percent(&app, step)).map_or(event.as_ptr(), Retained::autorelease_ptr)
    });
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &block) };
    // Removing it is never needed: it lasts as long as the app.
    std::mem::forget(monitor);
}

/// The setting of the window under the pointer, which a project can override.
fn percent(app: &AppHandle, event: &NSEvent) -> u16 {
    let Some(state) = app.try_state::<AppState>() else { return 100 };
    let native = MainThreadMarker::new().and_then(|mtm| event.window(mtm)).map(|w| Retained::as_ptr(&w) as usize);
    let project = app
        .webview_windows()
        .into_iter()
        .find(|(_, window)| window.ns_window().is_ok_and(|w| Some(w as usize) == native))
        .and_then(|(label, _)| state.host.project(&label).ok());
    let settings = project.as_ref().map_or(&state.host.global_settings, |project| &project.settings);
    settings.read_effective(|s| s.appearance.mouse_wheel_speed)
}

fn is_wheel_step(event: &NSEvent) -> bool {
    let modifiers = NSEventModifierFlags::Control | NSEventModifierFlags::Option | NSEventModifierFlags::Command;
    !event.hasPreciseScrollingDeltas() && !event.modifierFlags().intersects(modifiers)
}

/// `event` with `percent` of its distance; `None` when nothing changes.
fn scaled(event: &NSEvent, percent: u16) -> Option<Retained<NSEvent>> {
    // The range the Settings page offers; the file can hold anything.
    let percent = percent.clamp(10, 400);
    if percent == 100 {
        return None;
    }
    let copy = CGEvent::new_copy(event.CGEvent().as_deref())?;
    // WebKit reads the line deltas of a wheel step, which come from these fields.
    for axis in [CGEventField::ScrollWheelEventFixedPtDeltaAxis1, CGEventField::ScrollWheelEventFixedPtDeltaAxis2] {
        let lines = CGEvent::double_value_field(Some(&copy), axis);
        CGEvent::set_double_value_field(Some(&copy), axis, lines * f64::from(percent) / 100.0);
    }
    NSEvent::eventWithCGEvent(&copy)
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_core_graphics::{CGEventFlags, CGScrollEventUnit};

    fn wheel(unit: CGScrollEventUnit, y: i32, x: i32, flags: CGEventFlags) -> Retained<NSEvent> {
        // macOS registers its event types on the first event and crashes when two threads do it at once.
        static FIRST_EVENT: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _lock = FIRST_EVENT.lock().unwrap();
        let event = CGEvent::new_scroll_wheel_event2(None, unit, 2, y, x, 0).unwrap();
        CGEvent::set_flags(Some(&event), flags);
        NSEvent::eventWithCGEvent(&event).unwrap()
    }

    #[test]
    fn scales_both_axes_and_keeps_the_event_a_wheel_step() {
        let step = wheel(CGScrollEventUnit::Line, -4, 2, CGEventFlags::empty());
        for (percent, y, x) in [(50, -2.0, 1.0), (25, -1.0, 0.5), (200, -8.0, 4.0)] {
            let event = scaled(&step, percent).unwrap();
            assert_eq!((event.deltaY(), event.deltaX()), (y, x), "{percent} %");
            assert!(!event.hasPreciseScrollingDeltas());
            assert_eq!(event.locationInWindow(), step.locationInWindow());
        }
    }

    #[test]
    fn leaves_the_event_alone_at_100_percent_and_never_stops_the_wheel() {
        let step = wheel(CGScrollEventUnit::Line, -10, 0, CGEventFlags::empty());
        assert!(scaled(&step, 100).is_none());
        assert_eq!(scaled(&step, 0).unwrap().deltaY(), -1.0);
        assert_eq!(scaled(&step, u16::MAX).unwrap().deltaY(), -40.0);
    }

    #[test]
    fn trackpads_and_steps_that_zoom_are_not_wheel_steps() {
        assert!(is_wheel_step(&wheel(CGScrollEventUnit::Line, -3, 0, CGEventFlags::empty())));
        assert!(is_wheel_step(&wheel(CGScrollEventUnit::Line, -3, 0, CGEventFlags::MaskShift)));
        assert!(!is_wheel_step(&wheel(CGScrollEventUnit::Pixel, -3, 0, CGEventFlags::empty())));
        for flag in [CGEventFlags::MaskControl, CGEventFlags::MaskAlternate, CGEventFlags::MaskCommand] {
            assert!(!is_wheel_step(&wheel(CGScrollEventUnit::Line, -3, 0, flag)));
        }
    }
}
