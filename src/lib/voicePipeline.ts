import {
  GtcrnWorkletNode,
  RnnoiseWorkletNode,
  loadGtcrn,
  loadRnnoise,
} from "@sapphi-red/web-noise-suppressor";
import rnnoiseWorkletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";
import gtcrnWorkletUrl from "@sapphi-red/web-noise-suppressor/gtcrnWorklet.js?url";
import gtcrnWasmUrl from "@sapphi-red/web-noise-suppressor/gtcrn.wasm?url";

export type NoiseSuppressionMode = "rnnoise" | "gtcrn" | "browser" | "off";

export interface VoicePipelineOptions {
  noiseSuppressionMode: NoiseSuppressionMode;
  micGain: number;
  vadThreshold: number;
  gateEnabled: boolean;
  onGateChange?: (open: boolean) => void;
  onLog?: (msg: string) => void;
}

export interface VoicePipeline {
  ctx: AudioContext;
  outputStream: MediaStream;
  preGateAnalyser: AnalyserNode;
  postGateAnalyser: AnalyserNode;
  activeMode: NoiseSuppressionMode;
  isGateOpen: () => boolean;
  setMicGain: (gain: number) => void;
  setGate: (vadThreshold: number, enabled: boolean) => void;
  destroy: () => void;
}

// Smooth Noise Gate AudioWorklet:
// - Live threshold/enable updates over MessagePort
// - Fast 4ms attack (keeps initial consonants crisp) + smooth 65ms release (zero clicks)
// - Hysteresis (closeThreshold < openThreshold) + 260ms hold (never cuts word tails)
// - Reports gate state transitions directly to the main thread
const SMOOTH_GATE_WORKLET_CODE = `
class SmoothGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.openRms = typeof o.openRms === "number" ? o.openRms : 0.01;
    this.closeRms = typeof o.closeRms === "number" ? o.closeRms : 0.005;
    this.holdMs = typeof o.holdMs === "number" ? o.holdMs : 260;
    this.enabled = o.enabled !== false;
    this.gain = 0;
    this.holdFrames = 0;
    this.isOpen = false;
    this.attackCoeff = 1 - Math.exp(-1 / (sampleRate * 0.004));
    this.releaseCoeff = 1 - Math.exp(-1 / (sampleRate * 0.065));
    this.port.onmessage = (ev) => {
      const m = ev.data || {};
      if (typeof m.openRms === "number") this.openRms = m.openRms;
      if (typeof m.closeRms === "number") this.closeRms = m.closeRms;
      if (typeof m.holdMs === "number") this.holdMs = m.holdMs;
      if (typeof m.enabled === "boolean") this.enabled = m.enabled;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) return true;

    const chCount = Math.min(input.length, output.length);
    const frameLen = input[0].length;
    if (frameLen === 0) return true;

    // Measure RMS across channels
    let sum = 0;
    for (let c = 0; c < chCount; c++) {
      const buf = input[c];
      for (let i = 0; i < frameLen; i++) {
        sum += buf[i] * buf[i];
      }
    }
    const rms = Math.sqrt(sum / (frameLen * chCount));
    const holdLimit = Math.ceil((this.holdMs * sampleRate) / (1000 * frameLen));

    let nextOpen = this.isOpen;
    if (!this.enabled) {
      nextOpen = true;
    } else if (!this.isOpen) {
      if (rms >= this.openRms) {
        nextOpen = true;
        this.holdFrames = 0;
      }
    } else {
      if (rms >= this.closeRms) {
        this.holdFrames = 0;
      } else {
        this.holdFrames++;
        if (this.holdFrames >= holdLimit) {
          nextOpen = false;
        }
      }
    }

    if (nextOpen !== this.isOpen) {
      this.isOpen = nextOpen;
      this.port.postMessage({ open: nextOpen });
    }

    const target = this.enabled ? (this.isOpen ? 1.0 : 0.0) : 1.0;
    const coeff = target > this.gain ? this.attackCoeff : this.releaseCoeff;
    let g = this.gain;
    for (let i = 0; i < frameLen; i++) {
      g += (target - g) * coeff;
      if (g < 0.0001 && target === 0) g = 0;
      for (let c = 0; c < chCount; c++) {
        output[c][i] = input[c][i] * g;
      }
    }
    this.gain = g;
    return true;
  }
}
registerProcessor("mydiscord-smooth-gate", SmoothGateProcessor);
`;

