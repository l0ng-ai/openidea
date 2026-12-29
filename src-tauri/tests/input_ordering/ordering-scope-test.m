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
- (NSEvent *)filter:(NSEvent *)event;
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
    ExpiryGate *gate = [[ExpiryGate alloc] initWithNavigation:^(NSUInteger navigation) {
        (void)navigation;
    }];
    // Both before and after prepare, an arrow and its key-up must stay
    // behind the pending switch, with the first printable key after them.
    for (int prepared = 0; prepared <= 1; prepared++) {
        prime(gate, owner, 8);
        [gate setValue:@(NSProcessInfo.processInfo.systemUptime + 1) forKey:@"deadline"];
        if (!prepared) [gate setValue:[NSEvent new] forKey:@"navigationEvent"];
        NSMutableArray *events = [NSMutableArray array];
        for (int i = 0; i < 3; i++) {
            NSEvent *event = [NSEvent keyEventWithType:i == 1 ? NSEventTypeKeyUp : NSEventTypeKeyDown
                location:NSZeroPoint modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
                windowNumber:0 context:nil characters:@"n" charactersIgnoringModifiers:@"n"
                isARepeat:NO keyCode:i == 2 ? 45 : 125];
            [events addObject:event];
            assert([gate filter:event] == nil);
        }
        [gate unchangedInEditor:owner navigation:7];
        assert([[gate valueForKey:@"pending"] isEqual:events]);
        [gate expire:8];
        assert([gate canExecuteNavigation:8 inEditor:owner] == prepared);
        // A different semantic destination retires the old command.
        [gate unchangedInEditor:owner navigation:8];
        assert(![gate canExecuteNavigation:8 inEditor:owner]);
        assert(![gate valueForKey:@"pending"]);
    }

    for (NSNumber *code in @[@36, @48, @51, @76]) {
        prime(gate, owner, 10);
        for (NSNumber *key in @[@45, code]) {
            for (int up = 0; up <= 1; up++) {
                NSEvent *event = [NSEvent keyEventWithType:up ? NSEventTypeKeyUp : NSEventTypeKeyDown
                    location:NSZeroPoint modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
                    windowNumber:0 context:nil characters:@"n" charactersIgnoringModifiers:@"n"
                    isARepeat:NO keyCode:key.unsignedShortValue];
                assert([gate filter:event] == nil);
                assert([[gate valueForKey:@"pending"] lastObject] == event);
            }
        }
        assert([[gate valueForKey:@"pending"] count] == 4);
        [gate unchangedInEditor:owner navigation:10];
        assert(![gate valueForKey:@"pending"]);
    }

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
    [gate expire:7];
    assert(![gate canExecuteNavigation:7 inEditor:owner]);
    assert(![gate valueForKey:@"pending"]);
}

int main(void) {
    @autoreleasepool {
        RecordingGate *gate = [[RecordingGate alloc] initWithNavigation:^(NSUInteger generation) {
            (void)generation;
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
