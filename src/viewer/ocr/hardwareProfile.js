// Low-End-First 5-Tier Hardware Profiler for Local On-Demand OCR & Math Recognition.
// Probes browser hardware signals (while accounting for Chromium's 8 GB deviceMemory cap)
// and maps each tier to safe memory limits and optimal downloadable ONNX packs.

export const HARDWARE_TIERS = ['ultra-low', 'low', 'balanced', 'high', 'workstation'];

export const TIER_PROFILES = {
  'ultra-low': {
    id: 'ultra-low',
    tier: 'lite-cpu', // preserved backwards-compatible alias
    isLowEnd: true,
    wasmThreads: 1,
    maxImageDim: 1024,
    detMaxSide: 640,
    maxMathTokens: 144,
    enableCpuMemArena: false,
    mutualEviction: true,
    recommendedPack: 'ppocr-fa-lite',
    recommendedMathPack: 'texo-math',
    recommendLocalBridge: false,
    idleDisposeMs: 25000,
  },
  low: {
    id: 'low',
    tier: 'lite-cpu',
    isLowEnd: true,
    wasmThreads: 1,
    maxImageDim: 1280,
    detMaxSide: 768,
    maxMathTokens: 180,
    enableCpuMemArena: false,
    mutualEviction: true,
    recommendedPack: 'ppocr-fa-en',
    recommendedMathPack: 'pix2text-mfr-fp16',
    recommendLocalBridge: false,
    idleDisposeMs: 35000,
  },
  balanced: {
    id: 'balanced',
    tier: 'standard-cpu',
    isLowEnd: false,
    wasmThreads: 1,
    maxImageDim: 1800,
    detMaxSide: 960,
    maxMathTokens: 256,
    enableCpuMemArena: true,
    mutualEviction: false,
    recommendedPack: 'ppocr-fa-en',
    recommendedMathPack: 'pix2text-mfr-fp32',
    recommendLocalBridge: true,
    idleDisposeMs: 60000,
  },
  high: {
    id: 'high',
    tier: 'high-cpu',
    isLowEnd: false,
    wasmThreads: 1,
    maxImageDim: 2200,
    detMaxSide: 1280,
    maxMathTokens: 320,
    enableCpuMemArena: true,
    mutualEviction: false,
    recommendedPack: 'ppocr-v5-pro',
    recommendedMathPack: 'texify-int8',
    recommendLocalBridge: true,
    idleDisposeMs: 90000,
  },
  workstation: {
    id: 'workstation',
    tier: 'high-cpu',
    isLowEnd: false,
    wasmThreads: 1,
    maxImageDim: 2400,
    detMaxSide: 1280,
    maxMathTokens: 384,
    enableCpuMemArena: true,
    mutualEviction: false,
    recommendedPack: 'ppocr-v5-pro',
    recommendedMathPack: 'texify-int8',
    recommendLocalBridge: true,
    idleDisposeMs: 120000,
  },
};

export function detectHardwareProfile({
  lowEndMode = false,
  tierOverride = 'auto',
  deviceMemory = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined,
  hardwareConcurrency = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined,
  hasWebGpu = typeof navigator !== 'undefined' && Boolean(navigator.gpu),
} = {}) {
  const ramGb = Number(deviceMemory) || 4;
  const cores = Number(hardwareConcurrency) || 2;

  let hardwareTier;
  if (tierOverride && tierOverride !== 'auto' && TIER_PROFILES[tierOverride]) {
    hardwareTier = tierOverride;
  } else if (Boolean(lowEndMode) || ramGb <= 2 || (ramGb <= 4 && cores <= 2)) {
    hardwareTier = 'ultra-low';
  } else if (ramGb <= 4 || cores <= 4) {
    hardwareTier = 'low';
  } else if (ramGb >= 8 && (cores >= 8 || hasWebGpu)) {
    hardwareTier = 'high';
  } else {
    hardwareTier = 'balanced';
  }

  const base = TIER_PROFILES[hardwareTier] || TIER_PROFILES.low;
  return {
    ...base,
    hardwareTier,
    ramGb,
    cores,
    hasWebGpu,
  };
}