let rnnoiseWasmPromise: Promise<ArrayBuffer> | null = null;
let gtcrnWasmPromise: Promise<ArrayBuffer> | null = null;

async function getRnnoiseWasm(): Promise<ArrayBuffer> {
  if (!rnnoiseWasmPromise) {
    rnnoiseWasmPromise = loadRnnoise({
      url: rnnoiseWasmUrl,
      simdUrl: rnnoiseSimdWasmUrl,
    }).catch((err) => {
      rnnoiseWasmPromise = null;
      throw err;
    });
  }
  return rnnoiseWasmPromise;
}

async function getGtcrnWasm(): Promise<ArrayBuffer> {
  if (!gtcrnWasmPromise) {
    gtcrnWasmPromise = loadGtcrn({ url: gtcrnWasmUrl }).catch((err) => {
      gtcrnWasmPromise = null;
      throw err;
    });
  }
  return gtcrnWasmPromise;
}

function normalizeMicLabel(label: string): string {
  return label
    .trim()
    .replace(/^(по умолчанию|default|связь|communications)\s*-\s*/i, "")
    .toLowerCase();
}

export function resolveNoiseMode(
  noiseSuppressionMode?: string,
  legacyNoiseSuppression = true
): NoiseSuppressionMode {
  if (
    noiseSuppressionMode === "rnnoise" ||
    noiseSuppressionMode === "gtcrn" ||
    noiseSuppressionMode === "browser" ||
    noiseSuppressionMode === "off"
  ) {
    return noiseSuppressionMode;
  }
  return legacyNoiseSuppression ? "rnnoise" : "off";
}

export interface OpenMicResult {
  stream: MediaStream;
  actualLabel: string;
  actualDeviceId: string;
  fellBack: boolean;
  fallbackReason?: string;
}

export function audioConstraintsForMode(
  mode: NoiseSuppressionMode,
  base: {
    micDeviceId?: string;
    echoCancellation: boolean;
    autoGainControl: boolean;
  },
  exactDevice = false
): MediaTrackConstraints {
  const c: MediaTrackConstraints = {
    echoCancellation: base.echoCancellation,
    // Disable browser NS when neural RNNoise runs to avoid double-muffling / underwater artifacts
    noiseSuppression: mode === "browser",
    autoGainControl: base.autoGainControl,
  };
  if (base.micDeviceId) {
    // Do NOT force sampleRate/channelCount with deviceId: WebView2 silently falls back
    // to Windows Default (wrong mic!) when USB PnP mics run at 44.1kHz/16kHz.
    c.deviceId = exactDevice ? { exact: base.micDeviceId } : { ideal: base.micDeviceId };
  }
  return c;
}

/**
 * Reliably opens the requested microphone in WebView2/Chromium.
 * Uses { exact: deviceId } first (without forced sampleRate/channelCount) so WebView2
 * never silently substitutes the Windows default microphone.
 */
