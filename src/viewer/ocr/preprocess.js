// Zero-Dependency TypedArray Image Preprocessing & Postprocessing for Local OCR & Math ONNX.
// Works seamlessly inside Web Workers, Sandboxed Iframes, and Node.js unit tests.

export const UNIMERNET_MEAN = 0.7931;
export const UNIMERNET_STD = 0.1738;

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

/**
 * Bilinear resize of RGBA Uint8ClampedArray / Uint8Array to target (dstW, dstH).
 */
export function resizeRgbaBilinear(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return new Uint8ClampedArray(src);
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * yRatio - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);

    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * xRatio - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const di = (y * dstW + x) * 4;
      dst[di]     = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11);
      dst[di + 1] = Math.round(src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11);
      dst[di + 2] = Math.round(src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11);
      dst[di + 3] = 255;
    }
  }
  return dst;
}

/**
 * Crops a normalized or pixel rectangle out of an RGBA image.
 */
export function cropRgba(src, srcW, srcH, x, y, w, h) {
  const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(y)));
  const cw = Math.max(1, Math.min(srcW - x0, Math.ceil(w)));
  const ch = Math.max(1, Math.min(srcH - y0, Math.ceil(h)));
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let row = 0; row < ch; row++) {
    const srcOff = ((y0 + row) * srcW + x0) * 4;
    out.set(src.subarray(srcOff, srcOff + cw * 4), row * cw * 4);
  }
  return { data: out, width: cw, height: ch };
}

/**
 * Light illumination / contrast normalization for uneven phone-camera page scans.
 */
export function normalizePageIllumination(rgba, width, height) {
  const out = new Uint8ClampedArray(rgba.length);
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor((width * height) / 40000));
  for (let i = 0; i < width * height; i += step) {
    const p = i * 4;
    const lum = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
    hist[lum]++;
  }
  let total = 0;
  for (let i = 0; i < 256; i++) total += hist[i];
  const lowTarget = total * 0.02;
  const highTarget = total * 0.96;
  let acc = 0;
  let pLow = 0;
  let pHigh = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= lowTarget) { pLow = i; break; }
  }
  acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= highTarget) { pHigh = i; break; }
  }
  const span = Math.max(28, pHigh - pLow);
  const scale = 255 / span;

  for (let i = 0; i < rgba.length; i += 4) {
    out[i]     = Math.max(0, Math.min(255, Math.round((rgba[i] - pLow) * scale)));
    out[i + 1] = Math.max(0, Math.min(255, Math.round((rgba[i + 1] - pLow) * scale)));
    out[i + 2] = Math.max(0, Math.min(255, Math.round((rgba[i + 2] - pLow) * scale)));
    out[i + 3] = 255;
  }
  return out;
}

/**
 * Prepares NCHW Float32 tensor [1, 3, H, W] for PP-OCR DBNet text detector.
 */
