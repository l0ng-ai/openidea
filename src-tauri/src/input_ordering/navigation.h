#import <AppKit/AppKit.h>

// In the preview only a plain, nonrepeating caret move starts an ordering window.
// A hardware arrow also carries Function/NumericPad flags on some keyboards.
static inline BOOL OIPlainNavigation(unsigned short code, NSEventModifierFlags flags,
                                     BOOL repeat, BOOL hasMarkedText) {
    if (code < 123 || code > 126 || repeat || hasMarkedText) return NO;
    const NSEventModifierFlags edit = NSEventModifierFlagCommand | NSEventModifierFlagControl |
        NSEventModifierFlagOption | NSEventModifierFlagShift;
    return !(flags & edit);
}
