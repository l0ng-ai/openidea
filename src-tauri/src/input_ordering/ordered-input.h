#import <AppKit/AppKit.h>

// Private native event gate, not a plugin API.
// A trusted caller must arm the eligible editor and carry the token from the
// original navigation through its actual input-source execution result.
@interface OIInputGate : NSObject
@property(nonatomic, weak, readonly) NSView *editor;
- (instancetype)initWithNavigation:(void (^)(NSUInteger))begin;
- (void)armEditor:(NSView *)view;
- (void)disarmEditor:(NSView *)view deliver:(BOOL)deliver;
- (void)preparedNavigation:(NSUInteger)navigation inEditor:(NSView *)view;
- (BOOL)canExecuteNavigation:(NSUInteger)navigation inEditor:(NSView *)view;
- (void)selectedSource:(NSString *)source navigation:(NSUInteger)navigation inEditor:(NSView *)view;
- (void)unchangedInEditor:(NSView *)view navigation:(NSUInteger)navigation;
- (void)start;
@end
