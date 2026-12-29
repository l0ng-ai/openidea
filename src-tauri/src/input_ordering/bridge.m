#import <WebKit/WebKit.h>
#import "ordered-input.h"
#include <stdbool.h>
#include <stdint.h>

// Only the trusted native workbench calls these functions, with its actual
// platform webview supplied by Tauri. The gate itself rechecks native ownership.
static OIInputGate *gate;

void OIInputOrderingArm(void *raw, bool active, bool deliver) {
    WKWebView *view = (__bridge WKWebView *)raw;
    if (!active) {
        [gate disarmEditor:view deliver:deliver];
        return;
    }
    if (!gate) {
        gate = [[OIInputGate alloc] initWithNavigation:^(NSUInteger navigation) {
            NSString *script = [NSString stringWithFormat:@"window.__openideaPrepareInputNavigation?.('%lu')", (unsigned long)navigation];
            [(WKWebView *)gate.editor evaluateJavaScript:script completionHandler:nil];
        }];
        [gate start];
    }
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
    NSView *view = gate.editor;
    return view && window == view.window && [gate canExecuteNavigation:navigation inEditor:view];
}

void OIInputOrderingFinish(void *raw, uint64_t navigation, const char *source) {
    NSWindow *window = (__bridge NSWindow *)raw;
    NSView *view = gate.editor;
    if (!view || view.window != window) return;
    if (source) {
        NSString *sourceID = [NSString stringWithUTF8String:source];
        if (sourceID) [gate selectedSource:sourceID navigation:navigation inEditor:view];
    } else {
        [gate unchangedInEditor:view navigation:navigation];
    }
}
