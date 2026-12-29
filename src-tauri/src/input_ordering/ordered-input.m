#import "ordered-input.h"
#import "navigation.h"
#import "source-transition.h"

// Locally ordered original events. No global monitors, text logging or synthesis.
@implementation OIInputGate {
    __weak NSView *editor;
    void (^navigationStarted)(NSUInteger, NSEvent *);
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
- (instancetype)initWithNavigation:(void (^)(NSUInteger, NSEvent *))begin {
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

- (void)releasePending:(BOOL)deliver preserveNavigation:(BOOL)preserve {
    if (!pending && !initialSource) return;
    NSArray *batch = navigationEvent ? [@[navigationEvent] arrayByAddingObjectsFromArray:pending] : pending;
    BOOL valid = deliver && self.ownsEditor;
    navigationEvent = nil;
    pending = nil;
    if (!preserve || !valid) {
        origin = nil;
        initialSource = selectedSource = notifiedSource = nil;
        generation++;
    }
    if (!valid) return;
    dispatching = YES;
    for (NSEvent *key in batch) {
        if (!self.ownsEditor || key.window != editor.window || responder != editor.window.firstResponder) break;
        [NSApp sendEvent:key];
    }
    dispatching = NO;
}

- (void)finish:(BOOL)deliver {
    [self releasePending:deliver preserveNavigation:NO];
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
    BOOL keep = !navigationEvent && !selectedSource && self.ownsEditor && self.initialSourceIsCurrent;
    [self releasePending:YES preserveNavigation:keep];
}

- (void)completeIfReady:(NSUInteger)navigation {
    if (!pending || !self.ownsEditor) return;
    NSTextInputContext *live = NSTextInputContext.currentInputContext;
    if (OIConfirmedSource(navigation, generation, live && live == origin,
                          NSProcessInfo.processInfo.systemUptime, deadline,
                          initialSource, selectedSource, notifiedSource,
                          live.selectedKeyboardInputSource)) [self finish:YES];
}

- (void)changed {
    if (!initialSource || !self.ownsEditor) return;
    NSTextInputContext *observed = NSTextInputContext.currentInputContext;
    NSString *source = [observed.selectedKeyboardInputSource copy];
    NSUInteger navigation = generation;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (navigation != self->generation || !self->initialSource) return;
        if (!self->pending) {
            if (observed != self->origin || ![self->initialSource isEqualToString:source]) [self finish:NO];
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
        if (!down) {
            // A held arrow-down must never be overtaken by its key-up.
            if (navigationEvent && pending && pending.count < 32) {
                [pending addObject:event];
                return nil;
            }
            if (navigationEvent) [self finish:YES];
            return event;
        }
        [self finish:YES];
        NSTextInputContext *context = NSTextInputContext.currentInputContext;
        if (!context || !OIPlainNavigation(event.keyCode, event.modifierFlags, event.isARepeat, context.client.hasMarkedText)) return event;
        NSString *initial = [context.selectedKeyboardInputSource copy];
        if (!navigationStarted || !initial) return event;
        initialSource = initial;
        origin = context;
        deadline = NSProcessInfo.processInfo.systemUptime + 0.180;
        responder = event.window.firstResponder;
        pending = [NSMutableArray array];
        navigationEvent = event;
        NSUInteger current = ++generation;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,180*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            [self expire:current];
        });
        navigationStarted(current, event);
        return nil;
    }
    // Shortcuts, editing commands and function keys must not overtake typing.
    if ((event.modifierFlags & NSEventModifierFlagFunction) || event.keyCode == 53 ||
        event.keyCode == 48 || event.keyCode == 36 || event.keyCode == 51 || pending.count >= 32) {
        [self finish:YES];
        return event;
    }
    if (!pending || (!down && !pending.count)) return event;
    [pending addObject:event];
    return nil;
}

- (void)armEditor:(NSView *)view {
    if (editor != view) [self finish:NO];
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

- (BOOL)isPreparedNavigation:(NSUInteger)navigation inEditor:(NSView *)view {
    return pending && !navigationEvent && navigation == generation && editor == view && self.ownsEditor &&
        NSProcessInfo.processInfo.systemUptime < deadline;
}

- (BOOL)canExecuteNavigation:(NSUInteger)navigation inEditor:(NSView *)view {
    if (navigation != generation || editor != view || !initialSource || navigationEvent || !self.ownsEditor) return NO;
    if (pending && NSProcessInfo.processInfo.systemUptime >= deadline) [self expire:navigation];
    if (navigation != generation || !initialSource || !self.ownsEditor) return NO;
    return pending ? [self isPreparedNavigation:navigation inEditor:view] : self.initialSourceIsCurrent;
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
    if (navigation == generation && editor == view && initialSource && !navigationEvent) [self finish:YES];
}

- (void)start {
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserverForName:NSWindowDidResignKeyNotification object:nil queue:nil usingBlock:^(NSNotification *n){
        if (n.object == self->editor.window) [self disarmEditor:self->editor deliver:NO];
    }];
    [center addObserverForName:NSTextInputContextKeyboardSelectionDidChangeNotification object:nil queue:NSOperationQueue.mainQueue
        usingBlock:^(NSNotification *n){ (void)n; [self changed]; }];
    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown|NSEventMaskKeyUp|NSEventMaskLeftMouseDown|NSEventMaskRightMouseDown
        handler:^NSEvent *(NSEvent *e){ return [self filter:e]; }];
}
@end
