//! Appearance › Smooth scrolling on macOS. WKWebView jumps by a whole mouse wheel step, so a step is
//! replaced by a short run of pixel-precise events, like a trackpad's, that add up to the same distance.
use objc2::rc::Retained;
use objc2::{MainThreadMarker, runtime::AnyObject};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType};
use objc2_core_foundation::{CFRetained, CGPoint};
use objc2_core_graphics::{CGEvent, CGEventField};
use objc2_foundation::{NSProcessInfo, NSRunLoop, NSRunLoopCommonModes, NSTimer};
use std::{cell::RefCell, collections::HashMap, ptr::NonNull};
use tauri::WebviewWindow;

/// Pixels WebKit scrolls for one line of a wheel step (`Scrollbar::pixelsPerLineStep`).
const LINE: f64 = 40.0;
/// Time in which about two thirds of the remaining distance is covered.
const TIME_CONSTANT: f64 = 0.05;
const FRAME: f64 = 1.0 / 120.0;
/// `CGScrollPhase`, which objc2 does not have.
const BEGAN: i64 = 1;
const CHANGED: i64 = 2;
const ENDED: i64 = 4;
/// Pointer travel, in points, after which a wheel step may be meant for another view.
const SAME_PLACE: f64 = 40.0;
/// WebKit sends a gesture that begins within 0.1 s of another one to the same view, in seconds.
const LATCH: f64 = 0.15;

/// The distance still to scroll, as (x, y) pixels.
#[derive(Default)]
struct Glide {
    left: (f64, f64),
    at: f64,
}

impl Glide {
    fn add(&mut self, x: f64, y: f64) {
        self.left.0 += x;
        self.left.1 += y;
    }

    /// Whole pixels to scroll at `now`. Whatever is less than a pixel stays for the next wheel step.
    fn step(&mut self, now: f64) -> (i64, i64) {
        let share = 1.0 - (-(now - self.at).max(0.0) / TIME_CONSTANT).exp();
        self.at = now;
        let take = |left: &mut f64| {
            // At least a pixel per frame, or the end would creep.
            let px = (*left * share).round().abs().max(1.0).min(left.abs().trunc()).copysign(*left);
            *left -= px;
            px as i64
        };
        (take(&mut self.left.0), take(&mut self.left.1))
    }

    /// All the whole pixels left, at once.
    fn finish(&mut self) -> (i64, i64) {
        let (x, y) = self.left;
        self.left = (x.fract(), y.fract());
        (x.trunc() as i64, y.trunc() as i64)
    }

    fn done(&self) -> bool {
        self.left.0.abs() < 1.0 && self.left.1.abs() < 1.0
    }
}

struct Wheel {
    window: WebviewWindow,
    monitor: Retained<AnyObject>,
    enabled: bool,
    glide: Glide,
    /// The latest wheel step: its copies carry the pointer position and window.
    source: Option<CFRetained<CGEvent>>,
    /// Where the latest glide began: WebKit keeps scrolling the view there.
    origin: CGPoint,
    timer: Option<Retained<NSTimer>>,
    /// The glide has sent its first event.
    begun: bool,
    /// The page was told that its pixel-precise events are mouse wheel steps.
    mouse: bool,
}

impl Wheel {
    /// A trackpad's events are one gesture with inertia; the page must not take a glide for one,
    /// or the zoom step that follows it would count as part of the scroll.
    fn set_mouse(&mut self, mouse: bool) {
        if self.mouse != mouse {
            self.mouse = mouse;
            let script = format!("window.dispatchEvent(new CustomEvent('ide:wheel-glide',{{detail:{mouse}}}))");
            let _ = self.window.eval(script);
        }
    }

    /// Drops what is left; the event that ends the gesture, if one was under way.
    fn stop(&mut self) -> Option<Retained<NSEvent>> {
        self.glide.left = (0.0, 0.0);
        self.end()
    }

    fn end(&mut self) -> Option<Retained<NSEvent>> {
        self.timer.take()?.invalidate();
        let source = self.source.take().filter(|_| std::mem::take(&mut self.begun))?;
        // WebKit ignores the distance of an event that ends a gesture.
        pixel_event(&source, (0, 0), ENDED)
    }
}

