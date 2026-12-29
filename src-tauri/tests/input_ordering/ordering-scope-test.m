#import "ordered-input.h"
#include <assert.h>

// Verify disarm routing without registering a monitor or sending an event.
@interface OIInputGate (ScopeTest)
- (void)finish:(BOOL)deliver;
@end
@interface RecordingGate : OIInputGate
@property(nonatomic) NSUInteger finishes;
@property(nonatomic) BOOL deliver;
@end
@implementation RecordingGate
- (void)finish:(BOOL)deliver {
    self.finishes++;
    self.deliver = deliver;
}
@end

// The real native lifecycle, with empty batches and a simulated owner/input
// context, tests expiry without registering a monitor or sending events.
@interface OIInputGate (ExpiryTest)
- (void)expire:(NSUInteger)navigation;
- (NSUInteger)unresolvedNavigation;
@end
@interface ExpiryGate : OIInputGate
@property(nonatomic) BOOL ownerValid;
@property(nonatomic) BOOL sourceValid;
@end
@implementation ExpiryGate
- (BOOL)ownsEditor { return self.ownerValid; }
- (BOOL)initialSourceIsCurrent { return self.sourceValid; }
@end

static void prime(ExpiryGate *gate, NSView *owner, NSUInteger navigation) {
    [gate armEditor:owner];
    gate.ownerValid = gate.sourceValid = YES;
    [gate setValue:@(navigation) forKey:@"generation"];
    [gate setValue:@"source-a" forKey:@"initialSource"];
    [gate setValue:@(-1) forKey:@"deadline"];
    [gate setValue:[NSMutableArray array] forKey:@"pending"];
}

static void expiryRegression(NSView *owner) {
    ExpiryGate *gate = [[ExpiryGate alloc] initWithNavigation:^(NSUInteger navigation, NSUInteger previous) {
        (void)navigation;
        (void)previous;
    }];
    // The next arrow flushes even an arrow still waiting for prepare.
    prime(gate, owner, 8);
    [gate setValue:[NSEvent new] forKey:@"navigationEvent"];
    assert(gate.unresolvedNavigation == 8);
    gate.sourceValid = NO;
    assert(gate.unresolvedNavigation == 0);
    [gate finish:NO];

    prime(gate, owner, 9);
    [gate setValue:@(NSProcessInfo.processInfo.systemUptime + 1) forKey:@"deadline"];
    assert([gate canExecuteNavigation:9 inEditor:owner]);
    gate.sourceValid = NO;
    assert(![gate canExecuteNavigation:9 inEditor:owner]);
    [gate unchangedInEditor:owner navigation:9];
    assert(![gate valueForKey:@"pending"]);
    prime(gate, owner, 1);
    [gate expire:1];
    assert(![gate valueForKey:@"pending"]);
    assert([gate canExecuteNavigation:1 inEditor:owner]);
    assert(![gate canExecuteNavigation:2 inEditor:owner]);
    [gate selectedSource:@"source-b" navigation:1 inEditor:owner];
    assert(![gate canExecuteNavigation:1 inEditor:owner]);

    prime(gate, owner, 3);
    [gate expire:3];
    gate.sourceValid = NO;
    assert(![gate canExecuteNavigation:3 inEditor:owner]);
    [gate unchangedInEditor:owner navigation:3];
    assert(![gate valueForKey:@"initialSource"]);

    prime(gate, owner, 5);
    [gate expire:5];
    gate.ownerValid = NO;
    assert(![gate canExecuteNavigation:5 inEditor:owner]);
    [gate disarmEditor:owner deliver:NO];
    assert(![gate valueForKey:@"initialSource"]);

    prime(gate, owner, 7);
    [gate setValue:@"source-b" forKey:@"selectedSource"];
    assert(gate.unresolvedNavigation == 0);
    [gate expire:7];
    assert(![gate canExecuteNavigation:7 inEditor:owner]);
    assert(![gate valueForKey:@"pending"]);
}

int main(void) {
    @autoreleasepool {
        RecordingGate *gate = [[RecordingGate alloc] initWithNavigation:^(NSUInteger generation, NSUInteger previous) {
            (void)generation;
            (void)previous;
        }];
        NSView *owner = [[NSView alloc] initWithFrame:NSZeroRect];
        NSView *other = [[NSView alloc] initWithFrame:NSZeroRect];
        [gate armEditor:owner];
        NSUInteger before = gate.finishes;
        [gate disarmEditor:other deliver:YES];
        assert(gate.finishes == before);
        [gate disarmEditor:owner deliver:YES];
        assert(gate.finishes == before + 1 && gate.deliver);
        [gate armEditor:owner];
        [gate disarmEditor:owner deliver:NO];
        assert(!gate.deliver);
        expiryRegression(owner);
    }
}
