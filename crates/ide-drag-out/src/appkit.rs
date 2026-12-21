//! macOS: AppKit dragging sessions for local file URLs and remote file promises (`NSFilePromiseProvider`).

use super::{Outcome, PromiseItem, PromiseWriter};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSApplication, NSDragOperation, NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent,
    NSEventModifierFlags, NSEventType, NSFilePromiseProvider, NSFilePromiseProviderDelegate, NSPasteboardItem,
    NSPasteboardTypeFileURL, NSView, NSWindow, NSWorkspace,
};
use objc2_foundation::{
    NSArray, NSDictionary, NSError, NSLocalizedDescriptionKey, NSObject, NSObjectProtocol, NSOperationQueue,
    NSPOSIXErrorDomain, NSPoint, NSRect, NSSize, NSString, NSURL,
};
use objc2_uniform_type_identifiers::{UTType, UTTypeData, UTTypeFolder};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::cell::Cell;
use std::io;
use std::path::{Path, PathBuf};

/// The size of each file's icon under the pointer, in points.
const ICON_SIZE: f64 = 32.0;

struct DragContext {
    mtm: MainThreadMarker,
    window: Retained<NSWindow>,
    content: Retained<NSView>,
    pointer: NSPoint,
    frame: NSRect,
}

fn main_thread() -> io::Result<MainThreadMarker> {
    MainThreadMarker::new().ok_or_else(|| io::Error::other("a drag runs on the main thread"))
}

fn ns_window<W: HasWindowHandle>(window: &W) -> io::Result<Retained<NSWindow>> {
    let RawWindowHandle::AppKit(handle) =
        window.window_handle().map_err(|error| io::Error::other(error.to_string()))?.as_raw()
    else {
        return Err(io::Error::other("not an AppKit window"));
    };
    // SAFETY: the handle names this window's view, alive while `window` is borrowed.
    let view = unsafe { handle.ns_view.cast::<NSView>().as_ref() };
    view.window().ok_or_else(|| io::Error::other("the view has no window"))
}

pub fn pointer_over_other_window<W: HasWindowHandle>(window: &W) -> io::Result<bool> {
    let mtm = main_thread()?;
    let no_window_excluded = 0;
    let front =
        NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(NSEvent::mouseLocation(), no_window_excluded, mtm);
    Ok(front != ns_window(window)?.windowNumber())
}

fn drag_context<W: HasWindowHandle>(window: &W) -> io::Result<DragContext> {
    let mtm = main_thread()?;
    let window = ns_window(window)?;
    let content = window.contentView().ok_or_else(|| io::Error::other("the window has no content view"))?;
    // In window coordinates, which are the content view's.
    let pointer = window.mouseLocationOutsideOfEventStream();
    let frame = NSRect::new(
        NSPoint::new(pointer.x - ICON_SIZE / 2.0, pointer.y - ICON_SIZE / 2.0),
        NSSize::new(ICON_SIZE, ICON_SIZE),
    );
    Ok(DragContext { mtm, window, content, pointer, frame })
}

fn begin_session(ctx: &DragContext, items: Vec<Retained<NSDraggingItem>>, done: Done) -> io::Result<()> {
    // The session starts from a drag event at the pointer: the web view's own mouse events
    // went to WebKit, and the current event may be a later one.
    let timestamp = NSApplication::sharedApplication(ctx.mtm).currentEvent().map_or(0.0, |event| event.timestamp());
    let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        NSEventType::LeftMouseDragged,
        ctx.pointer,
        NSEventModifierFlags::empty(),
        timestamp,
        ctx.window.windowNumber(),
        None,
        0,
        1,
        1.0,
    )
    .ok_or_else(|| io::Error::other("cannot make the drag event"))?;
    let source = DragSource::new(done, ctx.mtm);
    ctx.content.beginDraggingSessionWithItems_event_source(
        &NSArray::from_retained_slice(&items),
        &event,
        ProtocolObject::from_ref(&*source),
    );
    Ok(())
}

