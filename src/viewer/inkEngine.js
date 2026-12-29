// Pure-JS vector ink geometry engine:
// - Zero-length dot detection (fixes Xournal++ 0-length vector dot bug by default)
// - Toggleable real-time + corner-preserving post-stroke stylus stabilizer
// - Unified smooth quadratic/cubic Bezier path builders (1:1 between SVG and PDF)
// - Two-mode geometric vector eraser: 'partial' (exact area stroke-splitting) & 'stroke' (whole stroke like Edge)
//
// All Euclidean geometry runs in isotropic PDF-point space (vw, vh) so circles and
// distances never distort on non-square pages (e.g. A4 595.28 x 841.89).

export const DEFAULT_PAGE_W = 595.28;
export const DEFAULT_PAGE_H = 841.89;

export const STABILIZER_PRESETS = {
  low: { lagPt: 4.5, minStepPt: 0.85, simplifyEps: 0.4, smoothPasses: 1 },
  medium: { lagPt: 9.0, minStepPt: 1.15, simplifyEps: 0.75, smoothPasses: 2 },
  strong: { lagPt: 16.0, minStepPt: 1.5, simplifyEps: 1.2, smoothPasses: 3 },
};

function toPt(p, vw, vh) {
  return { x: p.x * vw, y: p.y * vh };
}

function toNorm(p, vw, vh) {
  return {
    x: Math.max(0, Math.min(1, p.x / vw)),
    y: Math.max(0, Math.min(1, p.y / vh)),
  };
}

function distPt(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function dotThresholdPt(strokeWidth = 2.5) {
  return Math.max(0.75, (Number(strokeWidth) || 2.5) * 0.35);
}

export function isStrokeDot(points, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H, strokeWidth = 2.5) {
  if (!Array.isArray(points) || points.length === 0) return false;
  if (points.length === 1) return true;
  const thresh = dotThresholdPt(strokeWidth);
  const p0 = toPt(points[0], vw, vh);
  let totalLen = 0;
  let maxSpread = 0;
  let prev = p0;
  for (let i = 1; i < points.length; i++) {
    const cur = toPt(points[i], vw, vh);
    totalLen += distPt(prev, cur);
    const spread = distPt(p0, cur);
    if (spread > maxSpread) maxSpread = spread;
    prev = cur;
    if (totalLen >= thresh && maxSpread >= thresh) return false;
  }
  return totalLen < thresh || maxSpread < thresh * 0.8;
}

export function dotCenter(points) {
  if (!Array.isArray(points) || points.length === 0) return { x: 0.5, y: 0.5 };
  let sx = 0;
  let sy = 0;
  for (const p of points) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / points.length, y: sy / points.length };
}

function perpDistToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return distPt(p, a);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function isSharpCorner(prev, cur, next, cosThreshold = 0.35) {
  const v1x = cur.x - prev.x;
  const v1y = cur.y - prev.y;
  const v2x = next.x - cur.x;
  const v2y = next.y - cur.y;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 < 1e-4 || l2 < 1e-4) return false;
  const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
  // cos < 0.35 corresponds to a turn sharper than ~70 degrees (e.g. Persian د، ر، ک، 7)
  return cos < cosThreshold;
}

function isMacroCorner(pts, idx, minArmPt = 12.0, cosThreshold = 0.35) {
  // Walk backward and forward along the polyline until each arm reaches >= minArmPt
  // so high-frequency micro-tremor zigzags are NOT misclassified as real letter corners.
  let backIdx = idx;
  let backDist = 0;
  while (backIdx > 0 && backDist < minArmPt) {
    backDist += distPt(pts[backIdx], pts[backIdx - 1]);
    backIdx -= 1;
  }
  let fwdIdx = idx;
  let fwdDist = 0;
  while (fwdIdx < pts.length - 1 && fwdDist < minArmPt) {
    fwdDist += distPt(pts[fwdIdx], pts[fwdIdx + 1]);
    fwdIdx += 1;
  }
  if (backDist < minArmPt * 0.6 || fwdDist < minArmPt * 0.6) return false;
  return isSharpCorner(pts[backIdx], pts[idx], pts[fwdIdx], cosThreshold);
}

export function rdpSimplifyPts(pts, eps) {
  if (pts.length <= 2 || eps <= 0) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;

  // Always protect genuine macro corners first
  for (let i = 1; i < pts.length - 1; i++) {
    if (isMacroCorner(pts, i, 14.0, 0.2)) {
      keep[i] = 1;
    }
  }

  function recurse(start, end) {
    if (end - start <= 1) return;
    let maxDist = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = perpDistToSegment(pts[i], pts[start], pts[end]);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxDist > eps && maxIdx > start) {
      keep[maxIdx] = 1;
      recurse(start, maxIdx);
      recurse(maxIdx, end);
    }
  }

  // Run RDP between protected corner anchors
  let anchor = 0;
  for (let i = 1; i < pts.length; i++) {
    if (keep[i]) {
      recurse(anchor, i);
      anchor = i;
    }
  }

  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

