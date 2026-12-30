// Pure-JS vector ink, stylus stabilizer, geometric snapping, Xournal++-style selection,
// and dual-mode vector eraser engine.
// All Euclidean math runs in isotropic PDF-point space (vw, vh) so circles & shapes never distort.

export const DEFAULT_PAGE_W = 595.28;
export const DEFAULT_PAGE_H = 841.89;

export const STABILIZER_PRESETS = {
  // Subtle polish only: removes 1px digitizer jitter and curves polylines into Beziers
  // while preserving tiny letter features like Persian 'س' / 'ش' teeth 100%.
  very_low: { lagPt: 1.4, minStepPt: 0.65, simplifyEps: 0.14, smoothPasses: 0, snapGeometry: false },
  low: { lagPt: 3.2, minStepPt: 0.85, simplifyEps: 0.28, smoothPasses: 1, snapGeometry: false },
  medium: { lagPt: 6.5, minStepPt: 1.1, simplifyEps: 0.5, smoothPasses: 1, snapGeometry: false },
  high: { lagPt: 12.0, minStepPt: 1.35, simplifyEps: 0.85, smoothPasses: 2, snapGeometry: false },
  // Strong stabilization + automatic straight line & geometric shape snapping (circles, rectangles, triangles).
  very_high: { lagPt: 22.0, minStepPt: 1.8, simplifyEps: 1.5, smoothPasses: 3, snapGeometry: true },
};

// Curated handwriting & calligraphy sweet-spot presets for Pen Pressure Sensitivity (PDF Annotator-style)
export const PRESSURE_PRESETS = [
  { id: 'subtle', value: 25 },
  { id: 'natural', value: 50 },
  { id: 'fountain', value: 72 },
  { id: 'calligraphy', value: 92 },
];

function roundP(p) {
  return Math.round(Math.max(0.04, Math.min(1, p)) * 1000) / 1000;
}

export function computePressureWidth(baseWidth, pressure, sensitivityPct = 50) {
  const base = Math.max(0.4, Number(baseWidth) || 2.5);
  const s = Math.max(0, Math.min(1, (Number(sensitivityPct) || 0) / 100));
  if (s <= 0.001 || typeof pressure !== 'number' || !Number.isFinite(pressure)) {
    return base;
  }
  const p = Math.max(0.04, Math.min(1, pressure));
  const pc = Math.pow(p, 0.85);
  const minFactor = 1 - 0.72 * s;
  const maxFactor = 1 + 0.95 * s;
  return Math.max(0.35, base * (minFactor + (maxFactor - minFactor) * pc));
}

