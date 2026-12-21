// haptic-helper: buzz the Force Touch trackpad (fork-only, macOS).
//
// Usage: haptic-helper <bursts> <taps-per-burst> <tap-gap-ms> <burst-gap-ms> <strength>
//   e.g. haptic-helper 2 25 20 300 6   = two half-second buzzes, 0.3 s apart.
//
// Uses the private MultitouchSupport actuator (stronger than NSHapticFeedbackManager's three
// presets). It is dlopen'ed at run time, so the binary still starts on a Mac without it and
// simply exits 3. Exit codes: 0 ok, 2 bad arguments, 3 no actuator, 4 actuation failed.
// You only feel it while a finger rests on the trackpad.
#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#include <dlfcn.h>
#include <stdlib.h>
#include <unistd.h>

typedef CFTypeRef (*CreateFn)(uint64_t);
typedef int32_t (*OpenFn)(CFTypeRef);
typedef int32_t (*ActuateFn)(CFTypeRef, int32_t, uint32_t, float, float);
typedef int32_t (*CloseFn)(CFTypeRef);

static long argOr(int argc, char **argv, int i, long def, long lo, long hi) {
  if (i >= argc) return def;
  char *end = NULL;
  long v = strtol(argv[i], &end, 10);
  if (!end || *end != '\0' || v < lo || v > hi) {
    fprintf(stderr, "haptic-helper: argument %d out of range %ld..%ld\n", i, lo, hi);
    exit(2);
  }
  return v;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    long bursts = argOr(argc, argv, 1, 2, 1, 5);
    long taps = argOr(argc, argv, 2, 25, 1, 100);
    long tapGapMs = argOr(argc, argv, 3, 20, 5, 1000);
    long burstGapMs = argOr(argc, argv, 4, 300, 0, 3000);
    long strength = argOr(argc, argv, 5, 6, 1, 16);

    void *lib = dlopen("/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport", RTLD_NOW);
    if (!lib) return 3;
    CreateFn create = (CreateFn)dlsym(lib, "MTActuatorCreateFromDeviceID");
    OpenFn open = (OpenFn)dlsym(lib, "MTActuatorOpen");
    ActuateFn actuate = (ActuateFn)dlsym(lib, "MTActuatorActuate");
    CloseFn close = (CloseFn)dlsym(lib, "MTActuatorClose");
    if (!create || !open || !actuate || !close) return 3;

    CFTypeRef actuator = NULL;
    io_iterator_t it = 0;
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("AppleMultitouchDevice"), &it) == KERN_SUCCESS) {
      io_object_t svc;
      while (!actuator && (svc = IOIteratorNext(it))) {
        CFTypeRef idRef = IORegistryEntryCreateCFProperty(svc, CFSTR("Multitouch ID"), kCFAllocatorDefault, 0);
        if (idRef && CFGetTypeID(idRef) == CFNumberGetTypeID()) {
          uint64_t devId = 0;
          CFNumberGetValue((CFNumberRef)idRef, kCFNumberSInt64Type, &devId);
          CFTypeRef a = create(devId);
          if (a) {
            if (open(a) == 0) actuator = a;
            else CFRelease(a);
          }
        }
        if (idRef) CFRelease(idRef);
        IOObjectRelease(svc);
      }
      IOObjectRelease(it);
    }
    if (!actuator) return 3;

    int rc = 0;
    for (long b = 0; b < bursts && rc == 0; b++) {
      for (long t = 0; t < taps; t++) {
        if (actuate(actuator, (int32_t)strength, 0, 0, 0) != 0) { rc = 4; break; }
        if (t < taps - 1) usleep((useconds_t)(tapGapMs * 1000));
      }
      if (b < bursts - 1) usleep((useconds_t)(burstGapMs * 1000));
    }
    usleep(100 * 1000);
    close(actuator);
    CFRelease(actuator);
    return rc;
  }
}