export function refineStroke(normPoints, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H, strength = 'medium') {
  if (!Array.isArray(normPoints) || normPoints.length <= 2) {
    return Array.isArray(normPoints) ? normPoints.map((p) => ({ x: p.x, y: p.y })) : [];
  }
  const preset = STABILIZER_PRESETS[strength] || STABILIZER_PRESETS.medium;
  let pts = normPoints.map((p) => toPt(p, vw, vh));

  // Corner-preserving smoothing passes (Laplacian weighted average skipping genuine macro corners)
  for (let pass = 0; pass < preset.smoothPasses; pass++) {
    const next = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      if (isMacroCorner(pts, i, 14.0, 0.35)) {
        next.push(pts[i]);
      } else {
        next.push({
          x: 0.25 * pts[i - 1].x + 0.5 * pts[i].x + 0.25 * pts[i + 1].x,
          y: 0.25 * pts[i - 1].y + 0.5 * pts[i].y + 0.25 * pts[i + 1].y,
        });
      }
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }

  pts = rdpSimplifyPts(pts, preset.simplifyEps);
  return pts.map((p) => toNorm(p, vw, vh));
}

export class StrokeStabilizer {
  constructor({ enabled = true, strength = 'medium', vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H, strokeWidth = 2.5 } = {}) {
    this.enabled = Boolean(enabled);
    this.strength = STABILIZER_PRESETS[strength] ? strength : 'medium';
    this.vw = vw || DEFAULT_PAGE_W;
    this.vh = vh || DEFAULT_PAGE_H;
    this.strokeWidth = Number(strokeWidth) || 2.5;
    this.preset = STABILIZER_PRESETS[this.strength];

    this.points = [];
    this._startPt = null;
    this._filtered = null;
    this._prevRaw = null;
    this._prevDir = null;
    this._maxRawSpread = 0;
  }

  start(normPt) {
    const pt = { x: normPt.x, y: normPt.y };
    this._startPt = toPt(pt, this.vw, this.vh);
    this._filtered = { ...this._startPt };
    this._prevRaw = { ...this._startPt };
    this._prevDir = null;
    this._maxRawSpread = 0;
    this.points = [pt];
    return this.points;
  }

  push(normPt) {
    const rawPt = toPt(normPt, this.vw, this.vh);
    if (!this._startPt) {
      this.start(normPt);
      return true;
    }
    const spread = distPt(this._startPt, rawPt);
    if (spread > this._maxRawSpread) this._maxRawSpread = spread;

    const lastEmit = toPt(this.points[this.points.length - 1], this.vw, this.vh);

    if (!this.enabled) {
      // Raw stylus mode: minimal sub-point dedup (0.5 pt), zero smoothing alteration
      if (distPt(lastEmit, rawPt) < 0.5) return false;
      this.points.push({ x: normPt.x, y: normPt.y });
      return true;
    }

    // Sampling-rate-independent pull-string exponential stabilizer:
    // Cancels micro hand tremor while tracking sustained strokes cleanly into sharp corners.
    const stepLen = distPt(this._prevRaw, rawPt);
    this._prevRaw = { ...rawPt };
    const w = 1 - Math.exp(-stepLen / this.preset.lagPt);
    this._filtered = {
      x: this._filtered.x + w * (rawPt.x - this._filtered.x),
      y: this._filtered.y + w * (rawPt.y - this._filtered.y),
    };
    const curLast = toPt(this.points[this.points.length - 1], this.vw, this.vh);
    if (distPt(curLast, this._filtered) >= this.preset.minStepPt) {
      this.points.push(toNorm(this._filtered, this.vw, this.vh));
      return true;
    }
    return false;
  }