export function drawCapsuleCanvas2D(ctx, ax, ay, ra, bx, by, rb) {
  const dx = bx - ax;
  const dy = by - ay;
  const d = Math.hypot(dx, dy);
  if (d <= Math.abs(ra - rb) + 1e-4) {
    const cx = ra >= rb ? ax : bx;
    const cy = ra >= rb ? ay : by;
    const r = Math.max(0.3, ra, rb);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const ang = Math.atan2(dy, dx);
  const cosPhi = Math.max(-1, Math.min(1, (ra - rb) / d));
  const phi = Math.acos(cosPhi);
  const aL = ang + phi;
  const aR = ang - phi;
  ctx.beginPath();
  ctx.arc(ax, ay, Math.max(0.25, ra), aL, aR, false);
  ctx.arc(bx, by, Math.max(0.25, rb), aR, aL, false);
  ctx.closePath();
  ctx.fill();
}

function toPt(p, vw, vh) {
  return typeof p.p === 'number'
    ? { x: p.x * vw, y: p.y * vh, p: p.p }
    : { x: p.x * vw, y: p.y * vh };
}

function toNorm(p, vw, vh) {
  const nx = Math.max(0, Math.min(1, p.x / vw));
  const ny = Math.max(0, Math.min(1, p.y / vh));
  return typeof p.p === 'number'
    ? { x: nx, y: ny, p: roundP(p.p) }
    : { x: nx, y: ny };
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

/**
 * Builds a pure straight horizontal highlighter stroke locked to `startY`.
 * Works identically for LTR English and RTL Persian drags, and emits a clean
 * single-point dot (never a zero-length vector) when tapped without dragging.
 */
export function buildHorizontalHighlightStroke(
  startX,
  startY,
  endX,
  vw = DEFAULT_PAGE_W,
  vh = DEFAULT_PAGE_H,
  strokeWidth = 16
) {
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  const sx = clamp01(startX);
  const ex = clamp01(endX);
  const sy = clamp01(startY);
  const dxPt = Math.abs(ex - sx) * (Number(vw) || DEFAULT_PAGE_W);
  const minDragPt = Math.max(2.0, (Number(strokeWidth) || 16) * 0.35);
  if (dxPt < minDragPt) {
    return { points: [{ x: sx, y: sy }], isDot: true, smoothed: false };
  }
  return { points: [{ x: sx, y: sy }, { x: ex, y: sy }], isDot: false, smoothed: false };
}

export function dotCenter(points) {
  if (!Array.isArray(points) || points.length === 0) return { x: 0.5, y: 0.5 };
  let sx = 0;
  let sy = 0;
  let sp = 0;
  let pCount = 0;
  for (const pt of points) {
    sx += pt.x;
    sy += pt.y;
    if (typeof pt.p === 'number') {
      sp += pt.p;
      pCount += 1;
    }
  }
  const out = { x: sx / points.length, y: sy / points.length };
  if (pCount > 0) out.p = roundP(sp / pCount);
  return out;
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
  return cos < cosThreshold;
}

function isMacroCorner(pts, idx, minArmPt = 12.0, cosThreshold = 0.35) {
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
  const n = pts.length;
  if (n <= 2 || eps <= 0) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  // O(n) monotonic sliding-window macro-corner detection (zero nested loops)
  const cumLen = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cumLen[i] = cumLen[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  const minArm = 14.0;
  const minArmCheck = minArm * 0.6;
  let backIdx = 0;
  let fwdIdx = 0;
  for (let i = 1; i < n - 1; i++) {
    const ci = cumLen[i];
    while (backIdx < i && ci - cumLen[backIdx + 1] >= minArm) backIdx += 1;
    if (fwdIdx < i) fwdIdx = i;
    while (fwdIdx < n - 1 && cumLen[fwdIdx] - ci < minArm) fwdIdx += 1;
    if (ci - cumLen[backIdx] >= minArmCheck && cumLen[fwdIdx] - ci >= minArmCheck) {
      if (isSharpCorner(pts[backIdx], pts[i], pts[fwdIdx], 0.2)) {
        keep[i] = 1;
      }
    }
  }

  const epsSq = eps * eps;
  function recurse(start, end) {
    if (end - start <= 1) return;
    const a = pts[start];
    const b = pts[end];
    const ax = a.x;
    const ay = a.y;
    const dx = b.x - ax;
    const dy = b.y - ay;
    const lenSq = dx * dx + dy * dy;
    let maxDistSq = -1;
    let maxIdx = -1;
    if (lenSq < 1e-9) {
      for (let i = start + 1; i < end; i++) {
        const px = pts[i].x - ax;
        const py = pts[i].y - ay;
        const dSq = px * px + py * py;
        if (dSq > maxDistSq) {
          maxDistSq = dSq;
          maxIdx = i;
        }
      }
    } else {
      const invLenSq = 1 / lenSq;
      for (let i = start + 1; i < end; i++) {
        const p = pts[i];
        let t = ((p.x - ax) * dx + (p.y - ay) * dy) * invLenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const ex = p.x - (ax + t * dx);
        const ey = p.y - (ay + t * dy);
        const dSq = ex * ex + ey * ey;
        if (dSq > maxDistSq) {
          maxDistSq = dSq;
          maxIdx = i;
        }
      }
    }
    if (maxDistSq > epsSq && maxIdx > start) {
      keep[maxIdx] = 1;
      recurse(start, maxIdx);
      recurse(maxIdx, end);
    }
  }

  let anchor = 0;
  for (let i = 1; i < n; i++) {
    if (keep[i]) {
      recurse(anchor, i);
      anchor = i;
    }
  }

  const out = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

/**
 * Geometric shape recognizer used by `very_high` stabilizer mode:
 * - Straight lines (with gentle horizontal/vertical axis alignment within ±4°)
 * - Closed circles & ellipses
 * - Closed triangles & rectangles
 */
export function snapGeometricShape(pts, vw, vh) {
  if (!Array.isArray(pts) || pts.length < 3) return null;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let totalLen = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) totalLen += distPt(pts[i - 1], p);
  }
  const boxW = maxX - minX;
  const boxH = maxY - minY;
  const diag = Math.hypot(boxW, boxH);
  if (diag < 12) return null;

  const first = pts[0];
  const last = pts[pts.length - 1];
  const chordLen = distPt(first, last);

  // 1) Straight line check
  if (chordLen >= 12 && totalLen <= chordLen * 1.18) {
    let maxDev = 0;
    for (const p of pts) {
      const d = perpDistToSegment(p, first, last);
      if (d > maxDev) maxDev = d;
    }
    if (maxDev <= Math.max(5.5, chordLen * 0.065)) {
      let end = { ...last };
      const ang = Math.abs(Math.atan2(end.y - first.y, end.x - first.x));
      const snapRad = (4.5 * Math.PI) / 180;
      if (ang < snapRad || Math.abs(ang - Math.PI) < snapRad) {
        end.y = first.y;
      } else if (Math.abs(ang - Math.PI * 0.5) < snapRad) {
        end.x = first.x;
      }
      return { points: [toNorm(first, vw, vh), toNorm(end, vw, vh)], smoothed: false, shapeKind: 'line' };
    }
  }

  // 2) Closed geometric shape checks (circle/ellipse, rectangle, triangle)
  const endGap = distPt(first, last);
  if (endGap <= Math.max(22, diag * 0.28) && boxW >= 12 && boxH >= 12) {
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    let rx = boxW * 0.5;
    let ry = boxH * 0.5;

    // 2a) Circle / Ellipse fit
    let radialErrSum = 0;
    for (const p of pts) {
      const normR = Math.hypot((p.x - cx) / rx, (p.y - cy) / ry);
      radialErrSum += Math.abs(normR - 1);
    }
    const meanRadialErr = radialErrSum / pts.length;
    if (meanRadialErr <= 0.145) {
      const ratio = rx / ry;
      if (ratio >= 0.82 && ratio <= 1.22) {
        const r = (rx + ry) * 0.5;
        rx = r;
        ry = r;
      }
      const steps = 48;
      const circlePts = [];
      for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        circlePts.push(toNorm({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry }, vw, vh));
      }
      return { points: circlePts, smoothed: true, shapeKind: 'ellipse' };
    }

    // 2b) Polygon (Rectangle / Triangle) fit via coarse RDP
    const closed = [...pts, first];
    const coarse = rdpSimplifyPts(closed, Math.max(7, diag * 0.065));
    // Remove closing duplicate for vertex count
    const verts = coarse.length > 1 && distPt(coarse[0], coarse[coarse.length - 1]) < Math.max(18, diag * 0.2)
      ? coarse.slice(0, -1)
      : coarse;

    if (verts.length === 4) {
      // Check if perimeter hugs the axis-aligned bounding rectangle
      let rectErrSum = 0;
      for (const p of pts) {
        const dEdge = Math.min(Math.abs(p.x - minX), Math.abs(p.x - maxX), Math.abs(p.y - minY), Math.abs(p.y - maxY));
        rectErrSum += dEdge;
      }
      if (rectErrSum / pts.length <= Math.max(5.5, diag * 0.06)) {
        const rectPts = [
          toNorm({ x: minX, y: minY }, vw, vh),
          toNorm({ x: maxX, y: minY }, vw, vh),
          toNorm({ x: maxX, y: maxY }, vw, vh),
          toNorm({ x: minX, y: maxY }, vw, vh),
          toNorm({ x: minX, y: minY }, vw, vh),
        ];
        return { points: rectPts, smoothed: false, shapeKind: 'rect' };
      }
    }

    if (verts.length === 3 || verts.length === 4) {
      const polyPts = [...verts, verts[0]].map((p) => toNorm(p, vw, vh));
      return { points: polyPts, smoothed: false, shapeKind: 'polygon' };
    }
  }

  return null;
}

export function refineStroke(normPoints, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H, strength = 'very_low') {
  if (!Array.isArray(normPoints) || normPoints.length <= 2) {
    return Array.isArray(normPoints)
      ? normPoints.map((p) => (typeof p.p === 'number' ? { x: p.x, y: p.y, p: p.p } : { x: p.x, y: p.y }))
      : [];
  }
  const preset = STABILIZER_PRESETS[strength] || STABILIZER_PRESETS.very_low;
  let pts = normPoints.map((p) => toPt(p, vw, vh));

  for (let pass = 0; pass < preset.smoothPasses; pass++) {
    const next = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      if (isMacroCorner(pts, i, 14.0, 0.35)) {
        next.push(pts[i]);
      } else {
        const blended = {
          x: 0.25 * pts[i - 1].x + 0.5 * pts[i].x + 0.25 * pts[i + 1].x,
          y: 0.25 * pts[i - 1].y + 0.5 * pts[i].y + 0.25 * pts[i + 1].y,
        };
        if (typeof pts[i].p === 'number') {
          const pPrev = typeof pts[i - 1].p === 'number' ? pts[i - 1].p : pts[i].p;
          const pNext = typeof pts[i + 1].p === 'number' ? pts[i + 1].p : pts[i].p;
          blended.p = 0.25 * pPrev + 0.5 * pts[i].p + 0.25 * pNext;
        }
        next.push(blended);
      }
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }

  pts = rdpSimplifyPts(pts, preset.simplifyEps);
  return pts.map((p) => toNorm(p, vw, vh));
}

export class StrokeStabilizer {
  constructor({
    enabled = true,
    strength = 'very_low',
    vw = DEFAULT_PAGE_W,
    vh = DEFAULT_PAGE_H,
    strokeWidth = 2.5,
    pressureEnabled = false,
    pressureSensitivity = 50,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.strength = STABILIZER_PRESETS[strength] ? strength : 'very_low';
    this.vw = vw || DEFAULT_PAGE_W;
    this.vh = vh || DEFAULT_PAGE_H;
    this.strokeWidth = Number(strokeWidth) || 2.5;
    this.preset = STABILIZER_PRESETS[this.strength];
    this.pressureEnabled = Boolean(pressureEnabled);
    this.pressureSensitivity = Math.max(0, Math.min(100, Number(pressureSensitivity) || 50));

    this.points = [];
    this.rawPointsPt = [];
    this._started = false;
    this._startX = 0;
    this._startY = 0;
    this._fx = 0;
    this._fy = 0;
    this._fp = 0.5;
    this._minP = 1;
    this._maxP = 0;
    this._sawNonDefaultP = false;
    this._prevRawX = 0;
    this._prevRawY = 0;
    this._lastRawX = 0;
    this._lastRawY = 0;
    this._lastEmitX = 0;
    this._lastEmitY = 0;
    this._maxRawSpreadSq = 0;
    this._collectRaw = Boolean(this.enabled && this.preset.snapGeometry);
    this._minStepSq = this.preset.minStepPt * this.preset.minStepPt;
  }

  _updatePressure(rawPressure, isPen = false) {
    if (!this.pressureEnabled) return null;
    if (typeof rawPressure !== 'number' || !Number.isFinite(rawPressure) || rawPressure <= 0) {
      return this._fp;
    }
    const clamped = Math.max(0.04, Math.min(1, rawPressure));
    if (isPen && Math.abs(clamped - 0.5) > 0.015) this._sawNonDefaultP = true;
    if (!this._started) {
      this._fp = clamped;
    } else {
      // Gentle EMA removes digitizer pressure jitter while keeping calligraphy nib response snappy
      this._fp += 0.38 * (clamped - this._fp);
    }
    if (this._fp < this._minP) this._minP = this._fp;
    if (this._fp > this._maxP) this._maxP = this._fp;
    return this._fp;
  }

  _hasVariablePressure() {
    if (!this.pressureEnabled || this.pressureSensitivity <= 0) return false;
    return this._sawNonDefaultP || (this._maxP - this._minP) > 0.025;
  }

  _makePt(x, y) {
    return this.pressureEnabled ? { x, y, p: roundP(this._fp) } : { x, y };
  }

  start(normPt, pressure = null, isPen = false) {
    const x = normPt.x;
    const y = normPt.y;
    const px = x * this.vw;
    const py = y * this.vh;
    this._fp = 0.5;
    this._minP = 1;
    this._maxP = 0;
    this._sawNonDefaultP = false;
    this._started = false;
    if (this.pressureEnabled) this._updatePressure(pressure, isPen);
    this._started = true;
    this._startX = px;
    this._startY = py;
    this._fx = px;
    this._fy = py;
    this._prevRawX = px;
    this._prevRawY = py;
    this._lastRawX = px;
    this._lastRawY = py;
    this._lastEmitX = px;
    this._lastEmitY = py;
    this._maxRawSpreadSq = 0;
    this.points = [this._makePt(x, y)];
    this.rawPointsPt = this._collectRaw ? [{ x: px, y: py }] : [];
    return this.points;
  }

  push(normPt, pressure = null, isPen = false) {
    if (!this._started) {
      this.start(normPt, pressure, isPen);
      return true;
    }
    if (this.pressureEnabled) this._updatePressure(pressure, isPen);
    const vw = this.vw;
    const vh = this.vh;
    const rawX = normPt.x * vw;
    const rawY = normPt.y * vh;
    const sdx = rawX - this._startX;
    const sdy = rawY - this._startY;
    const spreadSq = sdx * sdx + sdy * sdy;
    if (spreadSq > this._maxRawSpreadSq) this._maxRawSpreadSq = spreadSq;

    if (this._collectRaw) {
      const rdx = rawX - this._lastRawX;
      const rdy = rawY - this._lastRawY;
      if (rdx * rdx + rdy * rdy >= 0.25) {
        this.rawPointsPt.push({ x: rawX, y: rawY });
        this._lastRawX = rawX;
        this._lastRawY = rawY;
      }
    }

    if (!this.enabled) {
      const edx = rawX - this._lastEmitX;
      const edy = rawY - this._lastEmitY;
      if (edx * edx + edy * edy < 0.25) return false;
      this.points.push(this._makePt(normPt.x, normPt.y));
      this._lastEmitX = rawX;
      this._lastEmitY = rawY;
      return true;
    }

    const pdx = rawX - this._prevRawX;
    const pdy = rawY - this._prevRawY;
    const stepLen = Math.sqrt(pdx * pdx + pdy * pdy);
    this._prevRawX = rawX;
    this._prevRawY = rawY;
    const w = 1 - Math.exp(-stepLen / this.preset.lagPt);
    this._fx += w * (rawX - this._fx);
    this._fy += w * (rawY - this._fy);
    const edx = this._fx - this._lastEmitX;
    const edy = this._fy - this._lastEmitY;
    if (edx * edx + edy * edy >= this._minStepSq) {
      this.points.push(this._makePt(
        Math.max(0, Math.min(1, this._fx / vw)),
        Math.max(0, Math.min(1, this._fy / vh))
      ));
      this._lastEmitX = this._fx;
      this._lastEmitY = this._fy;
      return true;
    }
    return false;
  }

  finish(endNormPt = null, pressure = null, isPen = false) {
    if (!this._started) {
      return { points: [], isDot: false, smoothed: this.enabled, variableWidth: false, pressureSensitivity: this.pressureSensitivity };
    }

    // Ignore synthetic 0.0 pressure on pointerup; gently preserve last live pressure
    if (this.pressureEnabled && typeof pressure === 'number' && pressure > 0.02) {
      this._updatePressure(pressure, isPen);
    }

    const vw = this.vw;
    const vh = this.vh;
    if (endNormPt) {
      const endX = endNormPt.x * vw;
      const endY = endNormPt.y * vh;
      const sdx = endX - this._startX;
      const sdy = endY - this._startY;
      const spreadSq = sdx * sdx + sdy * sdy;
      if (spreadSq > this._maxRawSpreadSq) this._maxRawSpreadSq = spreadSq;
      if (this._collectRaw) {
        const rdx = endX - this._lastRawX;
        const rdy = endY - this._lastRawY;
        if (rdx * rdx + rdy * rdy >= 0.16) {
          this.rawPointsPt.push({ x: endX, y: endY });
          this._lastRawX = endX;
          this._lastRawY = endY;
        }
      }
    }

    const varW = this._hasVariablePressure();
    const stripIfUniform = (arr) => (varW ? arr : arr.map((pt) => ({ x: pt.x, y: pt.y })));

    const thresh = dotThresholdPt(this.strokeWidth);
    if (this._maxRawSpreadSq < thresh * thresh) {
      const cx = Math.max(0, Math.min(1, this._startX / vw));
      const cy = Math.max(0, Math.min(1, this._startY / vh));
      const center = varW ? { x: cx, y: cy, p: roundP(this._fp) } : { x: cx, y: cy };
      return {
        points: [center],
        isDot: true,
        smoothed: this.enabled,
        variableWidth: varW,
        pressureSensitivity: this.pressureSensitivity,
      };
    }

    // In `very_high` mode, check geometric shape/line recognition on raw trajectory first
    if (this._collectRaw) {
      const snapped = snapGeometricShape(this.rawPointsPt, vw, vh);
      if (snapped) {
        return {
          points: snapped.points,
          isDot: false,
          smoothed: snapped.smoothed,
          snappedShape: snapped.shapeKind,
          variableWidth: false,
          pressureSensitivity: this.pressureSensitivity,
        };
      }
    }

    if (endNormPt) {
      const endX = endNormPt.x * vw;
      const endY = endNormPt.y * vh;
      if (Math.hypot(endX - this._lastEmitX, endY - this._lastEmitY) >= 0.4) {
        if (this.enabled && this.preset.lagPt >= 4) {
          const midX = (this._fx + endX) * 0.5;
          const midY = (this._fy + endY) * 0.5;
          if (Math.hypot(midX - this._lastEmitX, midY - this._lastEmitY) >= 0.6) {
            this.points.push(this._makePt(
              Math.max(0, Math.min(1, midX / vw)),
              Math.max(0, Math.min(1, midY / vh))
            ));
          }
        }
        this.points.push(this._makePt(endNormPt.x, endNormPt.y));
      }
    }

    if (this.enabled && this.points.length >= 3) {
      const refined = refineStroke(this.points, vw, vh, this.strength);
      if (isStrokeDot(refined, vw, vh, this.strokeWidth)) {
        return {
          points: stripIfUniform([dotCenter(refined)]),
          isDot: true,
          smoothed: true,
          variableWidth: varW,
          pressureSensitivity: this.pressureSensitivity,
        };
      }
      return {
        points: stripIfUniform(refined),
        isDot: false,
        smoothed: true,
        variableWidth: varW,
        pressureSensitivity: this.pressureSensitivity,
      };
    }

    if (isStrokeDot(this.points, vw, vh, this.strokeWidth)) {
      return {
        points: stripIfUniform([dotCenter(this.points)]),
        isDot: true,
        smoothed: this.enabled,
        variableWidth: varW,
        pressureSensitivity: this.pressureSensitivity,
      };
    }
    return {
      points: stripIfUniform(this.points.slice()),
      isDot: false,
      smoothed: this.enabled,
      variableWidth: varW,
      pressureSensitivity: this.pressureSensitivity,
    };
  }
}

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

export function flattenStrokeToPts(normPoints, vw, vh, smoothed = false, maxSegPt = 2.0) {
  const pts = normPoints.map((p) => toPt(p, vw, vh));
  if (pts.length <= 1) return pts;
  const hasP = pts.some((pt) => typeof pt.p === 'number');

  const out = [pts[0]];
  const appendLine = (a, b) => {
    const d = distPt(a, b);
    const steps = Math.max(1, Math.ceil(d / maxSegPt));
    const pa = typeof a.p === 'number' ? a.p : 0.5;
    const pb = typeof b.p === 'number' ? b.p : 0.5;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const np = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (hasP) np.p = pa + (pb - pa) * t;
      out.push(np);
    }
  };

  if (!smoothed || pts.length < 3) {
    for (let i = 1; i < pts.length; i++) appendLine(pts[i - 1], pts[i]);
    return out;
  }

  let cur = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const ctrl = pts[i];
    const nxt = pts[i + 1];
    const end = {
      x: (ctrl.x + nxt.x) * 0.5,
      y: (ctrl.y + nxt.y) * 0.5,
    };
    const pCur = typeof cur.p === 'number' ? cur.p : 0.5;
    const pCtrl = typeof ctrl.p === 'number' ? ctrl.p : 0.5;
    const pNxt = typeof nxt.p === 'number' ? nxt.p : 0.5;
    const pEnd = (pCtrl + pNxt) * 0.5;
    if (hasP) end.p = pEnd;

    const approxLen = distPt(cur, ctrl) + distPt(ctrl, end);
    const steps = Math.max(2, Math.ceil(approxLen / maxSegPt));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const mt = 1 - t;
      const np = {
        x: mt * mt * cur.x + 2 * mt * t * ctrl.x + t * t * end.x,
        y: mt * mt * cur.y + 2 * mt * t * ctrl.y + t * t * end.y,
      };
      if (hasP) np.p = mt * mt * pCur + 2 * mt * t * pCtrl + t * t * pEnd;
      out.push(np);
    }
    cur = end;
  }
  appendLine(cur, pts[pts.length - 1]);
  return out;
}

