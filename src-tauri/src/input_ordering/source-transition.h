#import <Foundation/Foundation.h>

// A no-op selection needs no change notification. A real switch must match
// both the command's actual result and the input client's effective source.
static inline BOOL OIConfirmedSource(NSUInteger receipt, NSUInteger pending, BOOL sameContext,
                                     NSTimeInterval now, NSTimeInterval deadline, NSString *initial,
                                     NSString *selected, NSString *notified, NSString *live) {
    return receipt == pending && sameContext && now < deadline && selected &&
        [selected isEqualToString:live] &&
        ([selected isEqualToString:initial] || [selected isEqualToString:notified]);
}
