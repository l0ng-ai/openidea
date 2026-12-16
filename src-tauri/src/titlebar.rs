//! Size the native title bar around the window buttons to match the web toolbar.
//!
//! An empty unified toolbar makes AppKit lay out and vertically centre the buttons itself, so
//! nothing moves them behind its back and they stay still during live resize. A bar lower than
//! the compact toolbar (IDEA's 30px compact header) keeps the plain title bar instead.
//!
//! In native full screen the same toolbar is drawn as an opaque strip over the web title bar, so
//! it is hidden from the moment the window starts entering full screen until it has left (#1899).
//!
//! Full screen also parks the window buttons in the title bar AppKit reveals with the menu bar.
//! Moving that title-bar view out of the window asserts in `_relinquishTitlebar`, so full screen
//! hosts a second set made by `standardWindowButton:forStyleMask:` (the buttons IntelliJ's runtime
//! uses) in the slot the page keeps, and hides the menu-bar strip (#4746).

use objc2::{
    MainThreadMarker, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyClass, AnyObject, Imp, ProtocolObject, Sel},
    sel,
};
use objc2_app_kit::{
    NSApplication, NSApplicationDidBecomeActiveNotification, NSAutoresizingMaskOptions, NSToolbar, NSView, NSWindow,
    NSWindowButton, NSWindowDidBecomeKeyNotification, NSWindowDidChangeOcclusionStateNotification,
    NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification, NSWindowDidUpdateNotification,
    NSWindowOrderingMode, NSWindowStyleMask, NSWindowTitleVisibility, NSWindowToolbarStyle,
    NSWindowWillEnterFullScreenNotification, NSWindowWillExitFullScreenNotification,
};
use objc2_foundation::{NSNotificationCenter, NSObjectProtocol, NSPoint, NSRect, NSSize, ns_string};
use std::{
    cell::Cell,
    cell::RefCell,
    collections::HashMap,
    ffi::CStr,
    rc::Rc,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::Manager;

/// The native chrome around the window buttons: the plain title bar (28pt), or an empty unified
/// compact (38pt) or unified (52pt) toolbar.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Chrome {
    Plain,
    Toolbar(NSWindowToolbarStyle),
}

/// Midpoints between the 28, 38 and 52pt bars.
const PLAIN_MAX_HEIGHT: f64 = 33.0;
const COMPACT_MAX_HEIGHT: f64 = 45.0;

/// The chrome closest to the web bar, so the buttons sit on its centre line (IDEA's 30px compact
/// header takes the plain title bar).
fn chrome_for(height: f64) -> Chrome {
    if height < PLAIN_MAX_HEIGHT {
        Chrome::Plain
    } else if height < COMPACT_MAX_HEIGHT {
        Chrome::Toolbar(NSWindowToolbarStyle::UnifiedCompact)
    } else {
        Chrome::Toolbar(NSWindowToolbarStyle::Unified)
    }
}

/// AppKit's full-screen style bit lags entry and clears before the exit animation finishes.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Desktop,
    Entering,
    Fullscreen,
    Leaving,
}

#[derive(Default)]
struct Fullscreen {
    phase: Cell<Phase>,
    wait_for_activation: Cell<bool>,
    /// Whether tao should zoom the window when it leaves full screen: whether its group was zoomed
    /// before entering.
    zoomed: Cell<bool>,
}

impl Fullscreen {
    fn will_enter(&self) {
        self.phase.set(Phase::Entering);
    }

    fn did_enter(&self) {
        self.phase.set(Phase::Fullscreen);
    }

    fn will_exit(&self) {
        self.phase.set(Phase::Leaving);
    }

    fn did_exit(&self) {
        self.phase.set(Phase::Desktop);
        self.zoomed.set(false);
    }

    fn failed(&self, active: bool) {
        match self.phase.get() {
            Phase::Entering => self.did_exit(),
            Phase::Leaving => self.did_enter(),
            _ => return,
        }
        // A failed transition while the session is locked can still reject tab moves until
        // the app becomes active, even after the delegate callback has returned.
        self.wait_for_activation.set(!active);
    }