// --- Xournal++-style Region Selection, Translation & Scaling ---

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

export function getAnnotationBounds(ann, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H) {
  if (!ann) return null;
  if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length >= 1) {
    const baseSw = Number(ann.strokeWidth) || 2.5;
    const maxSw = ann.variableWidth ? computePressureWidth(baseSw, 1, ann.pressureSensitivity ?? 50) : baseSw;
    const padX = Math.max(2, maxSw * 0.6) / vw;
    const padY = Math.max(2, maxSw * 0.6) / vh;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of ann.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return {
      minX: clamp01(minX - padX),
      minY: clamp01(minY - padY),
      maxX: clamp01(maxX + padX),
      maxY: clamp01(maxY + padY),
    };
  }
  if (ann.type === 'highlight' || ann.type === 'underline' || ann.type === 'strikeout') {
    const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rects) {
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w);
      maxY = Math.max(maxY, r.y + r.h);
    }
    return { minX, minY, maxX, maxY };
  }
  if (ann.type === 'shape' && (ann.shape === 'line' || ann.shape === 'arrow')) {
    const x1 = ann.x1 ?? ann.x;
    const y1 = ann.y1 ?? ann.y;
    const x2 = ann.x2 ?? (ann.x + ann.w);
    const y2 = ann.y2 ?? (ann.y + ann.h);
    const padX = 4 / vw;
    const padY = 4 / vh;
    return {
      minX: clamp01(Math.min(x1, x2) - padX),
      minY: clamp01(Math.min(y1, y2) - padY),
      maxX: clamp01(Math.max(x1, x2) + padX),
      maxY: clamp01(Math.max(y1, y2) + padY),
    };
  }
  if (ann.type === 'note') {
    const rx = 14 / vw;
    const ry = 14 / vh;
    return {
      minX: clamp01(ann.x - rx),
      minY: clamp01(ann.y - ry),
      maxX: clamp01(ann.x + rx),
      maxY: clamp01(ann.y + ry),
    };
  }
  if (typeof ann.x === 'number' && typeof ann.y === 'number') {
    const w = typeof ann.w === 'number' ? ann.w : 0.16;
    const h = typeof ann.h === 'number' ? ann.h : 0.04;
    return { minX: ann.x, minY: ann.y, maxX: clamp01(ann.x + w), maxY: clamp01(ann.y + h) };
  }
  return null;
}