thread_local! {
    static WINDOWS: RefCell<HashMap<String, Wheel>> = RefCell::default();
}

fn uptime() -> f64 {
    NSProcessInfo::processInfo().systemUptime()
}

pub fn forget(label: &str) {
    if let Some(mut wheel) = WINDOWS.with_borrow_mut(|windows| windows.remove(label)) {
        let _ = wheel.stop();
        unsafe { NSEvent::removeMonitor(&wheel.monitor) };
    }
}

/// Off until the page asks for it: only the page knows whether the pointer is over something that
/// counts wheel steps, such as a terminal.
pub fn set_enabled(label: &str, enabled: bool) {
    WINDOWS.with_borrow_mut(|windows| {
        if let Some(wheel) = windows.get_mut(label) {
            wheel.enabled = enabled;
        }
    });
}

pub fn install(window: &WebviewWindow) {
    let label = window.label().to_owned();
    let owner = window.clone();
    let _ = window.with_webview(move |webview| {
        let native = webview.ns_window() as usize;
        let target = label.clone();
        let block = block2::RcBlock::new(move |event: NonNull<NSEvent>| {
            let pass = event.as_ptr();
            let event = unsafe { event.as_ref() };
            let own = event
                .window(MainThreadMarker::new().expect("event monitor on main thread"))
                .is_some_and(|w| Retained::as_ptr(&w) as usize == native);
            if own && take(&target, event) { std::ptr::null_mut() } else { pass }
        });
        // A click or a key press ends the glide, so it can't scroll away from where they lead.
        let mask = NSEventMask::ScrollWheel
            | NSEventMask::KeyDown
            | NSEventMask::LeftMouseDown
            | NSEventMask::RightMouseDown
            | NSEventMask::OtherMouseDown;
        let Some(monitor) = (unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) }) else {
            return;
        };
        let wheel = Wheel {
            window: owner,
            monitor,
            enabled: false,
            glide: Glide::default(),
            source: None,
            origin: CGPoint::ZERO,
            timer: None,
            begun: false,
            mouse: false,
        };
        WINDOWS.with_borrow_mut(|windows| windows.insert(label, wheel));
    });
}

/// A mouse wheel step without modifiers: with one it zooms or runs a wheel shortcut.
fn is_plain_step(event: &NSEvent) -> bool {
    let modifiers = NSEventModifierFlags::Shift
        | NSEventModifierFlags::Control
        | NSEventModifierFlags::Option
        | NSEventModifierFlags::Command;
    event.r#type() == NSEventType::ScrollWheel
        && !event.hasPreciseScrollingDeltas()
        && !event.modifierFlags().intersects(modifiers)
}

/// Whether `event` was taken over by the glide.
fn take(label: &str, event: &NSEvent) -> bool {
    let Some((taken, before)) = WINDOWS.with_borrow_mut(|windows| {
        let wheel = windows.get_mut(label)?;
        let source = if wheel.enabled && is_plain_step(event) { event.CGEvent() } else { None };
        let Some(source) = source.and_then(|source| CGEvent::new_copy(Some(&source))) else {
            // A step with a modifier may follow a glide, and stays a mouse's.
            if event.r#type() == NSEventType::ScrollWheel && (event.hasPreciseScrollingDeltas() || is_plain_step(event))
            {
                wheel.set_mouse(false);
            }
            return Some((false, [None, wheel.stop()]));
        };
        wheel.set_mouse(true);
        let at = CGEvent::location(Some(&source));
        if uptime() - wheel.glide.at < LATCH && !same_place(wheel.origin, at) {
            // The pointer has moved on, and what is left belongs to the view it was over. A new
            // gesture would scroll that view too; a step passed on as it is goes to the new one.
            wheel.origin = at;
            let px = wheel.glide.finish();
            let rest = wheel.source.as_deref().and_then(|old| pixel_event(old, px, CHANGED));
            return Some((false, [rest, wheel.end()]));
        }
        wheel.glide.add(event.scrollingDeltaX() * LINE, event.scrollingDeltaY() * LINE);
        wheel.source = Some(source);
        if wheel.timer.is_none() {
            wheel.origin = at;
            wheel.glide.at = uptime() - FRAME;
            let label = label.to_owned();
            let block = block2::RcBlock::new(move |_: NonNull<NSTimer>| frame(&label));
            // Common modes: the glide goes on while a menu or a window drag tracks the pointer.
            unsafe {
                let timer = NSTimer::timerWithTimeInterval_repeats_block(FRAME, true, &block);
                NSRunLoop::currentRunLoop().addTimer_forMode(&timer, NSRunLoopCommonModes);
                wheel.timer = Some(timer);
            }
        }
        Some((true, [None, None]))
    }) else {
        return false;
    };
    for event in before.iter().flatten() {
        send(event);
    }
    if taken {
        frame(label);
    }
    taken
}

