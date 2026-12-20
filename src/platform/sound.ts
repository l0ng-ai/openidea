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
export function playTone({ frequency = 880, gain: initialGain = 0.08, fadeSec, durationSec = fadeSec }: ToneOptions) {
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
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(initialGain, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + fadeSec);
    osc.connect(gain).connect(ctx.destination);
    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        /* already disconnected */
      }
    };
    osc.start();
    osc.stop(ctx.currentTime + durationSec);
    scheduleClose(durationSec);
  } catch {
    if (closeTimer === null) closeAudio();
  }
}