/// Starts dragging `paths` (see [`super::local_paths`]) from `window`, each shown with its
/// Finder icon; `done` runs on the main thread when the drag ends.
pub fn start<W: HasWindowHandle>(
    window: &W,
    paths: Vec<PathBuf>,
    done: impl FnOnce(Outcome) + 'static,
) -> io::Result<()> {
    let ctx = drag_context(window)?;
    let workspace = NSWorkspace::sharedWorkspace();
    let mut items = Vec::with_capacity(paths.len());
    for path in &paths {
        let path = NSString::from_str(&path.to_string_lossy());
        let url = NSURL::fileURLWithPath(&path)
            .absoluteString()
            .ok_or_else(|| io::Error::other(format!("not a file URL: {path}")))?;
        let item = NSPasteboardItem::new();
        if !item.setString_forType(&url, unsafe { NSPasteboardTypeFileURL }) {
            return Err(io::Error::other(format!("cannot put {path} on the pasteboard")));
        }
        let drag_item =
            NSDraggingItem::initWithPasteboardWriter(NSDraggingItem::alloc(), ProtocolObject::from_ref(&*item));
        let icon = workspace.iconForFile(&path);
        unsafe { drag_item.setDraggingFrame_contents(ctx.frame, Some(&icon)) };
        items.push(drag_item);
    }
    begin_session(&ctx, items, Box::new(done))
}

/// Starts dragging promised remote files/folders from `window` using `NSFilePromiseProvider`.
/// `done` runs on the main thread when the drag gesture finishes; `writer` runs off the main
/// thread on a dedicated `NSOperationQueue` when the receiving app accepts the drop.
pub fn start_promised<W: HasWindowHandle>(
    window: &W,
    items: Vec<PromiseItem>,
    writer: PromiseWriter,
    done: impl FnOnce(Outcome) + 'static,
) -> io::Result<()> {
    let items = super::validate_promise_items(items)?;
    let ctx = drag_context(window)?;
    let workspace = NSWorkspace::sharedWorkspace();
    let queue = NSOperationQueue::new();
    queue.setMaxConcurrentOperationCount(2);
    let delegate = PromiseDelegate::new(items.clone(), writer, queue);

    let mut drag_items = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let (file_type, icon) = with_content_type(item, |ut| (ut.identifier(), workspace.iconForContentType(ut)));
        let provider = NSFilePromiseProvider::initWithFileType_delegate(
            NSFilePromiseProvider::alloc(),
            &file_type,
            ProtocolObject::from_ref(&*delegate),
        );
        // `NSFilePromiseProvider.delegate` is weak, while `userInfo` is strongly retained until
        // AppKit finishes or cancels every file promise (after `draggingSession:endedAtPoint:`).
        let user_info = PromiseUserInfo::new(index, delegate.clone());
        unsafe { provider.setUserInfo(Some(user_info.as_ref())) };
        let drag_item =
            NSDraggingItem::initWithPasteboardWriter(NSDraggingItem::alloc(), ProtocolObject::from_ref(&*provider));
        unsafe { drag_item.setDraggingFrame_contents(ctx.frame, Some(&icon)) };
        drag_items.push(drag_item);
    }
    begin_session(&ctx, drag_items, Box::new(done))
}

fn with_content_type<R>(item: &PromiseItem, f: impl FnOnce(&UTType) -> R) -> R {
    if item.is_dir {
        return f(unsafe { UTTypeFolder });
    }
    if let Some(ext) = Path::new(&item.name).extension().and_then(|e| e.to_str())
        && !ext.is_empty()
        && let Some(ut) = UTType::typeWithFilenameExtension(&NSString::from_str(ext))
    {
        return f(&ut);
    }
    f(unsafe { UTTypeData })
}

fn promise_index(provider: &NSFilePromiseProvider) -> Option<usize> {
    let info = provider.userInfo()?;
    let info = info.downcast_ref::<PromiseUserInfo>()?;
    Some(info.ivars().index)
}

fn ns_error(error: &io::Error) -> Retained<NSError> {
    let message = NSString::from_str(&error.to_string());
    let keys = [unsafe { NSLocalizedDescriptionKey }];
    let vals: [&AnyObject; 1] = [message.as_ref()];
    let info = NSDictionary::from_slices(&keys, &vals);
    let code = error.raw_os_error().unwrap_or(1) as isize;
    unsafe { NSError::errorWithDomain_code_userInfo(NSPOSIXErrorDomain, code, Some(&info)) }
}

type Done = Box<dyn FnOnce(Outcome)>;