  finish(endNormPt = null) {
    if (!this._startPt) return { points: [], isDot: false, smoothed: this.enabled };

    if (endNormPt) {
      const endRaw = toPt(endNormPt, this.vw, this.vh);
      const spread = distPt(this._startPt, endRaw);
      if (spread > this._maxRawSpread) this._maxRawSpread = spread;
    }

    const thresh = dotThresholdPt(this.strokeWidth);
    if (this._maxRawSpread < thresh) {
      // Preserve single-tap dot explicitly (never swallowed by stabilizer!)
      const center = toNorm(this._startPt, this.vw, this.vh);
      return { points: [center], isDot: true, smoothed: this.enabled };
    }

    if (endNormPt) {
      const last = toPt(this.points[this.points.length - 1], this.vw, this.vh);
      const endPt = toPt(endNormPt, this.vw, this.vh);
      if (distPt(last, endPt) >= 0.4) {
        if (this.enabled) {
          // Catch up smoothly to exact pen-lift position without snapping abruptly
          const mid = {
            x: (this._filtered.x + endPt.x) * 0.5,
            y: (this._filtered.y + endPt.y) * 0.5,
          };
          if (distPt(last, mid) >= 0.6) {
            this.points.push(toNorm(mid, this.vw, this.vh));
          }
        }
        this.points.push({ x: endNormPt.x, y: endNormPt.y });
      }
    }

    if (this.enabled && this.points.length >= 3) {
      const refined = refineStroke(this.points, this.vw, this.vh, this.strength);
      if (isStrokeDot(refined, this.vw, this.vh, this.strokeWidth)) {
        return { points: [dotCenter(refined)], isDot: true, smoothed: true };
      }
      return { points: refined, isDot: false, smoothed: true };
    }

    if (isStrokeDot(this.points, this.vw, this.vh, this.strokeWidth)) {
      return { points: [dotCenter(this.points)], isDot: true, smoothed: this.enabled };
    }
    return { points: this.points.slice(), isDot: false, smoothed: this.enabled };
  }
}

/**
 * Generates an SVG path `d` string in PDF-point viewBox coordinates (0 0 vw vh).
 * Uses C1-continuous midpoint quadratic Beziers when smoothed && length >= 3.
 */
export function buildSvgPathD(normPoints, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H, smoothed = false) {
  if (!Array.isArray(normPoints) || normPoints.length < 2) return '';
  const pts = normPoints.map((p) => toPt(p, vw, vh));
  const f = (n) => n.toFixed(2);

  if (!smoothed || pts.length < 3) {
    return pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${f(p.x)} ${f(p.y)}`).join(' ');
  }

  const parts = [`M ${f(pts[0].x)} ${f(pts[0].y)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i].x + pts[i + 1].x) * 0.5;
    const midY = (pts[i].y + pts[i + 1].y) * 0.5;
    parts.push(`Q ${f(pts[i].x)} ${f(pts[i].y)} ${f(midX)} ${f(midY)}`);
  }
  const last = pts[pts.length - 1];
  parts.push(`L ${f(last.x)} ${f(last.y)}`);
  return parts.join(' ');
}

/**
 * Converts PDF-space points into exact PDF path drawing segments ('line' or degree-elevated 'cubic' Bezier).
 * Matches buildSvgPathD() mathematically 1:1.
 */
export function buildPdfStrokeSegments(pdfPoints, smoothed = false) {
  if (!Array.isArray(pdfPoints) || pdfPoints.length < 2) return [];
  const segs = [];
  if (!smoothed || pdfPoints.length < 3) {
    for (let i = 1; i < pdfPoints.length; i++) {
      segs.push({ type: 'line', to: pdfPoints[i] });
    }
    return segs;
  }

  let cur = pdfPoints[0];
  for (let i = 1; i < pdfPoints.length - 1; i++) {
    const ctrl = pdfPoints[i];
    const end = {
      x: (ctrl.x + pdfPoints[i + 1].x) * 0.5,
      y: (ctrl.y + pdfPoints[i + 1].y) * 0.5,
    };
    // Exact quadratic (cur, ctrl, end) -> cubic (cur, c1, c2, end) degree elevation
    const c1 = {
      x: cur.x + (2 / 3) * (ctrl.x - cur.x),
      y: cur.y + (2 / 3) * (ctrl.y - cur.y),
    };
    const c2 = {
      x: end.x + (2 / 3) * (ctrl.x - end.x),
      y: end.y + (2 / 3) * (ctrl.y - end.y),
    };
    segs.push({ type: 'cubic', c1, c2, to: end });
    cur = end;
  }
  segs.push({ type: 'line', to: pdfPoints[pdfPoints.length - 1] });
  return segs;
}

/**
 * Flattens a stroke (including quadratic Bezier smoothed strokes) into dense PDF-point samples
 * for exact geometric area erasing.
 */
