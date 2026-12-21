// `sim-helper window <pid> <displayW> <displayH>`: a live copy of another process's app window, for
// droidsim (Google's Android-on-Mac runtime), whose own screenshots take up to 100 ms each.
//
// ScreenCaptureKit -> newest frame only -> crop the title bar -> JPEG, in the same framing as a
// simulator's stream. It never sends input and captures only a window of <pid> whose shape matches
// the display. Without the Screen Recording permission it says so and stays idle.
#import "sh.h"
#import <AppKit/AppKit.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

/// The title bar's height when `w`x`h` is a window showing a `dw`x`dh` display, or -1 when it is not.
double sh_window_title_bar(double w, double h, double dw, double dh) {
  if (w < 40 || h < 40 || dw <= 0 || dh <= 0) return -1;
  double bar = h - w * dh / dw;
  return bar >= -2 && bar <= h * 0.2 ? MAX(0, bar) : -1;
}

API_AVAILABLE(macos(13.0))
@interface ShWindow : NSObject <SCStreamOutput, SCStreamDelegate>
@end

@implementation ShWindow {
  dispatch_queue_t _q, _enc;
  dispatch_source_t _timer;
  pid_t _pid;
  double _dw, _dh;
  BOOL _want, _starting, _encoding, _asked;
  int _fps; double _scale, _quality;
  SCStream *_stream; uint32_t _windowId; CGSize _size;
  CMSampleBufferRef _next; uint64_t _nextAt;
  uint64_t _frameAt; BOOL _onScreen;
  NSData *_last; CIContext *_ci; NSString *_said;
}

- (instancetype)initWithPid:(pid_t)pid width:(double)w height:(double)h {
  self = [super init];
  _q = dispatch_queue_create("simhelper.window", DISPATCH_QUEUE_SERIAL);
  _enc = dispatch_queue_create("simhelper.window.enc", DISPATCH_QUEUE_SERIAL);
  _ci = [CIContext contextWithOptions:@{ kCIContextCacheIntermediates: @NO }];
  _pid = pid; _dw = w; _dh = h; _fps = 30; _scale = 0.5; _quality = 0.7;
  _timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _q);
  dispatch_source_set_timer(_timer, DISPATCH_TIME_NOW, 500 * NSEC_PER_MSEC, 50 * NSEC_PER_MSEC);
  __weak ShWindow *me = self;
  dispatch_source_set_event_handler(_timer, ^{ @autoreleasepool { [me tick]; } });
  dispatch_resume(_timer);
  return self;
}

/// One event per change: `live`, `hidden`, `no-permission`, `no-window` or `failed`.
- (void)say:(NSString *)state {
  if ([state isEqual:_said]) return;
  _said = state;
  sh_event(@"window", @{ @"state": state });
}

- (void)handle:(NSDictionary *)r {
  dispatch_async(_q, ^{
    NSNumber *(^num)(NSString *) = ^NSNumber *(NSString *k) { return [r[k] isKindOfClass:NSNumber.class] ? r[k] : nil; };
    if ([r[@"cmd"] isEqual:@"display"]) {
      if (num(@"w").doubleValue > 0 && num(@"h").doubleValue > 0) { self->_dw = num(@"w").doubleValue; self->_dh = num(@"h").doubleValue; }
      [self stop];
    } else if ([r[@"cmd"] isEqual:@"stream"]) {
      self->_want = num(@"on") ? num(@"on").boolValue : YES;
      if (num(@"maxFps")) self->_fps = MIN(120, MAX(1, num(@"maxFps").intValue));
      if (num(@"scale")) self->_scale = MIN(1, MAX(0.05, num(@"scale").doubleValue));
      if (num(@"quality")) self->_quality = MIN(1, MAX(0.05, num(@"quality").doubleValue));
      self->_last = nil;
      if (!self->_want) [self stop];
      else if (self->_stream) [self->_stream updateConfiguration:[self config] completionHandler:^(NSError *e) {}];
    }
    [self tick];
  });
}