struct Ivars {
    done: Cell<Option<Done>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "OpenIdeaDragOutSource"]
    #[ivars = Ivars]
    struct DragSource;

    unsafe impl NSObjectProtocol for DragSource {}

    unsafe impl NSDraggingSource for DragSource {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        fn operation_mask(&self, session: &NSDraggingSession, _context: NSDraggingContext) -> NSDragOperation {
            session.setAnimatesToStartingPositionsOnCancelOrFail(true);
            NSDragOperation::Copy
        }

        #[unsafe(method(draggingSession:endedAtPoint:operation:))]
        fn ended(&self, _session: &NSDraggingSession, _point: NSPoint, operation: NSDragOperation) {
            if let Some(done) = self.ivars().done.take() {
                done(if operation == NSDragOperation::None { Outcome::Cancelled } else { Outcome::Dropped });
            }
        }
    }
);

impl DragSource {
    fn new(done: Done, mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(Ivars { done: Cell::new(Some(done)) });
        unsafe { msg_send![super(this), init] }
    }
}

struct PromiseDelegateIvars {
    items: Vec<PromiseItem>,
    writer: PromiseWriter,
    queue: Retained<NSOperationQueue>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = AnyThread]
    #[name = "OpenIdeaFilePromiseDelegate"]
    #[ivars = PromiseDelegateIvars]
    struct PromiseDelegate;

    unsafe impl NSObjectProtocol for PromiseDelegate {}

    unsafe impl NSFilePromiseProviderDelegate for PromiseDelegate {
        #[unsafe(method_id(filePromiseProvider:fileNameForType:))]
        fn file_name(&self, provider: &NSFilePromiseProvider, _file_type: &NSString) -> Retained<NSString> {
            let name = promise_index(provider)
                .and_then(|index| self.ivars().items.get(index))
                .map_or("file", |item| item.name.as_str());
            NSString::from_str(name)
        }

        #[unsafe(method_id(operationQueueForFilePromiseProvider:))]
        fn operation_queue(&self, _provider: &NSFilePromiseProvider) -> Retained<NSOperationQueue> {
            self.ivars().queue.clone()
        }

        #[unsafe(method(filePromiseProvider:writePromiseToURL:completionHandler:))]
        fn write_promise(
            &self,
            provider: &NSFilePromiseProvider,
            url: &NSURL,
            completion_handler: &block2::DynBlock<dyn Fn(*mut NSError)>,
        ) {
            let result = match (promise_index(provider), url.path()) {
                (Some(index), Some(path)) => (self.ivars().writer)(index, PathBuf::from(path.to_string())),
                (None, _) => Err(io::Error::new(io::ErrorKind::InvalidInput, "unknown file promise item")),
                (_, None) => Err(io::Error::new(io::ErrorKind::InvalidInput, "destination URL has no file path")),
            };
            match result {
                Ok(()) => completion_handler.call((std::ptr::null_mut(),)),
                Err(error) => {
                    let ns_err = ns_error(&error);
                    completion_handler.call((Retained::as_ptr(&ns_err) as *mut NSError,));
                }
            }
        }
    }
);

impl PromiseDelegate {
    fn new(items: Vec<PromiseItem>, writer: PromiseWriter, queue: Retained<NSOperationQueue>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(PromiseDelegateIvars { items, writer, queue });
        unsafe { msg_send![super(this), init] }
    }
}

struct PromiseUserInfoIvars {
    index: usize,
    _delegate: Retained<PromiseDelegate>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = AnyThread]
    #[name = "OpenIdeaFilePromiseUserInfo"]
    #[ivars = PromiseUserInfoIvars]
    struct PromiseUserInfo;

    unsafe impl NSObjectProtocol for PromiseUserInfo {}
);

impl PromiseUserInfo {
    fn new(index: usize, delegate: Retained<PromiseDelegate>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(PromiseUserInfoIvars { index, _delegate: delegate });
        unsafe { msg_send![super(this), init] }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_uti_for_folders_and_known_extensions() {
        let folder = with_content_type(&PromiseItem { name: "src".into(), is_dir: true }, |ut| ut.identifier());
        assert_eq!(folder.to_string(), "public.folder");
        let text = with_content_type(&PromiseItem { name: "notes.txt".into(), is_dir: false }, |ut| ut.identifier());
        assert_eq!(text.to_string(), "public.plain-text");
        let fallback = with_content_type(&PromiseItem { name: "Makefile".into(), is_dir: false }, |ut| ut.identifier());
        assert_eq!(fallback.to_string(), "public.data");
    }
}