    fn activated(&self) {
        self.wait_for_activation.set(false);
    }

    fn blocks_join(&self) -> bool {
        self.transitioning() || self.wait_for_activation.get()
    }

    // A cancelled entry can already report is_fullscreen() == false while AppKit still
    // rejects moving tabs. Only a completion notification makes the move safe.
    fn transitioning(&self) -> bool {
        matches!(self.phase.get(), Phase::Entering | Phase::Leaving)
    }

    fn toolbar_visible(&self) -> bool {
        self.phase.get() == Phase::Desktop
    }

    /// Return the buttons before the exit animation, keeping the toolbar hidden until didExit.
    fn hosts_buttons(&self) -> bool {
        matches!(self.phase.get(), Phase::Entering | Phase::Fullscreen)
    }
}

/// The system buttons hosted in the page's title-bar slot for the duration of full screen.
struct ButtonHost {
    slot: Retained<NSView>,
}

struct Observer(Retained<ProtocolObject<dyn NSObjectProtocol>>);

impl Drop for Observer {
    fn drop(&mut self) {
        let observer: &ProtocolObject<dyn NSObjectProtocol> = &self.0;
        unsafe { NSNotificationCenter::defaultCenter().removeObserver(observer.as_ref()) };
    }
}

/// `DidUpdate` on the one strip window belonging to a fullscreen window.
struct StripBinding {
    strip: Weak<NSWindow>,
    _update: Observer,
}

struct Tracked {
    window: Weak<NSWindow>,
    state: Rc<Fullscreen>,
    height: Rc<Cell<f64>>,
    buttons: Rc<RefCell<Option<ButtonHost>>>,
    strip: Rc<RefCell<Option<StripBinding>>>,
    _observers: [Observer; 8],
}

thread_local! {
    static WINDOWS: RefCell<HashMap<String, Tracked>> = RefCell::default();
}

fn sync_chrome(
    window: &NSWindow,
    state: &Rc<Fullscreen>,
    height: f64,
    buttons: &RefCell<Option<ButtonHost>>,
    strip: &RefCell<Option<StripBinding>>,
) {
    if let Some(toolbar) = window.toolbar() {
        let visible = state.toolbar_visible();
        if toolbar.isVisible() != visible {
            toolbar.setVisible(visible);
        }
    }
    if state.hosts_buttons() {
        transparent_titlebar(window);
        host_buttons(window, height, buttons);
        bind_strip(window, state, strip);
    } else {
        restore_buttons(buttons);
        release_strip(strip);
    }
}

/// Full-screen content draws under a transparent title bar, so the reparented buttons sit in the
/// page's slot instead of a separate strip.
fn transparent_titlebar(window: &NSWindow) {
    if !window.styleMask().contains(NSWindowStyleMask::FullSizeContentView) {
        let mut mask = window.styleMask();
        mask.insert(NSWindowStyleMask::FullSizeContentView);
        window.setStyleMask(mask);
    }
    window.setTitlebarAppearsTransparent(true);
    window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
}

/// Left inset AppKit uses for the button container on the desktop.
const BUTTON_X: f64 = 7.0;

/// Origin of the button container in a top-left title-bar slot. AppKit's y grows upward.
fn button_origin(parent_height: f64, titlebar_height: f64, button_height: f64) -> (f64, f64) {
    let y = parent_height - titlebar_height + (titlebar_height - button_height).max(0.0) / 2.0;
    (BUTTON_X, y)
}

fn host_buttons(window: &NSWindow, height: f64, buttons: &RefCell<Option<ButtonHost>>) {
    let Some(content) = window.contentView() else { return };
    let Some(mtm) = MainThreadMarker::new() else { return };
    if buttons.borrow().is_none() {
        let Some(slot) = fullscreen_buttons(window, mtm) else { return };
        buttons.borrow_mut().replace(ButtonHost { slot });
    }
    let host = buttons.borrow();
    let Some(host) = host.as_ref() else { return };
    let slot = &host.slot;
    let (x, y) = button_origin(content.bounds().size.height, height, slot.frame().size.height);
    slot.setFrameOrigin(NSPoint::new(x, y));
    slot.setAutoresizingMask(NSAutoresizingMaskOptions::ViewMinYMargin);
    // Above the layer-backed web view. A non-layer sibling paints behind it.
    slot.setWantsLayer(true);
    content.addSubview_positioned_relativeTo(slot, NSWindowOrderingMode::Above, None);
}

