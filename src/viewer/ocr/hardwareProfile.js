// Low-End-First Hardware Profiler for Local On-Demand OCR & Math Recognition.
// Probes available browser hardware signals and recommends the safest, lightest
// execution tier so pre-2012 PCs & 4GB RAM laptops never freeze or OOM.

export function detectHardwareProfile({
  lowEndMode = false,
  deviceMemory = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined,
  hardwareConcurrency = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined,
  hasWebGpu = typeof navigator !== 'undefined' && Boolean(navigator.gpu),
} = {}) {
  const ramGb = Number(deviceMemory) || 4;
  const cores = Number(hardwareConcurrency) || 2;

  const isLowEnd = Boolean(lowEndMode) || ramGb <= 4 || cores <= 2;
  const isMidRange = !isLowEnd && (ramGb < 8 || cores < 6 || !hasWebGpu);

  if (isLowEnd) {
    return {
      tier: 'lite-cpu',
      isLowEnd: true,
      ramGb,
      cores,
      hasWebGpu,
      wasmThreads: 1, // Single-threaded WASM avoids COOP/COEP issues & CPU starvation on old dual-cores
      maxImageDim: 1280,
      maxMathTokens: 160,
      recommendedPack: 'ppocr-fa-en',
      recommendedMathPack: 'texo-math',
      recommendLocalBridge: false,
      idleDisposeMs: 30000,
    };
  }

  if (isMidRange) {
    return {
      tier: 'standard-cpu',
      isLowEnd: false,
      ramGb,
      cores,
      hasWebGpu,
      wasmThreads: 1,
      maxImageDim: 1800,
      maxMathTokens: 256,
      recommendedPack: 'ppocr-fa-en',
      recommendedMathPack: 'texo-math',
      recommendLocalBridge: ramGb >= 8,
      idleDisposeMs: 60000,
    };
  }

  return {
    tier: 'high-cpu',
    isLowEnd: false,
    ramGb,
    cores,
    hasWebGpu,
    wasmThreads: 1,
    maxImageDim: 2200,
    maxMathTokens: 320,
    recommendedPack: 'ppocr-fa-en',
    recommendedMathPack: 'texo-math',
    recommendLocalBridge: true,
    idleDisposeMs: 90000,
  };
}