/// The process's largest normal window that has the display's shape.
- (uint32_t)findWindow:(CGSize *)size {
  NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID));
  uint32_t best = 0; double area = 0;
  for (NSDictionary *w in all) {
    if ([w[(id)kCGWindowOwnerPID] intValue] != _pid || [w[(id)kCGWindowLayer] intValue] != 0) continue;
    CGRect b;
    if (!CGRectMakeWithDictionaryRepresentation((CFDictionaryRef)w[(id)kCGWindowBounds], &b)) continue;
    if (sh_window_title_bar(b.size.width, b.size.height, _dw, _dh) < 0 || b.size.width * b.size.height <= area) continue;
    area = b.size.width * b.size.height; best = [w[(id)kCGWindowNumber] unsignedIntValue]; *size = b.size;
    _onScreen = [w[(id)kCGWindowIsOnscreen] boolValue];
  }
  return best;
}

- (SCStreamConfiguration *)config {
  SCStreamConfiguration *c = [SCStreamConfiguration new];
  // Never larger than the window's own (Retina) pixels: more would only be a blurry upscale.
  double k = MIN(_dw * _scale / _size.width, 2);
  c.width = (size_t)MAX(2, round(_size.width * k)); c.height = (size_t)MAX(2, round(_size.height * k));
  c.scalesToFit = YES; c.showsCursor = NO; c.queueDepth = 4;
  c.pixelFormat = kCVPixelFormatType_32BGRA; c.colorSpaceName = kCGColorSpaceSRGB;
  c.minimumFrameInterval = CMTimeMake(1, _fps);
  if (@available(macOS 14.0, *)) c.ignoreShadowsSingleWindow = YES;
  return c;
}

- (void)tick {
  if (!_want || _starting) return;
  if (!CGPreflightScreenCaptureAccess()) {
    if (!_asked) { _asked = YES; CGRequestScreenCaptureAccess(); } // macOS shows its question once, not every time
    [self stop];
    return [self say:@"no-permission"];
  }
  CGSize size = CGSizeZero;
  uint32_t wid = [self findWindow:&size];
  if (!wid) { [self stop]; return [self say:@"no-window"]; }
  if (_stream && wid == _windowId) {
    // Minimised or on another desktop: the window may have stopped updating, and only the caller can tell.
    if (!_onScreen && sh_now_micros() - _frameAt > 600000) [self say:@"hidden"];
    if (!CGSizeEqualToSize(size, _size)) { _size = size; [_stream updateConfiguration:[self config] completionHandler:^(NSError *e) {}]; }
    return;
  }
  [self stop];
  _starting = YES; _windowId = wid; _size = size;
  [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *content, NSError *err) {
    dispatch_async(self->_q, ^{
      SCWindow *win = nil;
      for (SCWindow *w in content.windows) if (w.windowID == wid) win = w;
      if (!win || !self->_want) { self->_starting = NO; if (!win) [self say:err ? @"failed" : @"no-window"]; return; }
      SCStream *s = [[SCStream alloc] initWithFilter:[[SCContentFilter alloc] initWithDesktopIndependentWindow:win] configuration:[self config] delegate:self];
      NSError *e = nil;
      if (![s addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:self->_q error:&e]) { self->_starting = NO; return [self say:@"failed"]; }
      self->_stream = s;
      [s startCaptureWithCompletionHandler:^(NSError *se) {
        dispatch_async(self->_q, ^{
          self->_starting = NO;
          if (se) { sh_log(@"window capture: %@", se.localizedDescription); if (self->_stream == s) self->_stream = nil; [self say:@"failed"]; }
        });
      }];
    });
  }];
}

- (void)stop {
  SCStream *s = _stream; _stream = nil; _last = nil;
  if (_next) { CFRelease(_next); _next = NULL; }
  [s stopCaptureWithCompletionHandler:^(NSError *e) {}];
}

- (void)stream:(SCStream *)s didStopWithError:(NSError *)e {
  dispatch_async(_q, ^{ if (self->_stream == s) { self->_stream = nil; [self say:@"no-window"]; } });
}

