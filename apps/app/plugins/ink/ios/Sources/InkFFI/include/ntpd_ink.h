// C ABI of crates/ink (src/ffi.rs). Keep in sync.
#ifndef NTPD_INK_H
#define NTPD_INK_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
  double size;
  double thinning;
  double smoothing;
  double streamline;
  double taper_start;
  double taper_end;
  double tilt_width;
  bool simulate_pressure;
  bool cap_start;
  bool cap_end;
  bool last;
} NtpdInkOptions;

// points: count * stride doubles (x, y[, pressure[, tilt]]), negative pressure = not reported.
// Writes outline as x,y pairs into out if it fits in out_cap points; returns the outline point count.
size_t ntpd_ink_outline(const double *points, size_t count, size_t stride,
                        const NtpdInkOptions *options, double *out, size_t out_cap);

uint64_t ntpd_ink_checksum(const double *outline, size_t count);

// Shape of a stroke held still at its end: 0 none, 1 line, 2 triangle, 3 rectangle, 4 quad,
// 5 ellipse. Its points (stride doubles each) go to out if they fit in out_cap points;
// their number to *out_count either way.
uint32_t ntpd_ink_recognize(const double *points, size_t count, size_t stride, double *out,
                            size_t out_cap, size_t *out_count);

#endif