export function flattenStrokeToPts(normPoints, vw, vh, smoothed = false, maxSegPt = 2.0) {
  const pts = normPoints.map((p) => toPt(p, vw, vh));
  if (pts.length <= 1) return pts;

  const out = [pts[0]];
  const appendLine = (a, b) => {
    const d = distPt(a, b);
    const steps = Math.max(1, Math.ceil(d / maxSegPt));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  };

  if (!smoothed || pts.length < 3) {
    for (let i = 1; i < pts.length; i++) appendLine(pts[i - 1], pts[i]);
    return out;
  }

  let cur = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const ctrl = pts[i];
    const end = {
      x: (ctrl.x + pts[i + 1].x) * 0.5,
      y: (ctrl.y + pts[i + 1].y) * 0.5,
    };
    const approxLen = distPt(cur, ctrl) + distPt(ctrl, end);
    const steps = Math.max(2, Math.ceil(approxLen / maxSegPt));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const mt = 1 - t;
      out.push({
        x: mt * mt * cur.x + 2 * mt * t * ctrl.x + t * t * end.x,
        y: mt * mt * cur.y + 2 * mt * t * ctrl.y + t * t * end.y,
      });
    }
    cur = end;
  }
  appendLine(cur, pts[pts.length - 1]);
  return out;
}

// --- Distance & Circle-Segment Intersection Math for Two-Mode Eraser ---

function segToSegDist(a, b, c, d) {
  // Check proper intersection first
  const orient = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const onSeg = (p, q, r) =>
    q.x <= Math.max(p.x, r.x) + 1e-9 &&
    q.x >= Math.min(p.x, r.x) - 1e-9 &&
    q.y <= Math.max(p.y, r.y) + 1e-9 &&
    q.y >= Math.min(p.y, r.y) - 1e-9;

  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return 0;
  }
  if (Math.abs(o1) < 1e-9 && onSeg(a, c, b)) return 0;
  if (Math.abs(o2) < 1e-9 && onSeg(a, d, b)) return 0;
  if (Math.abs(o3) < 1e-9 && onSeg(c, a, d)) return 0;
  if (Math.abs(o4) < 1e-9 && onSeg(c, b, d)) return 0;

  return Math.min(
    perpDistToSegment(a, c, d),
    perpDistToSegment(b, c, d),
    perpDistToSegment(c, a, b),
    perpDistToSegment(d, a, b)
  );
}

/**
 * Given segment (a, b) and circle (center, r), returns the interval [t0, t1] subset of [0, 1]
 * where the segment is INSIDE the circle, or null if completely outside.
 */
function segmentInsideCircleInterval(a, b, center, r) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const fx = a.x - center.x;
  const fy = a.y - center.y;
  const A = dx * dx + dy * dy;
  if (A < 1e-12) {
    return fx * fx + fy * fy <= r * r ? [0, 1] : null;
  }
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t1 = (-B - sqrtD) / (2 * A);
  const t2 = (-B + sqrtD) / (2 * A);
  const lo = Math.max(0, t1);
  const hi = Math.min(1, t2);
  return hi > lo ? [lo, hi] : null;
}

/**
 * Subtracts a circle (center, r) from a polyline in PDF-point space, returning 0..N surviving polylines.
 * Uses exact quadratic circle-segment intersections so cuts land precisely on the circular boundary.
 */
function subtractCircleFromPolyline(pts, center, r) {
  if (pts.length < 2) {
    if (pts.length === 1 && distPt(pts[0], center) > r) return [pts];
    return [];
  }

  const pieces = [];
  let current = [];

  const pushPt = (p) => {
    if (!current.length || distPt(current[current.length - 1], p) > 1e-4) {
      current.push(p);
    }
  };
  const flush = () => {
    if (current.length >= 2) pieces.push(current);
    current = [];
  };

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const hit = segmentInsideCircleInterval(a, b, center, r);
    if (!hit) {
      pushPt(a);
      pushPt(b);
      continue;
    }
    const [t0, t1] = hit;
    if (t0 > 1e-6) {
      pushPt(a);
      pushPt({ x: a.x + (b.x - a.x) * t0, y: a.y + (b.y - a.y) * t0 });
      flush();
    } else {
      flush();
    }
    if (t1 < 1 - 1e-6) {
      pushPt({ x: a.x + (b.x - a.x) * t1, y: a.y + (b.y - a.y) * t1 });
      pushPt(b);
    }
  }
  flush();
  return pieces;
}

function polylineLength(pts) {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += distPt(pts[i - 1], pts[i]);
  return len;
}

