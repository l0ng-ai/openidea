/**
 * Short synthesized UI tones (notification chime, terminal bell) via Web Audio.
 *
 * The `AudioContext` is closed once playback goes idle so WebKitGTK / PipeWire
 * does not keep an audio stream open and surface OpenIDEA as an active media
 * player on the Linux lock screen (#10891).
 */

export interface ToneOptions {
  /** Oscillator frequency in Hz (default 880). */
  frequency?: number;
  /** Starting gain before the exponential fade (default 0.08). */
  gain?: number;
  /** Fade duration in seconds. */
  fadeSec: number;
  /** Total playback duration in seconds (default `fadeSec`). */
  durationSec?: number;
  /** Seconds to wait before the tone starts (default 0). */
  delaySec?: number;
}

/** Sounds to pick from in Settings. */
export const SOUNDS = {
  chime: [{ fadeSec: 0.25 }],
  doubleChime: [{ fadeSec: 0.15 }, { fadeSec: 0.25, delaySec: 0.18 }],
  rising: [
    { frequency: 660, fadeSec: 0.2 },
    { frequency: 990, fadeSec: 0.35, delaySec: 0.14 },
  ],
  falling: [
    { frequency: 587, fadeSec: 0.2 },
    { frequency: 392, fadeSec: 0.4, delaySec: 0.16 },
  ],
} satisfies Record<string, ToneOptions[]>;

export type SoundId = keyof typeof SOUNDS;

export const isSoundId = (id: unknown): id is SoundId => typeof id === "string" && Object.hasOwn(SOUNDS, id);

/** Volume in percent, clamped to 0–100; an unusable value keeps the default loudness. */
const volumeOf = (volume: number) => (Number.isFinite(volume) ? Math.min(100, Math.max(0, volume)) : 50);

/** Plays a sound at `volume` percent (default 50, the original level); 0 is silent. */
export function playSound(id: SoundId, volume = 50) {
  const percent = volumeOf(volume);
  if (percent === 0) return;
  for (const tone of SOUNDS[id] as readonly ToneOptions[]) {
    playTone({ ...tone, gain: (tone.gain ?? 0.08) * (percent / 50) ** 2 });
  }
}

/** A quadratic volume curve keeps the original gain of 0.08 at 50%. */
export function playTerminalBell(volume: number) {
  const percent = volumeOf(volume);
  if (percent === 0) return;
  playTone({ gain: 0.32 * (percent / 100) ** 2, fadeSec: 0.12, durationSec: 0.13 });
}

const IDLE_CLOSE_MS = 500;

let audio: AudioContext | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let closeAt = 0;

function closeAudio() {
  const ctx = audio;
  audio = null;
  if (closeTimer !== null) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  closeAt = 0;
  if (ctx && ctx.state !== "closed") {
    try {
      void ctx.close?.().catch(() => {});
    } catch {
      /* ignore close errors */
    }
  }
}

function scheduleClose(durationSec: number) {
  const delayMs = Math.max(0, Math.ceil(durationSec * 1000)) + IDLE_CLOSE_MS;
  const target = Date.now() + delayMs;
  if (closeTimer !== null && target <= closeAt) return;
  if (closeTimer !== null) clearTimeout(closeTimer);
  closeAt = target;
  closeTimer = setTimeout(closeAudio, delayMs);
}

/** Plays a short tone and releases the `AudioContext` once playback goes idle. */
export function playTone({
  frequency = 880,
  gain: initialGain = 0.08,
  fadeSec,
  durationSec = fadeSec,
  delaySec = 0,
}: ToneOptions) {
  try {
    if (!audio || audio.state === "closed") {
      audio = new AudioContext();
    }
    const ctx = audio;
    if (ctx.state === "suspended") {
      void ctx.resume?.().catch(() => {});
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = ctx.currentTime + delaySec;
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(initialGain, start);
    gain.gain.exponentialRampToValueAtTime(Math.min(0.0001, initialGain / 10), start + fadeSec);
    osc.connect(gain).connect(ctx.destination);
    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        /* already disconnected */
      }
    };
    osc.start(start);
    osc.stop(start + durationSec);
    scheduleClose(delaySec + durationSec);
  } catch {
    if (closeTimer === null) closeAudio();
  }
}