/// System buttons at the same size and spacing as the window's own, wired to that window.
/// Full screen disables miniaturize; the yellow button stays, greyed out.
fn fullscreen_buttons(window: &NSWindow, mtm: MainThreadMarker) -> Option<Retained<NSView>> {
    let kinds = [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton];
    let actions = [sel!(performClose:), sel!(performMiniaturize:), sel!(toggleFullScreen:)];
    let live = kinds.iter().map(|kind| window.standardWindowButton(*kind)).collect::<Option<Vec<_>>>()?;
    let close = live[0].frame();
    let mini = live[1].frame();
    let zoom = live[2].frame();
    let slot = NSView::initWithFrame(
        mtm.alloc(),
        NSRect::new(
            NSPoint::new(0.0, 0.0),
            NSSize::new(zoom.origin.x - close.origin.x + zoom.size.width, close.size.height),
        ),
    );
    let mut mask = window.styleMask();
    mask.insert(NSWindowStyleMask::FullScreen);
    for (index, kind) in kinds.into_iter().enumerate() {
        let button = NSWindow::standardWindowButton_forStyleMask(kind, mask, mtm)?;
        let x = [0.0, mini.origin.x - close.origin.x, zoom.origin.x - close.origin.x][index];
        let size = [close.size, mini.size, zoom.size][index];
        button.setFrame(NSRect::new(NSPoint::new(x, 0.0), size));
        unsafe {
            let _: () = msg_send![&*button, setTarget: window];
            let _: () = msg_send![&*button, setAction: Some(actions[index])];
        }
        if kind == NSWindowButton::MiniaturizeButton {
            button.setEnabled(false);
        }
        slot.addSubview(&button);
    }
    Some(slot)
}

/// AppKit's private fullscreen title-bar window. Matched exactly; the KVO subclass AppKit
/// interposes still counts, a name that merely contains this text does not.
const STRIP_CLASS: &CStr = c"NSToolbarFullScreenWindow";

fn warn_once(slot: &AtomicBool, message: &str) {
    if slot.swap(true, Ordering::Relaxed) {
        return;
    }
    tracing::warn!("{message}");
}

fn strip_class() -> Option<&'static AnyClass> {
    static MISSING: AtomicBool = AtomicBool::new(false);
    match AnyClass::get(STRIP_CLASS) {
        Some(class) => Some(class),
        None => {
            warn_once(
                &MISSING,
                "NSToolbarFullScreenWindow is not registered; the fullscreen title-bar strip is left alone",
            );
            None
        }
    }
}

fn is_strip(window: &NSWindow) -> bool {
    let Some(class) = strip_class() else { return false };
    let kind: bool = unsafe { msg_send![window, isKindOfClass: class] };
    kind
}

/// The strip sits on the top edge of the fullscreen window it belongs to. A strip on another
/// display does not overlap that window.
fn overlaps(a: NSRect, b: NSRect) -> bool {
    a.origin.x < b.origin.x + b.size.width
        && b.origin.x < a.origin.x + a.size.width
        && a.origin.y < b.origin.y + b.size.height
        && b.origin.y < a.origin.y + a.size.height
}

fn same_window(a: &NSWindow, b: &NSWindow) -> bool {
    std::ptr::from_ref(a) == std::ptr::from_ref(b)
}

/// `zoomed` of another tab of `window`'s group that is already in full screen, if any.
fn group_zoomed(window: &NSWindow) -> Option<bool> {
    WINDOWS.with(|windows| {
        windows.try_borrow().ok()?.values().find_map(|tracked| {
            let tab = tracked.window.load()?;
            (!same_window(&tab, window)
                && crate::macos::same_group(&tab, window)
                && tracked.state.phase.get() != Phase::Desktop)
                .then(|| tracked.state.zoomed.get())
        })
    })
}

