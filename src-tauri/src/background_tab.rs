//! AppKit side of a background tab's detached web view; no tauri types, so a test can include it.
use objc2::{
    Message,
    rc::Retained,
    runtime::{AnyClass, ProtocolObject},
};
use objc2_app_kit::{
    NSView, NSWindow, NSWindowDidBecomeKeyNotification, NSWindowDidChangeOcclusionStateNotification,
    NSWindowOcclusionState, NSWindowOrderingMode,
};
use objc2_foundation::{NSNotificationCenter, NSObjectProtocol};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Return {
    Key,
    Visible,
}

pub fn web_view(native: &NSWindow) -> Option<Retained<NSView>> {
    let class = AnyClass::get(c"WKWebView")?;
    native.contentView()?.subviews().iter().find(|v| v.isKindOfClass(class))
}

/// At the bottom so the title bar views stay above it.
pub fn put_back(native: &NSWindow, view: &NSView) {
    let Some(content) = native.contentView() else { return };
    view.setFrame(content.bounds());
    content.addSubview_positioned_relativeTo(view, NSWindowOrderingMode::Below, None);
    native.makeFirstResponder(Some(view));
}

/// Calls `f` when the window becomes key, or visible (AppKit can bring a window back by itself,
/// e.g. when a tab it closes next to leaves the group). The observers have no queue, so `f` runs
/// synchronously inside the post. For the key notification that is inside `makeKeyWindow`, before the
/// window's first display; occlusion arrives when the window is already on screen.
pub fn on_return(
    native: &NSWindow,
    f: impl Fn(Return) + 'static,
) -> Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>> {
    let f = std::rc::Rc::new(f);
    let center = NSNotificationCenter::defaultCenter();
    let key = {
        let f = f.clone();
        let block = block2::RcBlock::new(move |_| f(Return::Key));
        unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWindowDidBecomeKeyNotification),
                Some(native),
                None,
                &block,
            )
        }
    };
    let visible = {
        let window: Retained<NSWindow> = native.retain();
        let block = block2::RcBlock::new(move |_| {
            if window.occlusionState().contains(NSWindowOcclusionState::Visible) {
                f(Return::Visible);
            }
        });
        unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWindowDidChangeOcclusionStateNotification),
                Some(native),
                None,
                &block,
            )
        }
    };
    vec![key, visible]
}
