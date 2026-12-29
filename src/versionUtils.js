// Lightweight SemVer comparator for AlasPDF releases (e.g. v0.1.0-alpha.1 < v0.1.0-alpha.2 < v0.1.0 < v0.2.0)

export function parseVersion(raw) {
  const clean = String(raw || '').trim().replace(/^v/i, '');
  const [corePart, prePart = ''] = clean.split('-', 2);
  const core = corePart.split('.').map((n) => {
    const num = Number.parseInt(n, 10);
    return Number.isFinite(num) ? num : 0;
  });
  while (core.length < 3) core.push(0);
  const pre = prePart
    ? prePart.split('.').map((seg) => (/^\d+$/.test(seg) ? Number.parseInt(seg, 10) : seg.toLowerCase()))
    : [];
  return { core, pre };
}

// Returns >0 if a > b, <0 if a < b, 0 if equal
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa.core[i] || 0) - (pb.core[i] || 0);
    if (diff !== 0) return diff;
  }
  // Stable release (no pre-release tag) is greater than pre-release of the same core version
  if (pa.pre.length === 0 && pb.pre.length > 0) return 1;
  if (pa.pre.length > 0 && pb.pre.length === 0) return -1;
  const plen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < plen; i += 1) {
    const xa = pa.pre[i];
    const xb = pb.pre[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    if (xa === xb) continue;
    if (typeof xa === 'number' && typeof xb === 'number') return xa - xb;
    if (typeof xa === 'number') return -1;
    if (typeof xb === 'number') return 1;
    return xa < xb ? -1 : 1;
  }
  return 0;
}
