// The custom app icon (Settings › Appearance › App icon) on the Dock tile while OpenIDEA is not
// running, and while it launches and quits. The Dock loads this bundle for the app's tile
// (NSDockTilePlugIn in Info.plist), so the signed app bundle and its icon file stay unchanged.
#import <AppKit/AppKit.h>

@interface OpenIDEADockTile : NSObject <NSDockTilePlugIn>
@property(strong) NSDockTile *tile;
@property(copy) NSString *file;
@end

@implementation OpenIDEADockTile

- (void)setDockTile:(NSDockTile *)tile {
    [[NSDistributedNotificationCenter defaultCenter] removeObserver:self];
    self.tile = tile;
    if (!tile) return;
    // OpenIDEA.app/Contents/Frameworks/OpenIDEADockTile.framework
    NSURL *url = [[NSBundle bundleForClass:[self class]] bundleURL];
    NSString *identifier = [NSBundle bundleWithURL:url.URLByDeletingLastPathComponent.URLByDeletingLastPathComponent
                                                       .URLByDeletingLastPathComponent]
                               .bundleIdentifier;
    if (!identifier) return;
    // The file `app_icon.rs` stores; the app posts `<identifier>.app-icon` after changing it.
    self.file = [NSString pathWithComponents:@[ NSHomeDirectory(), @"Library/Application Support", identifier, @"app-icon.json" ]];
    [[NSDistributedNotificationCenter defaultCenter] addObserver:self
                                                        selector:@selector(update)
                                                            name:[identifier stringByAppendingString:@".app-icon"]
                                                          object:nil];
    [self update];
}

- (void)update {
    NSImage *image = [[NSImage alloc] initWithSize:NSMakeSize(512, 512)];
    NSData *json = [NSData dataWithContentsOfFile:self.file];
    NSArray *pngs = json ? [NSJSONSerialization JSONObjectWithData:json options:0 error:nil] : nil;
    if ([pngs isKindOfClass:[NSArray class]]) {
        for (id png in pngs) {
            if (![png isKindOfClass:[NSString class]]) continue;
            NSData *data = [[NSData alloc] initWithBase64EncodedString:png options:0];
            NSBitmapImageRep *rep = data ? [NSBitmapImageRep imageRepWithData:data] : nil;
            if (rep) [image addRepresentation:rep];
        }
    }
    // No custom icon: the Dock draws the installed one.
    self.tile.contentView = image.representations.count ? [NSImageView imageViewWithImage:image] : nil;
    [self.tile display];
}

@end