fn frame(label: &str) {
    let next = WINDOWS.with_borrow_mut(|windows| {
        let wheel = windows.get_mut(label)?;
        if wheel.glide.done() {
            return wheel.end();
        }
        let px = wheel.glide.step(uptime());
        let phase = if std::mem::replace(&mut wheel.begun, true) { CHANGED } else { BEGAN };
        pixel_event(wheel.source.as_deref()?, px, phase)
    });
    if let Some(event) = next {
        send(&event);
    }
}

/// Call without `WINDOWS` borrowed: the event can run the monitor or close the window. It goes to
/// the window rather than the application, whose monitors have already seen the step.
fn send(event: &NSEvent) {
    if let Some(window) = event.window(MainThreadMarker::new().expect("wheel glide on main thread")) {
        window.sendEvent(event);
    }
}

fn same_place(a: CGPoint, b: CGPoint) -> bool {
    (a.x - b.x).hypot(a.y - b.y) <= SAME_PLACE
}

/// `source` as a trackpad-like event that scrolls by exactly (x, y) pixels. Its phase makes the
/// events of a glide one gesture, which WebKit keeps in the scroller it began in.
fn pixel_event(source: &CGEvent, (x, y): (i64, i64), phase: i64) -> Option<Retained<NSEvent>> {
    let event = CGEvent::new_copy(Some(source))?;
    let int = |field, value| CGEvent::set_integer_value_field(Some(&event), field, value);
    int(CGEventField::ScrollWheelEventIsContinuous, 1);
    int(CGEventField::ScrollWheelEventScrollPhase, phase);
    int(CGEventField::ScrollWheelEventDeltaAxis1, 0);
    int(CGEventField::ScrollWheelEventDeltaAxis2, 0);
    int(CGEventField::ScrollWheelEventPointDeltaAxis1, y);
    int(CGEventField::ScrollWheelEventPointDeltaAxis2, x);
    CGEvent::set_timestamp(Some(&event), (uptime() * 1e9) as u64);
    NSEvent::eventWithCGEvent(&event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_app_kit::NSEventPhase;
    use objc2_core_graphics::CGScrollEventUnit;

    /// Runs a glide at `fps` until it is done; the steps it took.
    fn run(glide: &mut Glide, fps: f64) -> Vec<(i64, i64)> {
        let mut steps = Vec::new();
        while !glide.done() {
            steps.push(glide.step(glide.at + 1.0 / fps));
            assert!(steps.len() < 1000, "the glide never ends");
        }
        steps
    }

    fn total(steps: &[(i64, i64)]) -> (i64, i64) {
        steps.iter().fold((0, 0), |sum, step| (sum.0 + step.0, sum.1 + step.1))
    }

    #[test]
    fn covers_exactly_the_distance_of_the_wheel_step() {
        for (x, y) in [(0.0, 120.0), (0.0, -120.0), (-40.0, 0.0), (80.0, -4.0), (0.0, 4000.0)] {
            for fps in [30.0, 60.0, 120.0] {
                let mut glide = Glide::default();
                glide.add(x, y);
                let steps = run(&mut glide, fps);
                assert_eq!(total(&steps), (x as i64, y as i64), "{x},{y} at {fps}");
                assert!(steps.len() as f64 / fps < 0.5, "{x},{y} at {fps} took {} frames", steps.len());
            }
        }
    }

    #[test]
    fn slows_down_towards_the_end() {
        let mut glide = Glide::default();
        glide.add(0.0, 120.0);
        let steps: Vec<i64> = run(&mut glide, 120.0).into_iter().map(|step| step.1).collect();
        assert!(steps[0] < 60, "the first frame must not jump: {steps:?}");
        assert!(steps.is_sorted_by(|a, b| a >= b), "{steps:?}");
    }

    #[test]
    fn a_step_during_the_glide_adds_to_it() {
        let mut glide = Glide::default();
        glide.add(0.0, 120.0);
        let first = glide.step(FRAME);
        glide.add(0.0, 120.0);
        let rest = run(&mut glide, 120.0);
        assert_eq!(first.1 + total(&rest).1, 240);

        glide.add(0.0, 120.0);
        let first = glide.step(glide.at + FRAME);
        glide.add(0.0, -120.0);
        let rest = run(&mut glide, 120.0);
        assert_eq!(first.1 + total(&rest).1, 0, "back where it started");
    }

    #[test]
    fn keeps_fractions_of_a_pixel_for_the_next_step() {
        let mut glide = Glide::default();
        for _ in 0..3 {
            glide.add(0.0, 0.4);
        }
        assert_eq!(total(&run(&mut glide, 120.0)), (0, 1));
        assert!((glide.left.1 - 0.2).abs() < 1e-9);
    }

    #[test]
    fn finishes_at_once_what_is_left() {
        let mut glide = Glide::default();
        glide.add(-3.5, 120.0);
        let first = glide.step(FRAME);
        let rest = glide.finish();
        assert_eq!((first.0 + rest.0, first.1 + rest.1), (-3, 120));
        assert!(glide.done());
        assert_eq!(glide.finish(), (0, 0));
    }

    #[test]
    fn a_step_belongs_to_the_place_it_was_made_over() {
        let start = CGPoint { x: 100.0, y: 100.0 };
        assert!(same_place(start, CGPoint { x: 120.0, y: 90.0 }));
        assert!(!same_place(start, CGPoint { x: 100.0, y: 150.0 }));
    }

    #[test]
    fn a_clock_that_does_not_advance_still_ends_the_glide() {
        let mut glide = Glide::default();
        glide.add(0.0, 3.0);
        assert_eq!((0..3).map(|_| glide.step(0.0).1).sum::<i64>(), 3);
        assert!(glide.done());
    }

    #[test]
    fn every_frame_of_a_glide_scrolls() {
        let mut glide = Glide::default();
        glide.add(0.0, 1.2);
        assert!(!glide.done());
        assert_eq!(glide.step(0.0), (0, 1));
        assert!(glide.done(), "less than a pixel is left");
    }

    #[test]
    fn a_pixel_event_scrolls_by_exactly_its_pixels() {
        let step = CGEvent::new_scroll_wheel_event2(None, CGScrollEventUnit::Line, 2, -3, 1, 0).unwrap();
        let before = NSEvent::eventWithCGEvent(&step).unwrap();
        assert!(is_plain_step(&before));
        let event = pixel_event(&step, (7, -18), CHANGED).unwrap();
        assert!(event.hasPreciseScrollingDeltas());
        assert!(!is_plain_step(&event), "the glide must not take its own events");
        assert_eq!((event.scrollingDeltaX(), event.scrollingDeltaY()), (7.0, -18.0));
        assert_eq!(event.locationInWindow(), before.locationInWindow());
        for (phase, expected) in
            [(BEGAN, NSEventPhase::Began), (CHANGED, NSEventPhase::Changed), (ENDED, NSEventPhase::Ended)]
        {
            assert_eq!(pixel_event(&step, (0, 1), phase).unwrap().phase(), expected);
        }
    }

    #[test]
    fn a_step_with_a_modifier_is_left_alone() {
        use objc2_core_graphics::CGEventFlags;
        for flag in
            [CGEventFlags::MaskShift, CGEventFlags::MaskControl, CGEventFlags::MaskAlternate, CGEventFlags::MaskCommand]
        {
            let step = CGEvent::new_scroll_wheel_event2(None, CGScrollEventUnit::Line, 1, -3, 0, 0).unwrap();
            CGEvent::set_flags(Some(&step), flag);
            assert!(!is_plain_step(&NSEvent::eventWithCGEvent(&step).unwrap()));
        }
    }
}