/// This window's reveal strip, or nothing. Never another window's.
fn strip_for(window: &NSWindow) -> Option<Retained<NSWindow>> {
    let mtm = MainThreadMarker::new()?;
    let frame = window.frame();
    let found = NSApplication::sharedApplication(mtm)
        .windows()
        .iter()
        .find(|candidate| is_strip(candidate) && overlaps(candidate.frame(), frame));
    if found.is_none() && window.styleMask().contains(NSWindowStyleMask::FullScreen) {
        static MISSING: AtomicBool = AtomicBool::new(false);
        warn_once(
            &MISSING,
            "no NSToolbarFullScreenWindow overlaps this fullscreen window; the title-bar strip is left alone",
        );
    }
    found
}

fn conceal(strip: &NSWindow) {
    thread_local! {
        static BUSY: Cell<bool> = const { Cell::new(false) };
    }
    if strip.alphaValue() == 0.0 && strip.contentView().is_some_and(|view| view.isHidden()) {
        return;
    }
    // Setting alpha posts `DidUpdate` on this same window.
    if BUSY.with(|busy| busy.replace(true)) {
        return;
    }
    strip.setOpaque(false);
    strip.setAlphaValue(0.0);
    if let Some(content) = strip.contentView() {
        content.setHidden(true);
    }
    strip.setIgnoresMouseEvents(true);
    BUSY.with(|busy| busy.set(false));
}

fn reveal(strip: &NSWindow) {
    strip.setOpaque(true);
    strip.setAlphaValue(1.0);
    if let Some(content) = strip.contentView() {
        content.setHidden(false);
    }
    strip.setIgnoresMouseEvents(false);
}

fn bind_strip(window: &NSWindow, state: &Rc<Fullscreen>, strip: &RefCell<Option<StripBinding>>) {
    let Some(found) = strip_for(window) else { return };
    let bound = strip
        .borrow()
        .as_ref()
        .and_then(|binding| binding.strip.load())
        .is_some_and(|bound| same_window(&bound, &found));
    if !bound {
        *strip.borrow_mut() =
            Some(StripBinding { strip: Weak::new(&found), _update: watch_strip_updates(&found, state) });
    }
    conceal(&found);
}

fn release_strip(strip: &RefCell<Option<StripBinding>>) {
    if let Some(binding) = strip.borrow_mut().take()
        && let Some(strip) = binding.strip.load()
    {
        reveal(&strip);
    }
}

/// Re-hide when AppKit brings this strip back (pointer at the top of the screen).
fn watch_strip_updates(strip: &NSWindow, state: &Rc<Fullscreen>) -> Observer {
    let weak = Weak::new(strip);
    let state = state.clone();
    let block = block2::RcBlock::new(move |_| {
        if !state.hosts_buttons() {
            return;
        }
        if let Some(strip) = weak.load() {
            conceal(&strip);
        }
    });
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSWindowDidUpdateNotification),
            Some(strip),
            None,
            &block,
        )
    };
    Observer(observer)
}

fn noted_window(note: std::ptr::NonNull<objc2_foundation::NSNotification>) -> Option<Retained<NSWindow>> {
    let note = unsafe { note.as_ref() };
    note.object()?.downcast().ok()
}

fn restore_buttons(buttons: &RefCell<Option<ButtonHost>>) {
    if let Some(host) = buttons.borrow_mut().take() {
        host.slot.removeFromSuperview();
    }
}

// AppKit only reports failures to the window delegate. Forward tao's handlers first, then
// route the failure through the same per-window observer as a successful transition.
type FailureHandler = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject);
static FAILURE_HANDLERS: OnceLock<[Option<FailureHandler>; 2]> = OnceLock::new();

fn failure_notification() -> &'static objc2_foundation::NSNotificationName {
    ns_string!("OpenIDEAWindowFullScreenTransitionFailed")
}

