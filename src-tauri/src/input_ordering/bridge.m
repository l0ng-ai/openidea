#import <WebKit/WebKit.h>
#import "ordered-input.h"
#include <stdbool.h>
#include <stdint.h>

// Only the trusted native workbench calls these functions, with its actual
// platform webview supplied by Tauri. The gate itself rechecks native ownership.
static OIInputGate *gate;
static __weak WKWebView *armedView;

void OIInputOrderingArm(void *raw, bool active, bool deliver) {
    WKWebView *view = (__bridge WKWebView *)raw;
    if (!active) {
        if (view == armedView) {
            [gate disarmEditor:view deliver:deliver];
            armedView = nil;
        }
        return;
    }
    // A delayed arm request from a background window must not replace the
    // eligible foreground editor's pending queue.
    NSWindow *window = view.window;
    NSResponder *responder = window.firstResponder;
    if (!NSApp.active || !window || window != NSApp.keyWindow ||
        ![responder isKindOfClass:NSView.class] || ![(NSView *)responder isDescendantOf:view]) return;
    if (!gate) {
        gate = [[OIInputGate alloc] initWithNavigation:^(NSUInteger navigation, NSUInteger previous) {
            NSString *script = [NSString stringWithFormat:@"window.__openideaPrepareInputNavigation?.('%lu','%lu')", (unsigned long)navigation, (unsigned long)previous];
            [armedView evaluateJavaScript:script completionHandler:nil];
        }];
        [gate start];
    }
    if (armedView && armedView != view) [gate disarmEditor:armedView deliver:NO];
    armedView = view;
    [gate armEditor:view];
}

void OIInputOrderingPrepare(void *raw, uint64_t navigation) {
    WKWebView *view = (__bridge WKWebView *)raw;
    [gate preparedNavigation:navigation inEditor:view];
}

void OIInputOrderingComplete(void *raw, uint64_t navigation) {
    WKWebView *view = (__bridge WKWebView *)raw;
    [gate unchangedInEditor:view navigation:navigation];
}

bool OIInputOrderingCanExecute(void *raw, uint64_t navigation) {
    NSWindow *window = (__bridge NSWindow *)raw;
    WKWebView *view = armedView;
    return view && window == view.window && [gate canExecuteNavigation:navigation inEditor:view];
}

void OIInputOrderingFinish(void *raw, uint64_t navigation, const char *source) {
    NSWindow *window = (__bridge NSWindow *)raw;
    WKWebView *view = armedView;
    if (!view || view.window != window) return;
    if (source) {
        NSString *sourceID = [NSString stringWithUTF8String:source];
        if (sourceID) [gate selectedSource:sourceID navigation:navigation inEditor:view];
    } else {
        [gate unchangedInEditor:view navigation:navigation];
    }
}
