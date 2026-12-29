#import "ordered-input.h"
#import "navigation.h"
#import "source-transition.h"

typedef NS_ENUM(NSUInteger, OIReleaseMode) {
    OIDiscard, OIDeliver, OIAdvance, OIKeepCommand
};

// Locally ordered original events. No global monitors, text logging or synthesis.
@implementation OIInputGate {
    __weak NSView *editor;
    void (^navigationStarted)(NSUInteger);
    __weak NSResponder *responder;
    NSMutableArray<NSEvent *> *pending;
    NSEvent *navigationEvent;
    NSUInteger generation;
    BOOL dispatching;
    NSString *initialSource;
    NSString *selectedSource;
    NSString *notifiedSource;
    __weak NSTextInputContext *origin;
    NSTimeInterval deadline;
}
@synthesize editor = editor;

- (instancetype)initWithNavigation:(void (^)(NSUInteger))begin {
    if ((self = [super init])) navigationStarted = [begin copy];
    return self;
}

- (BOOL)ownsEditor {
    NSWindow *window = editor.window;
    NSResponder *r = window.firstResponder;
    return NSApp.active && window && window == NSApp.keyWindow && r &&
        [r isKindOfClass:NSView.class] &&
        [(NSView *)r isDescendantOf:editor] && (!initialSource || r == responder);
}

- (void)releasePending:(OIReleaseMode)mode {
    if (!pending && !initialSource) return;
    NSArray *batch = navigationEvent ? [@[navigationEvent] arrayByAddingObjectsFromArray:pending] : pending;
    BOOL valid = mode != OIDiscard && self.ownsEditor;
    navigationEvent = nil;
    pending = nil;
    if (mode != OIKeepCommand || !valid) {
        origin = nil;
        initialSource = selectedSource = notifiedSource = nil;
        generation++;
    }
    if (!valid) return;
    for (NSEvent *key in batch) {
        if (!self.ownsEditor || key.window != editor.window || responder != editor.window.firstResponder) break;
        // Only normal completion may start another navigation. Cancellation
        // and expiry drain the original events without opening another wait.
        if (mode == OIAdvance && ![self filter:key]) continue;
        dispatching = YES;
        [NSApp sendEvent:key];
        dispatching = NO;
    }
}

- (void)finish:(BOOL)deliver {
    [self releasePending:deliver ? OIDeliver : OIDiscard];
}

- (BOOL)initialSourceIsCurrent {
    NSTextInputContext *live = NSTextInputContext.currentInputContext;
    return live && live == origin && !live.client.hasMarkedText &&
        [initialSource isEqualToString:live.selectedKeyboardInputSource];
}

- (void)expire:(NSUInteger)navigation {
    if (navigation != generation || !pending) return;
    // Bound key delivery, not an already acknowledged navigation's command.
    // A late command may still switch the same editor, but never replay keys.
    BOOL keep = !navigationEvent && self.ownsEditor && !selectedSource && self.initialSourceIsCurrent;
    // A queued move can land in the same context (no new plugin event).
    // The semantic observer retires this generation if the destination changes.
    [self releasePending:keep ? OIKeepCommand : OIDeliver];
}

- (void)completeIfReady:(NSUInteger)navigation {
    if (!pending || !self.ownsEditor) return;
    NSTextInputContext *live = NSTextInputContext.currentInputContext;
    if (OIConfirmedSource(navigation, generation, live && live == origin,
                          NSProcessInfo.processInfo.systemUptime, deadline,
                          initialSource, selectedSource, notifiedSource,
                          live.selectedKeyboardInputSource)) [self releasePending:OIAdvance];
}

- (void)changed {
    if (!initialSource || !self.ownsEditor) return;
    NSTextInputContext *observed = NSTextInputContext.currentInputContext;
    NSString *source = [observed.selectedKeyboardInputSource copy];
    NSUInteger navigation = generation;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (navigation != self->generation || !self->initialSource) return;
        if (!self->selectedSource) {
            if (observed != self->origin || ![self->initialSource isEqualToString:source]) [self finish:YES];
            return;
        }
        if (observed != self->origin) return;
        self->notifiedSource = source;
        [self completeIfReady:navigation];
    });
}