unsafe extern "C-unwind" fn fullscreen_failed(delegate: *mut AnyObject, selector: Sel, window: *mut AnyObject) {
    let exit = selector == sel!(windowDidFailToExitFullScreen:);
    if let Some(original) = FAILURE_HANDLERS.get().and_then(|handlers| handlers[usize::from(exit)]) {
        unsafe { original(delegate, selector, window) };
    }
    tracing::debug!(exit, "fullscreen transition failed");
    unsafe {
        NSNotificationCenter::defaultCenter().postNotificationName_object(failure_notification(), window.as_ref());
    }
}

fn observe_fullscreen_failures(class: &AnyClass) {
    FAILURE_HANDLERS.get_or_init(|| {
        [sel!(windowDidFailToEnterFullScreen:), sel!(windowDidFailToExitFullScreen:)].map(|selector| unsafe {
            // Both NSWindowDelegate methods take one object and return void. class_replaceMethod
            // adds the method when tao doesn't implement it (currently the exit failure).
            let handler = std::mem::transmute::<FailureHandler, Imp>(fullscreen_failed);
            let previous = objc2::ffi::class_replaceMethod(
                (class as *const AnyClass).cast_mut(),
                selector,
                handler,
                c"v@:@".as_ptr(),
            );
            previous.map(|imp| std::mem::transmute::<Imp, FailureHandler>(imp))
        })
    });
}

fn track(window: &NSWindow, app: &tauri::AppHandle, label: &str) -> Tracked {
    if let Some(delegate) = AnyClass::get(c"TaoWindowDelegate") {
        observe_fullscreen_failures(delegate);
    }
    let state = Rc::new(Fullscreen::default());
    if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
        state.did_enter();
    }
    let height = Rc::new(Cell::new(0.0));
    let buttons = Rc::new(RefCell::new(None));
    let strip = Rc::new(RefCell::new(None));
    let observe = |name, change: fn(&Fullscreen)| {
        let activation = name == unsafe { NSApplicationDidBecomeActiveNotification };
        let entering = name == unsafe { NSWindowWillEnterFullScreenNotification };
        let label = label.to_owned();
        let weak = Weak::new(window);
        let state = state.clone();
        let height = height.clone();
        let buttons = buttons.clone();
        let strip = strip.clone();
        let app = app.clone();
        let block = block2::RcBlock::new(move |_| {
            if activation && !state.wait_for_activation.get() {
                return;
            }
            let was_blocked = state.blocks_join();
            change(&state);
            let settled = was_blocked && !state.blocks_join();
            if let Some(window) = weak.load() {
                sync_chrome(&window, &state, height.get(), &buttons, &strip);
                crate::macos::hide_tab_bar(&window);
                if entering {
                    // tao has just stored whether this tab is zoomed, to zoom it again when it
                    // leaves full screen. A hidden tab that AppKit made screen-sized when another
                    // window joined the full-screen group reads as zoomed: give it its group's
                    // value, while the frame is still screen-sized (tao drops the request once it
                    // is not). Only inside our own tab switch: when a close selects the next tab,
                    // the runtime still holds the window table the call needs.
                    let own = window.isZoomed();
                    let zoomed = group_zoomed(&window).unwrap_or(own);
                    state.zoomed.set(zoomed);
                    if own
                        && !zoomed
                        && crate::macos::selecting_tab()
                        && let Some(window) = app.get_webview_window(&label)
                    {
                        let _ = window.unmaximize();
                    }
                }
            }
            // Closing a window posts this while the runtime still holds its window table, and an
            // emit from here evaluates script in that table; send it from outside the notification.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if settled {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || crate::macos::flush_deferred_joins(&handle));
                }
                app.state::<crate::state::AppState>().sink.emit(ide_core::IdeEvent::WindowFullscreenChanged);
            });
        });
        let observer = unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(name),
                if activation { None } else { Some(window) },
                None,
                &block,
            )
        };
        Observer(observer)
    };
    let owner = Weak::new(window);
    let occlusion_state = state.clone();
    let occlusion_strip = strip.clone();
    let occlusion = block2::RcBlock::new(move |note| {
        if !occlusion_state.hosts_buttons() {
            return;
        }
        let Some(owner) = owner.load() else { return };
        let Some(candidate) = noted_window(note) else { return };
        if !is_strip(&candidate) || !overlaps(candidate.frame(), owner.frame()) {
            return;
        }
        let bound = occlusion_strip
            .borrow()
            .as_ref()
            .and_then(|binding| binding.strip.load())
            .is_some_and(|bound| same_window(&bound, &candidate));
        if !bound {
            *occlusion_strip.borrow_mut() = Some(StripBinding {
                strip: Weak::new(&candidate),
                _update: watch_strip_updates(&candidate, &occlusion_state),
            });
        }
        conceal(&candidate);
    });
    let observers = unsafe {
        [
            observe(NSWindowWillEnterFullScreenNotification, Fullscreen::will_enter),
            observe(NSWindowDidEnterFullScreenNotification, Fullscreen::did_enter),
            observe(NSWindowWillExitFullScreenNotification, Fullscreen::will_exit),
            observe(NSWindowDidExitFullScreenNotification, Fullscreen::did_exit),
            observe(failure_notification(), |state| {
                let active =
                    MainThreadMarker::new().is_some_and(|mtm| NSApplication::sharedApplication(mtm).isActive());
                state.failed(active);
            }),
            observe(NSApplicationDidBecomeActiveNotification, Fullscreen::activated),
            // A tab shown in its group: AppKit's tab bar moves to it, and it may be in full screen.
            observe(NSWindowDidBecomeKeyNotification, |_| {}),
            // The strip is another window. When one appears, the block keeps only the strip
            // that overlaps this window.
            Observer(NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(NSWindowDidChangeOcclusionStateNotification),
                None,
                None,
                &occlusion,
            )),
        ]
    };
    Tracked { window: Weak::new(window), state, height, buttons, strip, _observers: observers }
}