export function preparePpocrDetTensor(rgba, width, height, maxSide = 960) {
  let ratio = 1.0;
  if (Math.max(width, height) > maxSide) {
    ratio = maxSide / Math.max(width, height);
  }
  const resizeH = Math.max(32, Math.round((height * ratio) / 32) * 32);
  const resizeW = Math.max(32, Math.round((width * ratio) / 32) * 32);

  const resized = resizeRgbaBilinear(rgba, width, height, resizeW, resizeH);
  const plane = resizeW * resizeH;
  const tensor = new Float32Array(3 * plane);

  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    const r = resized[p] / 255;
    const g = resized[p + 1] / 255;
    const b = resized[p + 2] / 255;
    tensor[i]             = (b - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
    tensor[plane + i]     = (g - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    tensor[2 * plane + i] = (r - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
  }

  return {
    data: tensor,
    dims: [1, 3, resizeH, resizeW],
    resizeW,
    resizeH,
    scaleX: width / resizeW,
    scaleY: height / resizeH,
  };
}

/**
 * Fast Connected-Component Labeling on DBNet probability map [H * W] to extract
 * axis-aligned text line boxes with DBNet unclip expansion (zero OpenCV dependency!).
 */
export function extractBoxesFromDbMap(probMap, mapW, mapH, {
  thresh = 0.30,
  boxThresh = 0.45,
  unclipRatio = 1.5,
  minBoxPx = 4,
} = {}) {
  const n = mapW * mapH;
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const boxes = [];

  for (let y = 0; y < mapH; y++) {
    for (let x = 0; x < mapW; x++) {
      const start = y * mapW + x;
      if (visited[start] || probMap[start] < thresh) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;

      let minX = x, maxX = x, minY = y, maxY = y;
      let probSum = 0;
      let count = 0;

      while (head < tail) {
        const idx = queue[head++];
        const cx = idx % mapW;
        const cy = (idx - cx) / mapW;
        probSum += probMap[idx];
        count++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        if (cx > 0 && !visited[idx - 1] && probMap[idx - 1] >= thresh) { visited[idx - 1] = 1; queue[tail++] = idx - 1; }
        if (cx + 1 < mapW && !visited[idx + 1] && probMap[idx + 1] >= thresh) { visited[idx + 1] = 1; queue[tail++] = idx + 1; }
        if (cy > 0 && !visited[idx - mapW] && probMap[idx - mapW] >= thresh) { visited[idx - mapW] = 1; queue[tail++] = idx - mapW; }
        if (cy + 1 < mapH && !visited[idx + mapW] && probMap[idx + mapW] >= thresh) { visited[idx + mapW] = 1; queue[tail++] = idx + mapW; }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const score = probSum / Math.max(1, count);
      if (bw < minBoxPx || bh < minBoxPx || score < boxThresh) continue;

      const area = bw * bh;
      const perim = 2 * (bw + bh);
      const pad = Math.min(Math.max(2, (area * unclipRatio) / Math.max(1, perim) * 0.48), Math.max(bw, bh) * 0.45);
      const ex0 = Math.max(0, minX - pad * 1.15);
      const ey0 = Math.max(0, minY - pad * 0.85);
      const ex1 = Math.min(mapW, maxX + 1 + pad * 1.15);
      const ey1 = Math.min(mapH, maxY + 1 + pad * 0.85);

      boxes.push({
        x: ex0 / mapW,
        y: ey0 / mapH,
        w: (ex1 - ex0) / mapW,
        h: (ey1 - ey0) / mapH,
        score,
      });
    }
  }

  return boxes;
}

/**
 * Prepares NCHW Float32 tensor [1, 3, targetH, targetW] for PP-OCR recognition (height = 32 or 48).
 */
export function preparePpocrRecTensor(rgba, width, height, { targetH = 32, maxW = 640 } = {}) {
  const aspect = width / Math.max(1, height);
  const resizedW = Math.max(8, Math.min(maxW, Math.ceil(targetH * aspect)));
  const paddedW = Math.max(resizedW, Math.ceil(resizedW / 8) * 8);
  const resized = resizeRgbaBilinear(rgba, width, height, resizedW, targetH);

  const plane = targetH * paddedW;
  const tensor = new Float32Array(3 * plane);

  for (let y = 0; y < targetH; y++) {
    for (let x = 0; x < resizedW; x++) {
      const p = (y * resizedW + x) * 4;
      const idx = y * paddedW + x;
      tensor[idx]             = (resized[p + 2] / 255 - 0.5) / 0.5;
      tensor[plane + idx]     = (resized[p + 1] / 255 - 0.5) / 0.5;
      tensor[2 * plane + idx] = (resized[p] / 255 - 0.5) / 0.5;
    }
  }

  return {
    data: tensor,
    dims: [1, 3, targetH, paddedW],
  };
}

/**
 * Unified vision tensor preprocessor supporting ALL Math-to-LaTeX ONNX architectures:
 * - FormulaNet / Texo (`unimernet`): 384x384, grayscale-replicated, black pad (0), mean=0.7931, std=0.1738
 * - Pix2Text MFR 1.5 (`pix2text`):   384x384, white pad (255), mean=[0.5,0.5,0.5], std=[0.5,0.5,0.5]
 * - Texify / Donut (`donut`):        420x420, white pad (255), ImageNet mean/std
 */
export function prepareMathVisionTensor(rgba, width, height, {
  size = 384,
  mean = [UNIMERNET_MEAN, UNIMERNET_MEAN, UNIMERNET_MEAN],
  std = [UNIMERNET_STD, UNIMERNET_STD, UNIMERNET_STD],
  padColor = 0,
  grayscale = true,
  marginPad = 6,
} = {}) {
  const meanArr = Array.isArray(mean) ? mean : [mean, mean, mean];
  const stdArr = Array.isArray(std) ? std : [std, std, std];

  // 1) Flatten alpha onto white background & compute luminance for tight ink crop
  const flatRgb = new Uint8ClampedArray(width * height * 4);
  const gray = new Uint8Array(width * height);
  let minVal = 255;
  let maxVal = 0;

  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    const a = rgba[p + 3] / 255;
    const r = Math.round(rgba[p] * a + 255 * (1 - a));
    const g = Math.round(rgba[p + 1] * a + 255 * (1 - a));
    const b = Math.round(rgba[p + 2] * a + 255 * (1 - a));
    const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    gray[i] = lum;
    if (grayscale) {
      flatRgb[p] = lum;
      flatRgb[p + 1] = lum;
      flatRgb[p + 2] = lum;
    } else {
      flatRgb[p] = r;
      flatRgb[p + 1] = g;
      flatRgb[p + 2] = b;
    }
    flatRgb[p + 3] = 255;
    if (lum < minVal) minVal = lum;
    if (lum > maxVal) maxVal = lum;
  }

  // 2) crop_margin: find tight bounding box of min-max stretched ink pixels < 200
  let minX = width, minY = height, maxX = -1, maxY = -1;
  if (maxVal > minVal) {
    const inv = 255 / (maxVal - minVal);
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const norm = (gray[rowOff + x] - minVal) * inv;
        if (norm < 200) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  let cropX = 0, cropY = 0, cropW = width, cropH = height;
  if (maxX >= minX && maxY >= minY) {
    const pad = Math.max(4, Math.min(24, marginPad));
    cropX = Math.max(0, minX - pad);
    cropY = Math.max(0, minY - pad);
    cropW = Math.min(width - cropX, (maxX - minX + 1) + pad * 2);
    cropH = Math.min(height - cropY, (maxY - minY + 1) + pad * 2);
  }

  const cropped = cropRgba(flatRgb, width, height, cropX, cropY, cropW, cropH);

  // 3) Aspect-preserving resize to fit `size x size`
  const scale = size / Math.max(cropped.width, cropped.height);
  const dstW = Math.max(1, Math.min(size, Math.round(cropped.width * scale)));
  const dstH = Math.max(1, Math.min(size, Math.round(cropped.height * scale)));
  const resized = resizeRgbaBilinear(cropped.data, cropped.width, cropped.height, dstW, dstH);

  const padLeft = Math.floor((size - dstW) / 2);
  const padTop = Math.floor((size - dstH) / 2);

  // 4) Build NCHW Float32 tensor [1, 3, size, size] with exact per-channel pad fill & normalization
  const plane = size * size;
  const tensor = new Float32Array(3 * plane);
  const padNorm = padColor / 255;
  tensor.fill((padNorm - meanArr[0]) / stdArr[0], 0, plane);
  tensor.fill((padNorm - meanArr[1]) / stdArr[1], plane, 2 * plane);
  tensor.fill((padNorm - meanArr[2]) / stdArr[2], 2 * plane, 3 * plane);

  for (let y = 0; y < dstH; y++) {
    const outRow = (y + padTop) * size;
    const srcRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sp = (srcRow + x) * 4;
      const idx = outRow + (x + padLeft);
      tensor[idx]             = (resized[sp] / 255 - meanArr[0]) / stdArr[0];
      tensor[plane + idx]     = (resized[sp + 1] / 255 - meanArr[1]) / stdArr[1];
      tensor[2 * plane + idx] = (resized[sp + 2] / 255 - meanArr[2]) / stdArr[2];
    }
  }

  return {
    data: tensor,
    dims: [1, 3, size, size],
    cropBox: { x: cropX / width, y: cropY / height, w: cropW / width, h: cropH / height },
    empty: maxX < minX,
  };
}

/**
 * Exact JavaScript port of `alephpi/Texo` EvalMERImageProcessor (backwards-compatible export).
 */
export function prepareTexoMathTensor(rgba, width, height, size = 384) {
  return prepareMathVisionTensor(rgba, width, height, {
    size,
    mean: [UNIMERNET_MEAN, UNIMERNET_MEAN, UNIMERNET_MEAN],
    std: [UNIMERNET_STD, UNIMERNET_STD, UNIMERNET_STD],
    padColor: 0,
    grayscale: true,
    marginPad: 4,
  });
}