- (NSEvent *)filter:(NSEvent *)event {
    if (dispatching || !editor) return event;
    if (!self.ownsEditor || editor.window != event.window) {
        [self finish:NO];
        return event;
    }
    if (event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeRightMouseDown) {
        [self finish:YES];
        return event;
    }
    BOOL down = event.type == NSEventTypeKeyDown;
    if (event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption)) {
        [self finish:YES];
        return event;
    }
    if (event.keyCode >= 123 && event.keyCode <= 126) {
        // Serialize caret moves. A later arrow must not cancel the only
        // plugin command for a transition shared by both destinations.
        BOOL plain = !down || OIPlainNavigation(event.keyCode, event.modifierFlags, event.isARepeat, NO);
        if (pending && pending.count < 32 && plain) {
            [pending addObject:event];
            return nil;
        }
        if (!down) {
            if (pending) [self finish:YES];
            return event;
        }
        [self finish:YES];
        NSTextInputContext *context = NSTextInputContext.currentInputContext;
        if (!plain || !context || context.client.hasMarkedText) return event;
        NSString *initial = [context.selectedKeyboardInputSource copy];
        if (!navigationStarted || !initial) return event;
        // Count time already spent queued behind an earlier move.
        deadline = event.timestamp + 0.180;
        NSTimeInterval remaining = deadline - NSProcessInfo.processInfo.systemUptime;
        if (remaining <= 0) return event;
        initialSource = initial;
        origin = context;
        responder = event.window.firstResponder;
        pending = [NSMutableArray array];
        navigationEvent = event;
        NSUInteger current = ++generation;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(remaining * NSEC_PER_SEC)),dispatch_get_main_queue(),^{
            [self expire:current];
        });
        navigationStarted(current);
        return nil;
    }
    // An edit following buffered text belongs to that same input sequence.
    // A lone edit (even after an arrow key-up) should still run immediately.
    BOOL edit = event.keyCode == 48 || event.keyCode == 36 || event.keyCode == 51 || event.keyCode == 76;
    if (edit && pending.count < 32) {
        for (NSEvent *key in pending) {
            if (key.type == NSEventTypeKeyDown && (key.keyCode < 123 || key.keyCode > 126)) {
                [pending addObject:event];
                return nil;
            }
        }
    }
    if ((event.modifierFlags & NSEventModifierFlagFunction) || event.keyCode == 53 ||
        edit || pending.count >= 32) {
        [self finish:YES];
        return event;
    }
    if (!pending || (!down && !pending.count)) return event;
    [pending addObject:event];
    return nil;
}

- (void)armEditor:(NSView *)view {
    // WebKit can register before AppKit picks the first responder. Check
    // ownership when handling input, and never displace a foreground owner.
    if (editor == view) return;
    if (editor.window && editor.window == NSApp.keyWindow && view.window != editor.window) return;
    [self finish:NO];
    editor = view;
}

- (void)disarmEditor:(NSView *)view deliver:(BOOL)deliver {
    if (editor != view) return;
    [self finish:deliver];
    editor = nil;
}

- (void)preparedNavigation:(NSUInteger)navigation inEditor:(NSView *)view {
    if (!navigationEvent || !pending || navigation != generation || editor != view || !self.ownsEditor) return;
    if (NSProcessInfo.processInfo.systemUptime >= deadline) {
        [self finish:YES];
        return;
    }
    NSEvent *arrow = navigationEvent;
    navigationEvent = nil;
    dispatching = YES;
    [NSApp sendEvent:arrow];
    dispatching = NO;
}

- (BOOL)canExecuteNavigation:(NSUInteger)navigation inEditor:(NSView *)view {
    if (navigation != generation || editor != view || !initialSource || navigationEvent || !self.ownsEditor) return NO;
    if (pending && NSProcessInfo.processInfo.systemUptime >= deadline) [self expire:navigation];
    return navigation == generation && self.ownsEditor && self.initialSourceIsCurrent;
}

- (void)selectedSource:(NSString *)source navigation:(NSUInteger)navigation inEditor:(NSView *)view {
    if (navigation != generation || editor != view || !initialSource || navigationEvent || !self.ownsEditor) return;
    if (!pending) {
        [self finish:YES];
        return;
    }
    selectedSource = [source copy];
    [self completeIfReady:navigation];
}

- (void)unchangedInEditor:(NSView *)view navigation:(NSUInteger)navigation {
    if (navigation == generation && editor == view && initialSource && !navigationEvent) {
        [self releasePending:OIAdvance];
    }
}

- (void)start {
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserverForName:NSWindowDidResignKeyNotification object:nil queue:nil usingBlock:^(NSNotification *n){
        // Cancel the old batch even when WebKit never emits a DOM blur.
        // Only an explicit disarm revokes the editor registration.
        if (n.object == self->editor.window) [self finish:NO];
    }];
    [center addObserverForName:NSTextInputContextKeyboardSelectionDidChangeNotification object:nil queue:NSOperationQueue.mainQueue
        usingBlock:^(NSNotification *n){ (void)n; [self changed]; }];
    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown|NSEventMaskKeyUp|NSEventMaskLeftMouseDown|NSEventMaskRightMouseDown
        handler:^NSEvent *(NSEvent *e){ return [self filter:e]; }];
}
@end