pub fn set_height(window: &tauri::WebviewWindow, height: f64) -> tauri::Result<()> {
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    let target = window.clone();
    window.run_on_main_thread(move || unsafe {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let Ok(native) = target.ns_window() else { return };
        let native = &*native.cast::<NSWindow>();
        let (state, buttons, strip) = WINDOWS.with_borrow_mut(|windows| {
            let tracked = windows.entry(label.clone()).or_insert_with(|| track(native, &app, &label));
            tracked.height.set(height);
            (tracked.state.clone(), tracked.buttons.clone(), tracked.strip.clone())
        });
        match chrome_for(height) {
            Chrome::Plain => {
                if native.toolbar().is_some() {
                    native.setToolbar(None);
                }
            }
            Chrome::Toolbar(style) => {
                if native.toolbar().is_none() {
                    let toolbar = NSToolbar::new(mtm);
                    // Hidden from the start in full screen, where it would paint an opaque strip.
                    toolbar.setVisible(state.toolbar_visible());
                    native.setToolbar(Some(&toolbar));
                }
                if native.toolbarStyle() != style {
                    native.setToolbarStyle(style);
                }
            }
        }
        sync_chrome(native, &state, height, &buttons, &strip);
    })
}

/// Main thread only, in the same turn as the native tab move.
pub fn fullscreen_blocks_join(label: &str) -> bool {
    WINDOWS.with_borrow(|tracked| tracked.get(label).is_some_and(|window| window.state.blocks_join()))
}