export async function openMicStream(
  mode: NoiseSuppressionMode,
  base: {
    micDeviceId?: string;
    micDeviceLabel?: string;
    echoCancellation: boolean;
    autoGainControl: boolean;
  },
  onLog?: (msg: string) => void
): Promise<OpenMicResult> {
  const tryOpenExact = async (deviceId: string): Promise<OpenMicResult> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraintsForMode(mode, { ...base, micDeviceId: deviceId }, true),
        video: false,
      });
      const track = stream.getAudioTracks()[0];
      return {
        stream,
        actualLabel: track?.label || "Выбранный микрофон",
        actualDeviceId: track?.getSettings?.().deviceId || deviceId,
        fellBack: false,
      };
    } catch (e1) {
      onLog?.(`Микрофон с фильтрами не открылся (${String(e1)}), пробуем напрямую...`);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId } },
        video: false,
      });
      const track = stream.getAudioTracks()[0];
      return {
        stream,
        actualLabel: track?.label || "Выбранный микрофон",
        actualDeviceId: track?.getSettings?.().deviceId || deviceId,
        fellBack: false,
      };
    }
  };

  if (base.micDeviceId) {
    try {
      return await tryOpenExact(base.micDeviceId);
    } catch (e2) {
      // Device ID may have changed after USB replug or Windows update — match by saved label!
      if (base.micDeviceLabel && navigator.mediaDevices?.enumerateDevices) {
        try {
          const targetNorm = normalizeMicLabel(base.micDeviceLabel);
          const list = await navigator.mediaDevices.enumerateDevices();
          const match = list.find(
            (d) =>
              d.kind === "audioinput" &&
              d.deviceId &&
              d.deviceId !== "default" &&
              d.deviceId !== "communications" &&
              normalizeMicLabel(d.label) === targetNorm
          );
          if (match) {
            onLog?.(`Найден микрофон по имени: ${match.label}`);
            return await tryOpenExact(match.deviceId);
          }
        } catch {}
      }

      onLog?.(`Выбранный микрофон недоступен (${String(e2)}), переключаемся на микрофон по умолчанию`);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraintsForMode(mode, { ...base, micDeviceId: "" }, false),
        video: false,
      });
      const track = stream.getAudioTracks()[0];
      return {
        stream,
        actualLabel: track?.label || "По умолчанию",
        actualDeviceId: track?.getSettings?.().deviceId || "",
        fellBack: true,
        fallbackReason: String(e2),
      };
    }
  }

  // No specific mic chosen -> open system default
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: audioConstraintsForMode(mode, base, false),
    video: false,
  });
  const track = stream.getAudioTracks()[0];
  return {
    stream,
    actualLabel: track?.label || "По умолчанию",
    actualDeviceId: track?.getSettings?.().deviceId || "",
    fellBack: false,
  };
}

export async function createVoicePipeline(
  rawStream: MediaStream,
  opts: VoicePipelineOptions
): Promise<VoicePipeline> {
  let ctx: AudioContext;
  try {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
  } catch {
    ctx = new AudioContext();
  }
  await ctx.resume().catch(() => {});

  const src = ctx.createMediaStreamSource(rawStream);

  // Voice-band filtering kills low desk/fan rumble (<85Hz) and high hiss/rustling (>8.5kHz)
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 85;
  highpass.Q.value = 0.7;

  const lowpass = ctx.createBiquadFilter();
  lowpass.type = "lowpass";
  lowpass.frequency.value = 8500;
  lowpass.Q.value = 0.7;

  src.connect(highpass);
  highpass.connect(lowpass);

  let tail: AudioNode = lowpass;
  let activeMode: NoiseSuppressionMode = opts.noiseSuppressionMode;
  let aiNode: RnnoiseWorkletNode | GtcrnWorkletNode | null = null;

  if (opts.noiseSuppressionMode === "gtcrn") {
    try {
      const wasmBinary = await getGtcrnWasm();
      await ctx.audioWorklet.addModule(gtcrnWorkletUrl);
      aiNode = new GtcrnWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      tail.connect(aiNode);
      tail = aiNode;
      opts.onLog?.("ИИ-шумодав GTCRN (WASM) включён");
    } catch (e) {
      opts.onLog?.(`GTCRN не запустился (${String(e)}), пробуем RNNoise...`);
      activeMode = "rnnoise";
    }
  }

  if (activeMode === "rnnoise") {
    try {
      if (ctx.sampleRate !== 48000) {
        throw new Error(`sampleRate=${ctx.sampleRate} (RNNoise requires 48000)`);
      }
      const wasmBinary = await getRnnoiseWasm();
      await ctx.audioWorklet.addModule(rnnoiseWorkletUrl);
      aiNode = new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      tail.connect(aiNode);
      tail = aiNode;
      opts.onLog?.("ИИ-шумодав RNNoise (WASM SIMD, 48 кГц) включён");
    } catch (e) {
      activeMode = "browser";
      opts.onLog?.(`RNNoise не запустился (${String(e)}), работаем в обычном режиме`);
    }
  }

  // Amplify AFTER RNNoise so only clean voice gets boosted — NOT background noise!
  const gainNode = ctx.createGain();
  gainNode.gain.value = Math.min(4.0, Math.max(0.5, opts.micGain));
  tail.connect(gainNode);

  // Pre-gate analyser so Settings mic meter accurately shows voice level vs threshold line
  const preGateAnalyser = ctx.createAnalyser();
  preGateAnalyser.fftSize = 256;
  gainNode.connect(preGateAnalyser);

  // Smooth noise gate: completely silences pauses so zero rustling leaks over the network
  let gateOpen = !opts.gateEnabled;
  let gateNode: AudioWorkletNode | null = null;
  let gateTail: AudioNode = gainNode;

  const calcThresholds = (vad: number) => {
    const openRms = Math.min(0.25, Math.max(0.0008, vad));
    // Hysteresis: close at 55% of open threshold (~-5.2 dB) to prevent chattering
    const closeRms = openRms * 0.55;
    return { openRms, closeRms };
  };

  try {
    const blob = new Blob([SMOOTH_GATE_WORKLET_CODE], { type: "application/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    const { openRms, closeRms } = calcThresholds(opts.vadThreshold);
    gateNode = new AudioWorkletNode(ctx, "mydiscord-smooth-gate", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        openRms,
        closeRms,
        holdMs: 260,
        enabled: opts.gateEnabled,
      },
    });
    gateNode.port.onmessage = (ev) => {
      if (typeof ev.data?.open === "boolean") {
        gateOpen = ev.data.open;
        opts.onGateChange?.(gateOpen);
      }
    };
    gainNode.connect(gateNode);
    gateTail = gateNode;
  } catch (e) {
    gateOpen = true;
    opts.onLog?.(`SmoothGate worklet недоступен: ${String(e)}`);
  }

  // Gentle limiter prevents clipping when micGain is boosted to 200-400%
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 6;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;
  gateTail.connect(limiter);

  const postGateAnalyser = ctx.createAnalyser();
  postGateAnalyser.fftSize = 256;
  limiter.connect(postGateAnalyser);

  const dest = ctx.createMediaStreamDestination();
  limiter.connect(dest);

  return {
    ctx,
    outputStream: dest.stream,
    preGateAnalyser,
    postGateAnalyser,
    activeMode,
    isGateOpen: () => gateOpen,
    setMicGain: (gain: number) => {
      gainNode.gain.value = Math.min(4.0, Math.max(0.5, gain));
    },
    setGate: (vadThreshold: number, enabled: boolean) => {
      if (!gateNode) return;
      const { openRms, closeRms } = calcThresholds(vadThreshold);
      gateNode.port.postMessage({ openRms, closeRms, holdMs: 260, enabled });
      if (!enabled) {
        gateOpen = true;
        opts.onGateChange?.(true);
      }
    },
    destroy: () => {
      try {
        aiNode?.destroy();
      } catch {}
      try {
        src.disconnect();
        highpass.disconnect();
        lowpass.disconnect();
        aiNode?.disconnect();
        gainNode.disconnect();
        gateNode?.disconnect();
        limiter.disconnect();
      } catch {}
      for (const t of dest.stream.getTracks()) {
        try {
          t.stop();
        } catch {}
      }
      ctx.close().catch(() => {});
    },
  };
}