- (void)stream:(SCStream *)s didOutputSampleBuffer:(CMSampleBufferRef)b ofType:(SCStreamOutputType)t { // on _q
  if (s != _stream || !_want) return;
  NSArray *atts = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(b, false);
  if ([atts.firstObject[SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete || !CMSampleBufferGetImageBuffer(b)) return;
  CFRetain(b);
  if (_next) CFRelease(_next);
  _next = b; _nextAt = _frameAt = sh_now_micros();
  [self encode];
}

- (void)encode { // on _q; one at a time, always the newest frame
  if (_encoding || !_next) return;
  CMSampleBufferRef b = _next; _next = NULL; _encoding = YES;
  uint64_t at = _nextAt; double q = _quality, dw = _dw, dh = _dh; SCStream *from = _stream;
  dispatch_async(_enc, ^{
    @autoreleasepool {
      int w = 0, h = 0;
      NSData *jpg = nil;
      @try { jpg = [self jpeg:b quality:q dw:dw dh:dh w:&w h:&h]; } @catch (NSException *e) { sh_log(@"window encode: %@", e); }
      CFRelease(b);
      dispatch_async(self->_q, ^{
        self->_encoding = NO;
        if (from == self->_stream && self->_want && jpg) {
          [self say:@"live"];
          if (![jpg isEqualToData:self->_last]) { self->_last = jpg; sh_send_video_frame(at, w, h, jpg); }
        }
        [self encode];
      });
    }
  });
}

- (NSData *)jpeg:(CMSampleBufferRef)b quality:(double)q dw:(double)dw dh:(double)dh w:(int *)ow h:(int *)oh {
  CVImageBufferRef px = CMSampleBufferGetImageBuffer(b);
  double H = CVPixelBufferGetHeight(px);
  CGRect r = CGRectMake(0, 0, CVPixelBufferGetWidth(px), H);
  // The window may not fill the buffer; the frame says where it landed (points, top-left origin).
  NSDictionary *a = ((__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(b, false)).firstObject;
  CGRect c;
  if (a[SCStreamFrameInfoContentRect] && CGRectMakeWithDictionaryRepresentation((CFDictionaryRef)a[SCStreamFrameInfoContentRect], &c)) {
    double k = [a[SCStreamFrameInfoScaleFactor] doubleValue] ?: 1;
    CGRect in = CGRectIntersection(r, CGRectMake(c.origin.x * k, c.origin.y * k, c.size.width * k, c.size.height * k));
    if (!CGRectIsNull(in) && in.size.width >= r.size.width * 0.5) r = in;
  }
  double bar = sh_window_title_bar(r.size.width, r.size.height, dw, dh);
  if (bar < 0) return nil; // mid-resize
  int w = (int)floor(r.size.width), h = (int)floor(r.size.height - bar);
  CGRect crop = CGRectMake(ceil(r.origin.x), floor(H - CGRectGetMaxY(r)), w, h); // CoreImage counts from the bottom
  CIImage *img = [[[CIImage imageWithCVImageBuffer:px] imageByCroppingToRect:crop] imageByApplyingTransform:CGAffineTransformMakeTranslation(-crop.origin.x, -crop.origin.y)];
  // The window's rounded corners are transparent.
  img = [img imageByCompositingOverImage:[[CIImage imageWithColor:CIColor.blackColor] imageByCroppingToRect:CGRectMake(0, 0, w, h)]];
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  NSData *d = [_ci JPEGRepresentationOfImage:img colorSpace:cs options:@{ (id)kCGImageDestinationLossyCompressionQuality: @(q) }];
  CGColorSpaceRelease(cs);
  *ow = w; *oh = h;
  return d;
}
@end

int sh_window_main(int pid, double w, double h) {
  if (pid <= 1 || w <= 0 || h <= 0) { fprintf(stderr, "usage: sim-helper window <pid> <displayW> <displayH>\n"); return 2; }
  if (@available(macOS 13.0, *)) {
    static ShWindow *win;
    win = [[ShWindow alloc] initWithPid:pid width:w height:h];
    NSThread *reader = [[NSThread alloc] initWithBlock:^{
      sh_protocol_read_loop(^(NSDictionary *req) { [win handle:req]; });
      exit(0);
    }];
    [reader start];
    dispatch_main();
  }
  sh_event(@"window", @{ @"state": @"failed" });
  return 6;
}