function computeStrokeBBox(points, vw, vh) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    const x = p.x * vw;
    const y = p.y * vh;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function makeSubId(baseId, idx) {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `ann-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${baseId}-s${idx}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Applies either 'partial' (area/pixel vector splitting) or 'stroke' (whole-stroke Edge-style)
 * erasing across a page's annotations along eraser drag segment (segStart -> segEnd).
 */
export function eraseStrokes(
  annotations,
  segStart,
  segEnd,
  radiusPt = 16,
  mode = 'partial',
  vw = DEFAULT_PAGE_W,
  vh = DEFAULT_PAGE_H
) {
  if (!Array.isArray(annotations) || annotations.length === 0) {
    return { annotations: annotations || [], changed: false };
  }

  const e0 = toPt(segStart, vw, vh);
  const e1 = toPt(segEnd, vw, vh);
  const eMinX = Math.min(e0.x, e1.x);
  const eMaxX = Math.max(e0.x, e1.x);
  const eMinY = Math.min(e0.y, e1.y);
  const eMaxY = Math.max(e0.y, e1.y);
  const rBase = Math.max(2, Number(radiusPt) || 16);

  // Build swept circles along (e0 -> e1) for partial erasing so fast swipes leave zero gaps
  const sweepDist = distPt(e0, e1);
  const sweepSteps = Math.max(1, Math.ceil(sweepDist / Math.max(1.5, rBase * 0.35)));
  const sweepCenters = [];
  for (let s = 0; s <= sweepSteps; s++) {
    const t = sweepSteps === 0 ? 0 : s / sweepSteps;
    sweepCenters.push({ x: e0.x + (e1.x - e0.x) * t, y: e0.y + (e1.y - e0.y) * t });
  }

  let changed = false;
  const next = [];

  for (const ann of annotations) {
    if (ann.type !== 'draw' || !Array.isArray(ann.points) || ann.points.length === 0) {
      next.push(ann);
      continue;
    }

    const sw = Number(ann.strokeWidth) || 2.5;
    const hitR = rBase + sw * 0.45;
    const bbox = computeStrokeBBox(ann.points, vw, vh);

    // O(1) AABB reject
    if (
      bbox.maxX + hitR < eMinX ||
      bbox.minX - hitR > eMaxX ||
      bbox.maxY + hitR < eMinY ||
      bbox.minY - hitR > eMaxY
    ) {
      next.push(ann);
      continue;
    }

    const dot = Boolean(ann.isDot) || isStrokeDot(ann.points, vw, vh, sw);
    if (dot) {
      const c = toPt(dotCenter(ann.points), vw, vh);
      if (perpDistToSegment(c, e0, e1) <= hitR) {
        changed = true;
        continue; // Deleted
      }
      next.push(ann);
      continue;
    }

    if (mode === 'stroke') {
      const pts = flattenStrokeToPts(ann.points, vw, vh, Boolean(ann.smoothed), Math.max(2.5, rBase * 0.5));
      let hit = false;
      for (let i = 1; i < pts.length; i++) {
        if (segToSegDist(pts[i - 1], pts[i], e0, e1) <= hitR) {
          hit = true;
          break;
        }
      }
      if (hit) {
        changed = true;
        continue; // Delete whole stroke
      }
      next.push(ann);
      continue;
    }

    // Mode 'partial': exact geometric vector stroke splitting
    const dense = flattenStrokeToPts(ann.points, vw, vh, Boolean(ann.smoothed), Math.max(1.5, rBase * 0.25));
    let touched = false;
    for (let i = 1; i < dense.length; i++) {
      if (segToSegDist(dense[i - 1], dense[i], e0, e1) <= hitR) {
        touched = true;
        break;
      }
    }
    if (!touched) {
      next.push(ann);
      continue;
    }

    let pieces = [dense];
    for (const c of sweepCenters) {
      const nextPieces = [];
      for (const poly of pieces) {
        nextPieces.push(...subtractCircleFromPolyline(poly, c, hitR));
      }
      pieces = nextPieces;
      if (!pieces.length) break;
    }

    changed = true;
    const minDustLen = Math.max(0.4, sw * 0.2);
    let subIdx = 0;
    for (const poly of pieces) {
      const len = polylineLength(poly);
      if (len < minDustLen) continue; // Discard microscopic dust slivers
      // Lightly simplify flattened cut piece to keep PDF vectors compact while keeping exact endpoints
      const compact = rdpSimplifyPts(poly, 0.25);
      const normPts = compact.map((p) => toNorm(p, vw, vh));
      const pieceIsDot = isStrokeDot(normPts, vw, vh, sw);
      next.push({
        ...ann,
        id: subIdx === 0 ? ann.id : makeSubId(ann.id, subIdx),
        points: pieceIsDot ? [dotCenter(normPts)] : normPts,
        isDot: pieceIsDot,
        smoothed: false, // Flattened & exact-cut endpoints stay crisp without shrinking inward
      });
      subIdx += 1;
    }
  }

  return { annotations: next, changed };
}