/**
 * Tunes WebRTC Opus SDP parameters for clean Discord-like voice:
 * - usedtx=1 (discontinuous transmission in silence -> saves bandwidth & eliminates idle hiss)
 * - useinbandfec=1 (forward error correction against packet loss)
 * - maxaveragebitrate=64000 (clean high-quality speech)
 * - stereo=0;sprop-stereo=0 (mono voice)
 */
export function tuneOpusSdp(sdp?: string | null): string | undefined {
  if (!sdp) return undefined;
  const match = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!match) return sdp;
  const pt = match[1];
  const params: Record<string, string> = {
    minptime: "10",
    useinbandfec: "1",
    usedtx: "1",
    maxaveragebitrate: "64000",
    stereo: "0",
    "sprop-stereo": "0",
  };
  const fmtpRe = new RegExp(`(a=fmtp:${pt} )([^\\r\\n]+)`);
  if (fmtpRe.test(sdp)) {
    return sdp.replace(fmtpRe, (_full, prefix: string, existing: string) => {
      const kv = new Map<string, string>();
      for (const part of existing.split(";")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf("=");
        if (eq > 0) kv.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
        else kv.set(trimmed, "");
      }
      for (const [k, v] of Object.entries(params)) kv.set(k, v);
      const out = Array.from(kv.entries())
        .map(([k, v]) => (v === "" ? k : `${k}=${v}`))
        .join(";");
      return `${prefix}${out}`;
    });
  }
  const line = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(";");
  return sdp.replace(
    new RegExp(`(a=rtpmap:${pt} opus/48000/2\\r?\\n)`),
    `$1a=fmtp:${pt} ${line}\r\n`
  );
}