/// For each of `windows`: whether it is in native full screen or on its way in or out, and whether
/// it is leaving (from `willExit` to `didExit`).
pub fn fullscreen_states(windows: &[tauri::WebviewWindow]) -> tauri::Result<Vec<(bool, bool)>> {
    let Some(first) = windows.first() else { return Ok(Vec::new()) };
    let labels: Vec<String> = windows.iter().map(|w| w.label().to_owned()).collect();
    let check = move || {
        WINDOWS.with_borrow(|tracked| {
            let state = |l: &String| {
                tracked.get(l).map(|t| {
                    let phase = t.state.phase.get();
                    (phase != Phase::Desktop, phase == Phase::Leaving)
                })
            };
            labels.iter().map(|l| state(l).unwrap_or_default()).collect()
        })
    };
    if MainThreadMarker::new().is_some() {
        return Ok(check());
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    first.run_on_main_thread(move || {
        let _ = tx.send(check());
    })?;
    rx.recv().map_err(|_| tauri::Error::FailedToReceiveMessage)
}

/// Stops tracking a destroyed window, which removes its notification observers.
pub fn forget(window: &tauri::Window) {
    let label = window.label().to_owned();
    let forget = move || {
        WINDOWS.with_borrow_mut(|windows| windows.remove(&label));
    };
    if MainThreadMarker::new().is_some() {
        forget();
    } else {
        let _ = window.run_on_main_thread(forget);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Copy, Debug)]
    enum Step {
        WillEnter,
        DidExit,
    }

    #[test]
    fn zoomed_lasts_until_the_window_is_back_on_the_desktop() {
        let state = Fullscreen::default();
        state.will_enter();
        state.zoomed.set(true);
        state.did_enter();
        assert!(state.zoomed.get());
        state.did_exit();
        assert!(!state.zoomed.get(), "the next stay in full screen starts from its own frame");
        state.will_enter();
        state.zoomed.set(true);
        state.failed(true);
        assert!(!state.zoomed.get(), "an entry that failed leaves nothing for the group");
    }

    /// Visibility after each step, starting from a window on the desktop.
    #[test]
    fn toolbar_follows_native_full_screen() {
        use Step::*;
        let cases: &[(&[Step], &[bool])] = &[
            (&[], &[]),
            (&[WillEnter], &[false]),
            (&[WillEnter, DidExit], &[false, true]),
            // `set_height` between the two notifications must not bring the toolbar back.
            (&[WillEnter, WillEnter], &[false, false]),
            // A second exit, as a group member leaving after its host did, changes nothing.
            (&[WillEnter, DidExit, DidExit], &[false, true, true]),
            (&[DidExit], &[true]),
            (&[WillEnter, DidExit, WillEnter], &[false, true, false]),
        ];
        for (steps, expected) in cases {
            let state = Fullscreen::default();
            assert!(state.toolbar_visible(), "a new window is on the desktop");
            let seen: Vec<bool> = steps
                .iter()
                .map(|step| {
                    match step {
                        WillEnter => state.will_enter(),
                        DidExit => state.did_exit(),
                    }
                    state.toolbar_visible()
                })
                .collect();
            assert_eq!(&seen, expected, "{steps:?}");
        }
    }

    #[test]
    fn chrome_is_the_closest_to_the_web_bar_height() {
        use NSWindowToolbarStyle as Style;
        for (height, expected) in [
            (28.0, Chrome::Plain),
            (30.0, Chrome::Plain),
            (32.0, Chrome::Plain),
            (32.9, Chrome::Plain),
            (33.0, Chrome::Toolbar(Style::UnifiedCompact)),
            (38.0, Chrome::Toolbar(Style::UnifiedCompact)),
            (40.0, Chrome::Toolbar(Style::UnifiedCompact)),
            (44.9, Chrome::Toolbar(Style::UnifiedCompact)),
            (45.0, Chrome::Toolbar(Style::Unified)),
            (52.0, Chrome::Toolbar(Style::Unified)),
            (120.0, Chrome::Toolbar(Style::Unified)),
        ] {
            assert_eq!(chrome_for(height), expected, "{height}");
        }
    }

    #[test]
    fn tab_moves_wait_for_both_directions_of_a_fullscreen_transition() {
        let state = Fullscreen::default();
        assert!(!state.transitioning());
        state.will_enter();
        assert!(state.transitioning());
        state.did_enter();
        assert!(!state.transitioning());
        assert!(state.hosts_buttons());
        state.will_exit();
        assert!(state.transitioning());
        state.did_exit();
        assert!(!state.transitioning());
    }

    #[test]
    fn failure_delegate_forwards_to_tao_and_releases_the_deferred_join() {
        use crate::macos::DeferredJoins;
        use ide_workspace::window_groups::WindowGroups;
        use objc2::runtime::ClassBuilder;

        static FORWARDED: AtomicBool = AtomicBool::new(false);
        unsafe extern "C-unwind" fn original(_: *mut AnyObject, _: Sel, _: *mut AnyObject) {
            FORWARDED.store(true, Ordering::Relaxed);
        }

        let base = AnyClass::get(c"NSObject").unwrap();
        let mut builder = ClassBuilder::new(c"OpenIdeaFailureTestDelegate", base).unwrap();
        unsafe {
            builder.add_method(sel!(windowDidFailToEnterFullScreen:), original as FailureHandler);
        }
        let class = builder.register();
        observe_fullscreen_failures(class);
        observe_fullscreen_failures(class);
        let delegate: Retained<AnyObject> = unsafe { msg_send![class, new] };
        let window: Retained<AnyObject> = unsafe { msg_send![base, new] };
        let state = Rc::new(Fullscreen::default());
        let observed = state.clone();
        let block = block2::RcBlock::new(move |_| observed.failed(true));
        let _observer = Observer(unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(failure_notification()),
                Some(&window),
                None,
                &block,
            )
        });
        let mut groups = WindowGroups::default();
        groups.join("a", "b").unwrap();
        let mut queue = DeferredJoins::default();
        let blocked = |label: &str| label == "a" && state.blocks_join();
        state.will_enter();
        assert!(queue.defer("a", ["a", "b"].into_iter(), blocked));
        assert!(queue.take_ready(&groups, blocked).is_empty());
        unsafe {
            let _: () = msg_send![&*delegate, windowDidFailToEnterFullScreen: &*window];
        }
        assert!(FORWARDED.load(Ordering::Relaxed));
        assert!(state.toolbar_visible());
        assert_eq!(queue.take_ready(&groups, blocked).len(), 1);

        state.did_enter();
        state.will_exit();
        assert!(queue.defer("a", ["a", "b"].into_iter(), blocked));
        unsafe {
            let _: () = msg_send![&*delegate, windowDidFailToExitFullScreen: &*window];
        }
        assert!(state.hosts_buttons());
        assert_eq!(queue.take_ready(&groups, blocked).len(), 1);
        assert!(queue.take_ready(&groups, blocked).is_empty());
    }

    #[test]
    fn a_background_failure_waits_for_activation_before_moving_tabs() {
        let state = Fullscreen::default();
        state.will_enter();
        state.failed(false);
        assert!(state.toolbar_visible());
        assert!(state.blocks_join());
        state.activated();
        assert!(!state.blocks_join());
    }

    #[test]
    fn leaving_full_screen_returns_the_buttons_before_the_toolbar() {
        let state = Fullscreen::default();
        state.will_enter();
        assert!(state.hosts_buttons());
        assert!(!state.toolbar_visible());
        state.will_exit();
        assert!(!state.hosts_buttons());
        assert!(!state.toolbar_visible());
        state.did_exit();
        assert!(!state.hosts_buttons());
        assert!(state.toolbar_visible());
    }

    #[test]
    fn button_container_sits_in_the_title_bar_slot() {
        let (x, y) = button_origin(900.0, 40.0, 16.0);
        assert_eq!((x, y), (7.0, 872.0));
        let (_, short) = button_origin(900.0, 30.0, 40.0);
        assert_eq!(short, 870.0);
    }

    #[test]
    fn a_strip_on_another_display_is_not_this_windows() {
        let window = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1920.0, 1080.0));
        let own = NSRect::new(NSPoint::new(0.0, 1048.0), NSSize::new(1920.0, 32.0));
        let other = NSRect::new(NSPoint::new(-1080.0, 1888.0), NSSize::new(1080.0, 32.0));
        assert!(overlaps(own, window));
        assert!(!overlaps(other, window));
    }
}
