// Exercise the private bridge in this translation unit so the test can inspect
// its registration without adding a production IPC or sending keyboard events.
#import "bridge.m"
#include <assert.h>

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 300, 200)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds];
        [window.contentView addSubview:view];
        assert(window.firstResponder != view);
        OIInputOrderingArm((__bridge void *)view, true, false);
        assert(gate.editor == view);

        // AppKit can resign key status without a corresponding DOM blur.
        [gate setValue:@"source-a" forKey:@"initialSource"];
        [gate setValue:[NSMutableArray array] forKey:@"pending"];
        [NSNotificationCenter.defaultCenter postNotificationName:NSWindowDidResignKeyNotification object:window];
        assert(![gate valueForKey:@"initialSource"]);
        assert(![gate valueForKey:@"pending"]);
        assert(gate.editor == view);

        OIInputOrderingArm((__bridge void *)view, false, false);
        assert(!gate.editor);
    }
}
