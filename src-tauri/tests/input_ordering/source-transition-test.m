#import "source-transition.h"
#include <assert.h>
int main(void) {
    @autoreleasepool {
        NSString *first = @"source-a", *second = @"source-b";
        for (NSString *initial in @[first,second]) {
            NSString *target = [initial isEqualToString:first] ? second : first;
            // Same source: the native command returns the actual ID without a notification.
            assert(OIConfirmedSource(7,7,YES,0.150,0.180,initial,initial,nil,initial));
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,initial,nil,target));
            // For a real switch, either order of arrival leaves the first receipt insufficient.
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,nil,target,target));
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,target,nil,target));
            assert(OIConfirmedSource(7,7,YES,0.150,0.180,initial,target,target,target));
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,target,initial,target));
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,target,@"other",target));
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,target,target,@"other"));
            // An old selection (including a no-op) cannot release a newer navigation.
            assert(!OIConfirmedSource(6,7,YES,0.150,0.180,initial,target,target,target));
            assert(!OIConfirmedSource(6,7,YES,0.150,0.180,initial,initial,nil,initial));
            assert(!OIConfirmedSource(7,7,NO,0.150,0.180,initial,target,target,target));
            assert(!OIConfirmedSource(7,7,YES,0.180,0.180,initial,target,target,target));
            assert(!OIConfirmedSource(7,7,YES,0.190,0.180,initial,initial,nil,initial));
            assert(!OIConfirmedSource(7,7,YES,0.150,0.180,initial,nil,nil,nil));
        }
    }
}
