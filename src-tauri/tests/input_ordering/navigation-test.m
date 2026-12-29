#import "navigation.h"
#include <assert.h>
int main(void) {
    for (unsigned short code=123; code<=126; ++code) {
        assert(OIPlainNavigation(code, 0, NO, NO));
        assert(OIPlainNavigation(code, NSEventModifierFlagFunction | NSEventModifierFlagNumericPad, NO, NO));
        assert(!OIPlainNavigation(code, NSEventModifierFlagShift, NO, NO));
        assert(!OIPlainNavigation(code, NSEventModifierFlagCommand, NO, NO));
        assert(!OIPlainNavigation(code, NSEventModifierFlagOption, NO, NO));
        assert(!OIPlainNavigation(code, NSEventModifierFlagControl, NO, NO));
        assert(!OIPlainNavigation(code, 0, YES, NO));
        assert(!OIPlainNavigation(code, 0, NO, YES));
    }
    assert(!OIPlainNavigation(45, 0, NO, NO)); // Ordinary N key.
    return 0;
}