export function computeGroupBounds(annotations, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let found = false;
  for (const ann of annotations) {
    const b = getAnnotationBounds(ann, vw, vh);
    if (!b) continue;
    found = true;
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return found ? { minX, minY, maxX, maxY } : null;
}

function rectsOverlap(a, b) {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function segmentIntersectsRect(a, b, r) {
  // Fast endpoint-inside check
  const inside = (p) => p.x >= r.minX && p.x <= r.maxX && p.y >= r.minY && p.y <= r.maxY;
  if (inside(a) || inside(b)) return true;
  if (Math.max(a.x, b.x) < r.minX || Math.min(a.x, b.x) > r.maxX || Math.max(a.y, b.y) < r.minY || Math.min(a.y, b.y) > r.maxY) {
    return false;
  }
  const tl = { x: r.minX, y: r.minY };
  const tr = { x: r.maxX, y: r.minY };
  const br = { x: r.maxX, y: r.maxY };
  const bl = { x: r.minX, y: r.maxY };
  return (
    segToSegDist(a, b, tl, tr) < 1e-6 ||
    segToSegDist(a, b, tr, br) < 1e-6 ||
    segToSegDist(a, b, br, bl) < 1e-6 ||
    segToSegDist(a, b, bl, tl) < 1e-6
  );
}

export function findAnnotationsInRect(annotations, rectNorm, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H) {
  const r = {
    minX: Math.min(rectNorm.x, rectNorm.x + rectNorm.w),
    minY: Math.min(rectNorm.y, rectNorm.y + rectNorm.h),
    maxX: Math.max(rectNorm.x, rectNorm.x + rectNorm.w),
    maxY: Math.max(rectNorm.y, rectNorm.y + rectNorm.h),
  };
  const hits = [];
  for (const ann of annotations) {
    const b = getAnnotationBounds(ann, vw, vh);
    if (!b || !rectsOverlap(b, r)) continue;
    if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length >= 2) {
      let intersects = false;
      for (let i = 1; i < ann.points.length; i++) {
        if (segmentIntersectsRect(ann.points[i - 1], ann.points[i], r)) {
          intersects = true;
          break;
        }
      }
      if (!intersects) continue;
    }
    hits.push(ann.id);
  }
  return hits;
}

export function translateAnnotation(ann, dx, dy) {
  const copy = { ...ann };
  if (copy.type === 'draw' && Array.isArray(copy.points)) {
    copy.points = copy.points.map((p) => (
      typeof p.p === 'number'
        ? { x: clamp01(p.x + dx), y: clamp01(p.y + dy), p: p.p }
        : { x: clamp01(p.x + dx), y: clamp01(p.y + dy) }
    ));
    return copy;
  }
  if (Array.isArray(copy.rects)) {
    copy.rects = copy.rects.map((r) => ({ x: clamp01(r.x + dx), y: clamp01(r.y + dy), w: r.w, h: r.h }));
  }
  if (typeof copy.x === 'number') copy.x = clamp01(copy.x + dx);
  if (typeof copy.y === 'number') copy.y = clamp01(copy.y + dy);
  if (typeof copy.x1 === 'number') copy.x1 = clamp01(copy.x1 + dx);
  if (typeof copy.y1 === 'number') copy.y1 = clamp01(copy.y1 + dy);
  if (typeof copy.x2 === 'number') copy.x2 = clamp01(copy.x2 + dx);
  if (typeof copy.y2 === 'number') copy.y2 = clamp01(copy.y2 + dy);
  return copy;
}

export function scaleAnnotationInGroup(ann, oldBox, newBox) {
  const oldW = Math.max(1e-5, oldBox.maxX - oldBox.minX);
  const oldH = Math.max(1e-5, oldBox.maxY - oldBox.minY);
  const newW = Math.max(0.01, newBox.maxX - newBox.minX);
  const newH = Math.max(0.01, newBox.maxY - newBox.minY);
  const sx = newW / oldW;
  const sy = newH / oldH;
  const mapX = (x) => clamp01(newBox.minX + (x - oldBox.minX) * sx);
  const mapY = (y) => clamp01(newBox.minY + (y - oldBox.minY) * sy);

  const copy = { ...ann };
  if (copy.type === 'draw' && Array.isArray(copy.points)) {
    copy.points = copy.points.map((p) => (
      typeof p.p === 'number'
        ? { x: mapX(p.x), y: mapY(p.y), p: p.p }
        : { x: mapX(p.x), y: mapY(p.y) }
    ));
    return copy;
  }
  if (Array.isArray(copy.rects)) {
    copy.rects = copy.rects.map((r) => ({
      x: mapX(r.x),
      y: mapY(r.y),
      w: Math.max(0.004, r.w * sx),
      h: Math.max(0.004, r.h * sy),
    }));
  }
  if (typeof copy.x === 'number') copy.x = mapX(copy.x);
  if (typeof copy.y === 'number') copy.y = mapY(copy.y);
  if (typeof copy.w === 'number') copy.w = Math.max(0.005, copy.w * sx);
  if (typeof copy.h === 'number') copy.h = Math.max(0.005, copy.h * sy);
  if (typeof copy.x1 === 'number') copy.x1 = mapX(copy.x1);
  if (typeof copy.y1 === 'number') copy.y1 = mapY(copy.y1);
  if (typeof copy.x2 === 'number') copy.x2 = mapX(copy.x2);
  if (typeof copy.y2 === 'number') copy.y2 = mapY(copy.y2);
  return copy;
}

// --- Cached BBox + 16x16 Spatial Grid + Direct Canvas2D Vector Renderer (O(1) Draw & Erase at 2,000+ Strokes) ---

const _boundsCache = new WeakMap();

export function getCachedBounds(ann, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H) {
  if (!ann) return null;
  const cached = _boundsCache.get(ann);
  if (cached && cached.vw === vw && cached.vh === vh) return cached.box;
  const box = getAnnotationBounds(ann, vw, vh);
  if (box) _boundsCache.set(ann, { vw, vh, box });
  return box;
}

export class PageSpatialGrid {
  constructor(cols = 16, rows = 16) {
    this.cols = cols;
    this.rows = rows;
    this.cells = new Array(cols * rows);
    for (let i = 0; i < this.cells.length; i++) this.cells[i] = [];
    this.annCells = new Map(); // ann.id -> Array<cellIdx>
    this.annById = new Map(); // ann.id -> ann
  }

  clear() {
    for (let i = 0; i < this.cells.length; i++) this.cells[i].length = 0;
    this.annCells.clear();
    this.annById.clear();
  }

  rebuild(annotations, vw, vh) {
    this.clear();
    for (let i = 0; i < annotations.length; i++) {
      this.insert(annotations[i], vw, vh);
    }
  }

  insert(ann, vw, vh) {
    if (!ann || !ann.id) return;
    if (this.annCells.has(ann.id)) this.remove(ann.id);
    const b = getCachedBounds(ann, vw, vh);
    if (!b) return;
    const c0 = Math.max(0, Math.min(this.cols - 1, Math.floor(b.minX * this.cols)));
    const c1 = Math.max(0, Math.min(this.cols - 1, Math.floor(b.maxX * this.cols)));
    const r0 = Math.max(0, Math.min(this.rows - 1, Math.floor(b.minY * this.rows)));
    const r1 = Math.max(0, Math.min(this.rows - 1, Math.floor(b.maxY * this.rows)));
    const indices = [];
    for (let r = r0; r <= r1; r++) {
      const rowOff = r * this.cols;
      for (let c = c0; c <= c1; c++) {
        const idx = rowOff + c;
        this.cells[idx].push(ann.id);
        indices.push(idx);
      }
    }
    this.annCells.set(ann.id, indices);
    this.annById.set(ann.id, ann);
  }

  remove(annId) {
    const indices = this.annCells.get(annId);
    if (!indices) return;
    for (let i = 0; i < indices.length; i++) {
      const cell = this.cells[indices[i]];
      const pos = cell.indexOf(annId);
      if (pos >= 0) {
        cell[pos] = cell[cell.length - 1];
        cell.pop();
      }
    }
    this.annCells.delete(annId);
    this.annById.delete(annId);
  }

  queryRect(minX, minY, maxX, maxY) {
    const c0 = Math.max(0, Math.min(this.cols - 1, Math.floor(minX * this.cols)));
    const c1 = Math.max(0, Math.min(this.cols - 1, Math.floor(maxX * this.cols)));
    const r0 = Math.max(0, Math.min(this.rows - 1, Math.floor(minY * this.rows)));
    const r1 = Math.max(0, Math.min(this.rows - 1, Math.floor(maxY * this.rows)));
    const seen = new Set();
    for (let r = r0; r <= r1; r++) {
      const rowOff = r * this.cols;
      for (let c = c0; c <= c1; c++) {
        const cell = this.cells[rowOff + c];
        for (let k = 0; k < cell.length; k++) seen.add(cell[k]);
      }
    }
    return seen;
  }
}

export function isCanvasVectorAnnotation(ann) {
  if (!ann) return false;
  return (
    ann.type === 'draw' ||
    ann.type === 'shape' ||
    ann.type === 'highlight' ||
    ann.type === 'underline' ||
    ann.type === 'strikeout'
  );
}

export function isHighlighterLayerAnnotation(ann) {
  if (!ann) return false;
  return ann.type === 'highlight' || (ann.type === 'draw' && Boolean(ann.isHighlighter));
}

const _varRenderCache = new WeakMap();

function getVariableRenderPts(ann, vw, vh, lowEnd) {
  const maxSeg = lowEnd ? 4.2 : 2.2;
  const cached = _varRenderCache.get(ann);
  if (cached && cached.vw === vw && cached.vh === vh && cached.maxSeg === maxSeg) {
    return cached.pts;
  }
  const pts = flattenStrokeToPts(ann.points, vw, vh, Boolean(ann.smoothed), maxSeg);
  _varRenderCache.set(ann, { vw, vh, maxSeg, pts });
  return pts;
}

export function drawAnnotationToCanvas2D(ctx, ann, vw, vh, { selected = false, lowEnd = false } = {}) {
  if (!ann) return;

  if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length >= 1) {
    const sw = Math.max(0.4, Number(ann.strokeWidth) || 2.5);
    const col = ann.color || '#1473e6';
    const rawOp = typeof ann.opacity === 'number' ? ann.opacity : 1;
    const op = ann.isHighlighter && lowEnd ? Math.min(0.42, rawOp) : rawOp;
    const isVar = Boolean(ann.variableWidth) && !ann.isHighlighter;
    const sens = ann.pressureSensitivity ?? 50;
    const dot = Boolean(ann.isDot) || isStrokeDot(ann.points, vw, vh, sw);

    ctx.save();
    if (dot) {
      const c = dotCenter(ann.points);
      const cx = c.x * vw;
      const cy = c.y * vh;
      const effSw = isVar ? computePressureWidth(sw, c.p ?? ann.points[0]?.p, sens) : sw;
      const r = Math.max(0.65, effSw * 0.5);
      ctx.globalAlpha = op;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      if (selected) {
        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = '#1473e6';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    if (isVar) {
      const dense = getVariableRenderPts(ann, vw, vh, lowEnd);
      const drawCapsules = (extraR) => {
        if (dense.length === 1) {
          const r = computePressureWidth(sw, dense[0].p, sens) * 0.5 + extraR;
          ctx.beginPath();
          ctx.arc(dense[0].x, dense[0].y, r, 0, Math.PI * 2);
          ctx.fill();
          return;
        }
        let prev = dense[0];
        let prevR = computePressureWidth(sw, prev.p, sens) * 0.5 + extraR;
        for (let i = 1; i < dense.length; i++) {
          const cur = dense[i];
          const curR = computePressureWidth(sw, cur.p, sens) * 0.5 + extraR;
          drawCapsuleCanvas2D(ctx, prev.x, prev.y, prevR, cur.x, cur.y, curR);
          prev = cur;
          prevR = curR;
        }
      };

      if (selected) {
        ctx.globalAlpha = 0.35;
        ctx.fillStyle = '#1473e6';
        drawCapsules(2.2);
      }
      ctx.globalAlpha = op;
      ctx.fillStyle = col;
      drawCapsules(0);
      ctx.restore();
      return;
    }

    const pts = ann.points;
    const tracePath = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x * vw, pts[0].y * vh);
      if (!ann.smoothed || pts.length < 3) {
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * vw, pts[i].y * vh);
        }
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const cx = pts[i].x * vw;
          const cy = pts[i].y * vh;
          const mx = (cx + pts[i + 1].x * vw) * 0.5;
          const my = (cy + pts[i + 1].y * vh) * 0.5;
          ctx.quadraticCurveTo(cx, cy, mx, my);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * vw, last.y * vh);
      }
    };

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (selected) {
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = '#1473e6';
      ctx.lineWidth = sw + 4;
      tracePath();
      ctx.stroke();
    }
    ctx.globalAlpha = op;
    ctx.strokeStyle = col;
    ctx.lineWidth = sw;
    tracePath();
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (ann.type === 'highlight') {
    const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
    ctx.save();
    ctx.fillStyle = ann.color || '#f59e0b';
    const rawOp = ann.opacity ?? 0.35;
    ctx.globalAlpha = lowEnd ? Math.min(0.35, rawOp) : rawOp;
    for (const r of rects) {
      ctx.fillRect(r.x * vw, r.y * vh, r.w * vw, r.h * vh);
    }
    if (selected && rects[0]) {
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = '#1473e6';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(rects[0].x * vw, rects[0].y * vh, rects[0].w * vw, rects[0].h * vh);
    }
    ctx.restore();
    return;
  }

  if (ann.type === 'underline' || ann.type === 'strikeout') {
    const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
    ctx.save();
    ctx.strokeStyle = ann.color || '#e11d48';
    ctx.lineWidth = ann.strokeWidth || 1.6;
    ctx.lineCap = 'round';
    for (const r of rects) {
      const y = (ann.type === 'underline' ? r.y + r.h : r.y + r.h * 0.5) * vh;
      ctx.beginPath();
      ctx.moveTo(r.x * vw, y);
      ctx.lineTo((r.x + r.w) * vw, y);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  if (ann.type === 'shape') {
    const sw = Math.max(1, Number(ann.strokeWidth) || 2);
    ctx.save();
    ctx.strokeStyle = ann.color || '#1473e6';
    ctx.lineWidth = sw;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (ann.shape === 'rect') {
      ctx.strokeRect(ann.x * vw, ann.y * vh, ann.w * vw, ann.h * vh);
    } else if (ann.shape === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(
        (ann.x + ann.w * 0.5) * vw,
        (ann.y + ann.h * 0.5) * vh,
        Math.max(0.5, ann.w * vw * 0.5),
        Math.max(0.5, ann.h * vh * 0.5),
        0,
        0,
        Math.PI * 2
      );
      ctx.stroke();
    } else {
      const x1 = (ann.x1 ?? ann.x) * vw;
      const y1 = (ann.y1 ?? ann.y) * vh;
      const x2 = (ann.x2 ?? (ann.x + ann.w)) * vw;
      const y2 = (ann.y2 ?? (ann.y + ann.h)) * vh;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (ann.shape === 'arrow') {
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const len = Math.max(8, sw * 4);
        ctx.beginPath();
        ctx.moveTo(x2 - len * Math.cos(ang - 0.52), y2 - len * Math.sin(ang - 0.52));
        ctx.lineTo(x2, y2);
        ctx.lineTo(x2 - len * Math.cos(ang + 0.52), y2 - len * Math.sin(ang + 0.52));
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

export function hitTestVectorAnnotationAt(annotations, nx, ny, vw = DEFAULT_PAGE_W, vh = DEFAULT_PAGE_H, candidateIds = null) {
  const px = nx * vw;
  const py = ny * vh;
  const pt = { x: px, y: py };
  // Search top-most first (reverse order)
  for (let i = annotations.length - 1; i >= 0; i--) {
    const ann = annotations[i];
    if (!isCanvasVectorAnnotation(ann)) continue;
    if (candidateIds && !candidateIds.has(ann.id)) continue;
    const b = getCachedBounds(ann, vw, vh);
    if (!b) continue;
    const padX = 10 / vw;
    const padY = 10 / vh;
    if (nx < b.minX - padX || nx > b.maxX + padX || ny < b.minY - padY || ny > b.maxY + padY) continue;

    if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length >= 1) {
      const sw = Math.max(0.4, Number(ann.strokeWidth) || 2.5);
      const hitR = Math.max(7, sw * 0.5 + 5);
      if (Boolean(ann.isDot) || isStrokeDot(ann.points, vw, vh, sw)) {
        const c = dotCenter(ann.points);
        if (Math.hypot(px - c.x * vw, py - c.y * vh) <= hitR) return ann;
      } else {
        for (let k = 1; k < ann.points.length; k++) {
          const a = { x: ann.points[k - 1].x * vw, y: ann.points[k - 1].y * vh };
          const bp = { x: ann.points[k].x * vw, y: ann.points[k].y * vh };
          if (perpDistToSegment(pt, a, bp) <= hitR) return ann;
        }
      }
    } else if (ann.type === 'shape') {
      const sw = Math.max(1, Number(ann.strokeWidth) || 2);
      const polys = shapeToPolylinesPt(ann, vw, vh, 6);
      if (polylinesHitSegment(polys, pt, pt, Math.max(7, sw * 0.5 + 5))) return ann;
    } else if (ann.type === 'underline' || ann.type === 'strikeout') {
      const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
      for (const r of rects) {
        const y = (ann.type === 'underline' ? r.y + r.h : r.y + r.h * 0.5) * vh;
        if (perpDistToSegment(pt, { x: r.x * vw, y }, { x: (r.x + r.w) * vw, y }) <= 8) return ann;
      }
    } else if (ann.type === 'highlight') {
      const rects = Array.isArray(ann.rects) && ann.rects.length ? ann.rects : [{ x: ann.x, y: ann.y, w: ann.w, h: ann.h }];
      for (const r of rects) {
        if (nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h) return ann;
      }
    }
  }
  return null;
}

// --- Distance & Circle-Segment Intersection Math for Two-Mode Eraser ---

function segToSegDist(a, b, c, d) {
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

function subtractCircleFromPolyline(pts, center, r) {
  if (pts.length < 2) {
    if (pts.length === 1 && distPt(pts[0], center) > r) return [pts];
    return [];
  }

  const cx = center.x;
  const cy = center.y;
  const cMinX = cx - r;
  const cMaxX = cx + r;
  const cMinY = cy - r;
  const cMaxY = cy + r;

  const pieces = [];
  let current = [];

  const pushPt = (p) => {
    const len = current.length;
    if (!len) {
      current.push(p);
      return;
    }
    const prev = current[len - 1];
    const dx = p.x - prev.x;
    const dy = p.y - prev.y;
    if (dx * dx + dy * dy > 1e-8) {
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
    if (
      (a.x > cMaxX && b.x > cMaxX) ||
      (a.x < cMinX && b.x < cMinX) ||
      (a.y > cMaxY && b.y > cMaxY) ||
      (a.y < cMinY && b.y < cMinY)
    ) {
      pushPt(a);
      pushPt(b);
      continue;
    }
    const hit = segmentInsideCircleInterval(a, b, center, r);
    if (!hit) {
      pushPt(a);
      pushPt(b);
      continue;
    }
    const [t0, t1] = hit;
    const interpCut = (t) => {
      const pt = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (typeof a.p === 'number' || typeof b.p === 'number') {
        const pa = typeof a.p === 'number' ? a.p : 0.5;
        const pb = typeof b.p === 'number' ? b.p : 0.5;
        pt.p = pa + (pb - pa) * t;
      }
      return pt;
    };
    if (t0 > 1e-6) {
      pushPt(a);
      pushPt(interpCut(t0));
      flush();
    } else {
      flush();
    }
    if (t1 < 1 - 1e-6) {
      pushPt(interpCut(t1));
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
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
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

function subdivideLinePts(a, b, maxSegPt = 2.5) {
  const d = distPt(a, b);
  const steps = Math.max(1, Math.ceil(d / maxSegPt));
  const out = [a];
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
  return out;
}

function segmentHitsFilledRectPt(e0, e1, minX, minY, maxX, maxY, pad) {
  const eMinX = Math.min(e0.x, e1.x);
  const eMaxX = Math.max(e0.x, e1.x);
  const eMinY = Math.min(e0.y, e1.y);
  const eMaxY = Math.max(e0.y, e1.y);
  if (maxX + pad < eMinX || minX - pad > eMaxX || maxY + pad < eMinY || minY - pad > eMaxY) {
    return false;
  }
  if (segmentIntersectsRect(e0, e1, { minX, minY, maxX, maxY })) return true;
  const tl = { x: minX, y: minY };
  const tr = { x: maxX, y: minY };
  const br = { x: maxX, y: maxY };
  const bl = { x: minX, y: maxY };
  return (
    segToSegDist(e0, e1, tl, tr) <= pad ||
    segToSegDist(e0, e1, tr, br) <= pad ||
    segToSegDist(e0, e1, br, bl) <= pad ||
    segToSegDist(e0, e1, bl, tl) <= pad
  );
}

function shapeToPolylinesPt(ann, vw, vh, maxSegPt = 2.5) {
  const sw = Math.max(1, Number(ann.strokeWidth) || 2);
  if (ann.shape === 'rect') {
    const x0 = (ann.x || 0) * vw;
    const y0 = (ann.y || 0) * vh;
    const x1 = ((ann.x || 0) + (ann.w || 0)) * vw;
    const y1 = ((ann.y || 0) + (ann.h || 0)) * vh;
    const corners = [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
      { x: x0, y: y0 },
    ];
    const poly = [corners[0]];
    for (let i = 1; i < corners.length; i++) {
      poly.push(...subdivideLinePts(corners[i - 1], corners[i], maxSegPt).slice(1));
    }
    return [poly];
  }
  if (ann.shape === 'ellipse') {
    const rx = Math.max(0.5, (ann.w || 0) * vw * 0.5);
    const ry = Math.max(0.5, (ann.h || 0) * vh * 0.5);
    const cx = ((ann.x || 0) + (ann.w || 0) * 0.5) * vw;
    const cy = ((ann.y || 0) + (ann.h || 0) * 0.5) * vh;
    const approxPerim = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
    const steps = Math.max(48, Math.min(180, Math.ceil(approxPerim / maxSegPt)));
    const poly = [];
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      poly.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
    }
    return [poly];
  }
  const x1 = (ann.x1 ?? ann.x ?? 0) * vw;
  const y1 = (ann.y1 ?? ann.y ?? 0) * vh;
  const x2 = (ann.x2 ?? ((ann.x || 0) + (ann.w || 0))) * vw;
  const y2 = (ann.y2 ?? ((ann.y || 0) + (ann.h || 0))) * vh;
  const shaft = subdivideLinePts({ x: x1, y: y1 }, { x: x2, y: y2 }, maxSegPt);
  if (ann.shape === 'arrow') {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = Math.max(8, sw * 4);
    const tip = { x: x2, y: y2 };
    const left = { x: x2 - len * Math.cos(ang - 0.52), y: y2 - len * Math.sin(ang - 0.52) };
    const right = { x: x2 - len * Math.cos(ang + 0.52), y: y2 - len * Math.sin(ang + 0.52) };
    const head = [
      ...subdivideLinePts(left, tip, maxSegPt),
      ...subdivideLinePts(tip, right, maxSegPt).slice(1),
    ];
    return [shaft, head];
  }
  return [shaft];
}

function polylinesHitSegment(polylines, e0, e1, hitR) {
  for (const pts of polylines) {
    if (pts.length === 1 && perpDistToSegment(pts[0], e0, e1) <= hitR) return true;
    for (let i = 1; i < pts.length; i++) {
      if (segToSegDist(pts[i - 1], pts[i], e0, e1) <= hitR) return true;
    }
  }
  return false;
}

function subtractSweepFromPolylines(polylines, sweepCenters, hitR) {
  let pieces = polylines;
  for (const c of sweepCenters) {
    const nextPieces = [];
    for (const poly of pieces) {
      nextPieces.push(...subtractCircleFromPolyline(poly, c, hitR));
    }
    pieces = nextPieces;
    if (!pieces.length) break;
  }
  return pieces;
}

function subtractHorizontalInterval(intervals, cutLo, cutHi) {
  const out = [];
  for (const [a, b] of intervals) {
    if (cutHi <= a || cutLo >= b) {
      out.push([a, b]);
    } else {
      if (cutLo > a) out.push([a, cutLo]);
      if (cutHi < b) out.push([cutHi, b]);
    }
  }
  return out;
}

function getDiscreteObjectRectPt(ann, vw, vh) {
  if (ann.type === 'text') {
    const fontSize = Math.max(8, Number(ann.fontSize) || 15);
    const lines = String(ann.text || ' ').split('\n');
    const maxChars = Math.max(1, ...lines.map((l) => l.length));
    const maxAllowedW = (typeof ann.w === 'number' ? ann.w : 0.45) * vw;
    const estW = Math.min(Math.max(maxAllowedW, fontSize * 3), Math.max(fontSize * 1.5, maxChars * fontSize * 0.62 + 8));
    const estH = Math.max(fontSize * 1.35, lines.length * fontSize * 1.35 + 4);
    const x0 = (ann.x || 0) * vw;
    const y0 = (ann.y || 0) * vh;
    return { minX: x0, minY: y0, maxX: x0 + estW, maxY: y0 + estH };
  }
  if (ann.type === 'stamp') {
    const x0 = (ann.x || 0) * vw;
    const y0 = (ann.y || 0) * vh;
    const w = (ann.w || 0.22) * vw;
    const h = (ann.h || 0.065) * vh;
    return { minX: x0, minY: y0, maxX: x0 + w, maxY: y0 + h };
  }
  if (ann.type === 'redact' || ann.type === 'image' || ann.type === 'signature' || ann.type === 'math') {
    const x0 = (ann.x || 0) * vw;
    const y0 = (ann.y || 0) * vh;
    const w = Math.max(4, (ann.w || 0) * vw);
    const h = Math.max(4, (ann.h || 0) * vh);
    return { minX: x0, minY: y0, maxX: x0 + w, maxY: y0 + h };
  }
  return null;
}

const _flatStrokeCache = new WeakMap();

function getFlattenedStrokePts(ann, vw, vh, maxSegPt) {
  if (!ann.smoothed || ann.points.length < 3) {
    // Analytically exact line-circle intersection needs zero straight-segment subdivision
    const out = new Array(ann.points.length);
    for (let i = 0; i < ann.points.length; i++) {
      const src = ann.points[i];
      out[i] = typeof src.p === 'number'
        ? { x: src.x * vw, y: src.y * vh, p: src.p }
        : { x: src.x * vw, y: src.y * vh };
    }
    return out;
  }
  const cached = _flatStrokeCache.get(ann);
  if (cached && cached.vw === vw && cached.vh === vh && cached.maxSegPt <= maxSegPt + 0.01) {
    return cached.pts;
  }
  const pts = flattenStrokeToPts(ann.points, vw, vh, true, maxSegPt);
  _flatStrokeCache.set(ann, { vw, vh, maxSegPt, pts });
  return pts;
}

export function eraseStrokes(
  annotations,
  segStart,
  segEnd,
  radiusPt = 16,
  mode = 'partial',
  vw = DEFAULT_PAGE_W,
  vh = DEFAULT_PAGE_H,
  candidateIds = null
) {
  if (!Array.isArray(annotations) || annotations.length === 0) {
    return {
      annotations: annotations || [],
      changed: false,
      dirtyBoundsPt: null,
      vectorDirty: false,
      hlDirty: false,
      domDirty: false,
    };
  }

  const e0 = toPt(segStart, vw, vh);
  const e1 = toPt(segEnd, vw, vh);
  const eMinX = Math.min(e0.x, e1.x);
  const eMaxX = Math.max(e0.x, e1.x);
  const eMinY = Math.min(e0.y, e1.y);
  const eMaxY = Math.max(e0.y, e1.y);
  const rBase = Math.max(1, Number(radiusPt) || 16);

  const sweepDist = distPt(e0, e1);
  const sweepSteps = Math.max(1, Math.ceil(sweepDist / Math.max(0.75, rBase * 0.35)));
  const sweepCenters = [];
  for (let s = 0; s <= sweepSteps; s++) {
    const t = sweepSteps === 0 ? 0 : s / sweepSteps;
    sweepCenters.push({ x: e0.x + (e1.x - e0.x) * t, y: e0.y + (e1.y - e0.y) * t });
  }

  let changed = false;
  let vectorDirty = false;
  let hlDirty = false;
  let domDirty = false;
  const addedIds = [];
  let dMinX = Infinity;
  let dMinY = Infinity;
  let dMaxX = -Infinity;
  let dMaxY = -Infinity;

  const markDirtyBox = (minX, minY, maxX, maxY, pad = 2) => {
    if (minX - pad < dMinX) dMinX = minX - pad;
    if (minY - pad < dMinY) dMinY = minY - pad;
    if (maxX + pad > dMaxX) dMaxX = maxX + pad;
    if (maxY + pad > dMaxY) dMaxY = maxY + pad;
  };
  const markAnnLayer = (ann, pad = 3) => {
    if (isHighlighterLayerAnnotation(ann)) hlDirty = true;
    else if (isCanvasVectorAnnotation(ann)) vectorDirty = true;
    else domDirty = true;
    const b = getCachedBounds(ann, vw, vh);
    if (b) markDirtyBox(b.minX * vw, b.minY * vh, b.maxX * vw, b.maxY * vh, pad);
  };

  const next = [];

  for (let idx = 0; idx < annotations.length; idx++) {
    const ann = annotations[idx];
    if (candidateIds && !candidateIds.has(ann.id)) {
      next.push(ann);
      continue;
    }

    // 1) Freehand Pen & Vector Highlighter strokes
    if (ann.type === 'draw' && Array.isArray(ann.points) && ann.points.length > 0) {
      const sw = Number(ann.strokeWidth) || 2.5;
      const effSw = ann.variableWidth ? computePressureWidth(sw, 1, ann.pressureSensitivity ?? 50) : sw;
      const hitR = rBase + effSw * 0.45;
      const cb = getCachedBounds(ann, vw, vh);
      if (cb) {
        if (
          cb.maxX * vw + hitR < eMinX ||
          cb.minX * vw - hitR > eMaxX ||
          cb.maxY * vh + hitR < eMinY ||
          cb.minY * vh - hitR > eMaxY
        ) {
          next.push(ann);
          continue;
        }
      }

      const dot = Boolean(ann.isDot) || isStrokeDot(ann.points, vw, vh, sw);
      if (dot) {
        const c = toPt(dotCenter(ann.points), vw, vh);
        if (perpDistToSegment(c, e0, e1) <= hitR) {
          changed = true;
          markAnnLayer(ann, sw + 4);
          continue;
        }
        next.push(ann);
        continue;
      }

      if (mode === 'stroke') {
        const pts = getFlattenedStrokePts(ann, vw, vh, Math.max(2.5, rBase * 0.5));
        if (polylinesHitSegment([pts], e0, e1, hitR)) {
          changed = true;
          markAnnLayer(ann, sw + 4);
          continue;
        }
        next.push(ann);
        continue;
      }

      const dense = getFlattenedStrokePts(ann, vw, vh, Math.max(1.5, rBase * 0.25));
      if (!polylinesHitSegment([dense], e0, e1, hitR)) {
        next.push(ann);
        continue;
      }

      const pieces = subtractSweepFromPolylines([dense], sweepCenters, hitR);
      changed = true;
      markAnnLayer(ann, sw + 4);
      markDirtyBox(eMinX, eMinY, eMaxX, eMaxY, hitR + sw + 4);
      const minDustLen = Math.max(0.4, sw * 0.2);
      let subIdx = 0;
      for (const poly of pieces) {
        const len = polylineLength(poly);
        if (len < minDustLen) continue;
        const compact = rdpSimplifyPts(poly, 0.25);
        const normPts = compact.map((p) => toNorm(p, vw, vh));
        const pieceIsDot = isStrokeDot(normPts, vw, vh, sw);
        const pieceId = subIdx === 0 ? ann.id : makeSubId(ann.id, subIdx);
        if (subIdx > 0) addedIds.push(pieceId);
        next.push({
          ...ann,
          id: pieceId,
          points: pieceIsDot ? [dotCenter(normPts)] : normPts,
          isDot: pieceIsDot,
          smoothed: false,
        });
        subIdx += 1;
      }
      continue;
    }

    // 2) Geometric Shapes (rect, ellipse/circle, line, arrow) — fast O(1) AABB reject before tessellation
    if (ann.type === 'shape') {
      const sw = Math.max(1, Number(ann.strokeWidth) || 2);
      const hitR = rBase + sw * 0.5;
      const shapePad = hitR + (ann.shape === 'arrow' ? Math.max(8, sw * 4) : 2);
      const cb = getCachedBounds(ann, vw, vh);
      if (cb) {
        if (
          cb.maxX * vw + shapePad < eMinX ||
          cb.minX * vw - shapePad > eMaxX ||
          cb.maxY * vh + shapePad < eMinY ||
          cb.minY * vh - shapePad > eMaxY
        ) {
          next.push(ann);
          continue;
        }
      }
      const polylines = shapeToPolylinesPt(ann, vw, vh, Math.max(1.5, rBase * 0.25));
      if (!polylinesHitSegment(polylines, e0, e1, hitR)) {
        next.push(ann);
        continue;
      }
      changed = true;
      markAnnLayer(ann, shapePad + 4);
      if (mode === 'stroke') {
        continue;
      }
      // Partial / Area eraser carves directly into the shape outline and preserves remaining vector arcs/edges
      let pieces = subtractSweepFromPolylines(polylines, sweepCenters, hitR);
      // For closed shapes (rect / ellipse), stitch first & last piece when both touch the synthetic seam point
      if ((ann.shape === 'rect' || ann.shape === 'ellipse') && pieces.length >= 2) {
        const first = pieces[0];
        const last = pieces[pieces.length - 1];
        if (distPt(last[last.length - 1], first[0]) < 0.75) {
          pieces = [[...last, ...first.slice(1)], ...pieces.slice(1, -1)];
        }
      }
      const minDustLen = Math.max(0.6, sw * 0.25);
      let subIdx = 0;
      for (const poly of pieces) {
        if (polylineLength(poly) < minDustLen) continue;
        const compact = rdpSimplifyPts(poly, 0.25);
        const normPts = compact.map((p) => toNorm(p, vw, vh));
        const pieceIsDot = isStrokeDot(normPts, vw, vh, sw);
        const pieceId = subIdx === 0 ? ann.id : makeSubId(ann.id, subIdx);
        if (subIdx > 0) addedIds.push(pieceId);
        next.push({
          id: pieceId,
          type: 'draw',
          color: ann.color || '#1473e6',
          opacity: typeof ann.opacity === 'number' ? ann.opacity : 1,
          strokeWidth: sw,
          points: pieceIsDot ? [dotCenter(normPts)] : normPts,
          isDot: pieceIsDot,
          smoothed: false,
        });
        subIdx += 1;
      }
      continue;
    }

    // 3) Underline & Strikeout markups
    if (ann.type === 'underline' || ann.type === 'strikeout') {
      const sw = Number(ann.strokeWidth) || 1.6;
      const hitR = rBase + sw * 0.5;
      const cb = getCachedBounds(ann, vw, vh);
      if (cb && (cb.maxX * vw + hitR < eMinX || cb.minX * vw - hitR > eMaxX || cb.maxY * vh + hitR < eMinY || cb.minY * vh - hitR > eMaxY)) {
        next.push(ann);
        continue;
      }
      const rects = Array.isArray(ann.rects) && ann.rects.length
        ? ann.rects
        : (typeof ann.x === 'number' ? [{ x: ann.x, y: ann.y, w: ann.w || 0, h: ann.h || 0 }] : []);
      if (!rects.length) {
        next.push(ann);
        continue;
      }
      let anyHit = false;
      const lineSpecs = rects.map((r) => {
        const yPt = (ann.type === 'underline' ? r.y + r.h : r.y + r.h * 0.5) * vh;
        const a = { x: r.x * vw, y: yPt };
        const b = { x: (r.x + r.w) * vw, y: yPt };
        const hit = segToSegDist(a, b, e0, e1) <= hitR;
        if (hit) anyHit = true;
        return { r, a, b, hit };
      });
      if (!anyHit) {
        next.push(ann);
        continue;
      }
      changed = true;
      markAnnLayer(ann, sw + 4);
      if (mode === 'stroke') {
        continue;
      }
      const remainingRects = [];
      const minKeepPt = Math.max(1.5, sw);
      for (const spec of lineSpecs) {
        if (!spec.hit) {
          remainingRects.push(spec.r);
          continue;
        }
        const pieces = subtractSweepFromPolylines([[spec.a, spec.b]], sweepCenters, hitR);
        for (const poly of pieces) {
          const xLo = Math.min(poly[0].x, poly[poly.length - 1].x);
          const xHi = Math.max(poly[0].x, poly[poly.length - 1].x);
          if (xHi - xLo >= minKeepPt) {
            remainingRects.push({
              x: clamp01(xLo / vw),
              y: spec.r.y,
              w: clamp01((xHi - xLo) / vw),
              h: spec.r.h,
            });
          }
        }
      }
      if (remainingRects.length > 0) {
        next.push({ ...ann, rects: remainingRects });
      }
      continue;
    }

    // 4) Legacy / Text-selection rectangular Highlights
    if (ann.type === 'highlight') {
      const cb = getCachedBounds(ann, vw, vh);
      if (cb && (cb.maxX * vw + rBase < eMinX || cb.minX * vw - rBase > eMaxX || cb.maxY * vh + rBase < eMinY || cb.minY * vh - rBase > eMaxY)) {
        next.push(ann);
        continue;
      }
      const rects = Array.isArray(ann.rects) && ann.rects.length
        ? ann.rects
        : (typeof ann.x === 'number' ? [{ x: ann.x, y: ann.y, w: ann.w || 0, h: ann.h || 0 }] : []);
      if (!rects.length) {
        next.push(ann);
        continue;
      }
      let anyHit = false;
      const rectSpecs = rects.map((r) => {
        const x0 = r.x * vw;
        const y0 = r.y * vh;
        const x1 = (r.x + r.w) * vw;
        const y1 = (r.y + r.h) * vh;
        const hit = segmentHitsFilledRectPt(e0, e1, x0, y0, x1, y1, rBase);
        if (hit) anyHit = true;
        return { r, x0, y0, x1, y1, hit };
      });
      if (!anyHit) {
        next.push(ann);
        continue;
      }
      changed = true;
      markAnnLayer(ann, 4);
      if (mode === 'stroke') {
        continue;
      }
      const remainingRects = [];
      for (const spec of rectSpecs) {
        if (!spec.hit) {
          remainingRects.push(spec.r);
          continue;
        }
        let intervals = [[spec.x0, spec.x1]];
        for (const c of sweepCenters) {
          if (c.y + rBase >= spec.y0 && c.y - rBase <= spec.y1) {
            intervals = subtractHorizontalInterval(intervals, c.x - rBase, c.x + rBase);
            if (!intervals.length) break;
          }
        }
        for (const [xLo, xHi] of intervals) {
          if (xHi - xLo >= 2) {
            remainingRects.push({
              x: clamp01(xLo / vw),
              y: spec.r.y,
              w: clamp01((xHi - xLo) / vw),
              h: spec.r.h,
            });
          }
        }
      }
      if (remainingRects.length > 0) {
        next.push({ ...ann, rects: remainingRects });
      }
      continue;
    }

    // 5) Sticky Notes (pin circle)
    if (ann.type === 'note' && typeof ann.x === 'number' && typeof ann.y === 'number') {
      const center = { x: ann.x * vw, y: ann.y * vh };
      if (perpDistToSegment(center, e0, e1) <= rBase + 14) {
        changed = true;
        domDirty = true;
        continue;
      }
      next.push(ann);
      continue;
    }

    // 6) Discrete object annotations (text, redact, stamp, image, signature)
    const objBox = getDiscreteObjectRectPt(ann, vw, vh);
    if (objBox && segmentHitsFilledRectPt(e0, e1, objBox.minX, objBox.minY, objBox.maxX, objBox.maxY, rBase)) {
      changed = true;
      domDirty = true;
      continue;
    }

    next.push(ann);
  }

  return {
    annotations: next,
    changed,
    addedIds,
    dirtyBoundsPt: dMinX < dMaxX && dMinY < dMaxY ? { minX: dMinX, minY: dMinY, maxX: dMaxX, maxY: dMaxY } : null,
    vectorDirty,
    hlDirty,
    domDirty,
  };
}
