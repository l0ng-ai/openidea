import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSoundId, playSound, playTerminalBell, playTone } from "./sound";

interface FakeOscillator {
  frequency: { value: number };
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface FakeGain {
  gain: {
    setValueAtTime: ReturnType<typeof vi.fn>;
    exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
  };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static nextState: AudioContextState = "running";
  static failOnCreateOscillator = false;

  state: AudioContextState;
  currentTime = 1.5;
  destination = {};
  oscillators: FakeOscillator[] = [];
  gains: FakeGain[] = [];

  resume = vi.fn(async () => {
    if (this.state === "suspended") this.state = "running";
  });

  close = vi.fn(async () => {
    this.state = "closed";
  });

  constructor() {
    this.state = FakeAudioContext.nextState;
    FakeAudioContext.instances.push(this);
  }

  createOscillator(): FakeOscillator {
    if (FakeAudioContext.failOnCreateOscillator) {
      throw new Error("no audio device");
    }
    const osc: FakeOscillator = {
      frequency: { value: 0 },
      onended: null,
      connect: vi.fn((node: unknown) => node),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.oscillators.push(osc);
    return osc;
  }

  createGain(): FakeGain {
    const gain: FakeGain = {
      gain: {
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn((node: unknown) => node),
      disconnect: vi.fn(),
    };
    this.gains.push(gain);
    return gain;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeAudioContext.instances = [];
  FakeAudioContext.nextState = "running";
  FakeAudioContext.failOnCreateOscillator = false;
  vi.stubGlobal("AudioContext", FakeAudioContext);
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("playSound", () => {
  it("plays the tones of a sound one after the other, then closes the AudioContext", () => {
    playSound("rising");
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.oscillators.map((osc) => osc.frequency.value)).toEqual([660, 990]);
    expect(ctx.oscillators[0]!.start).toHaveBeenCalledWith(1.5);
    expect(ctx.oscillators[1]!.start.mock.calls[0]![0]).toBeCloseTo(1.64);
    vi.advanceTimersByTime(980);
    expect(ctx.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("knows its own sounds only", () => {
    expect(["chime", "none", "toString", undefined].map(isSoundId)).toEqual([true, false, false, false]);
  });

  it("plays at the notification volume: 50% keeps the old gain, 100% is four times louder", () => {
    playSound("chime", 0);
    expect(FakeAudioContext.instances).toHaveLength(0);
    playSound("chime");
    playSound("chime", 100);
    playSound("rising", 25);
    const gains = FakeAudioContext.instances.flatMap((ctx) =>
      ctx.gains.map((g) => g.gain.setValueAtTime.mock.calls[0]![0]),
    );
    expect(gains).toEqual([0.08, 0.32, 0.02, 0.02]);
  });
});

describe("playTerminalBell", () => {
  it("keeps the old bell at 50%, with a louder maximum and independent notifications", () => {
    playTerminalBell(0);
    expect(FakeAudioContext.instances).toHaveLength(0);
    playTerminalBell(50);
    playTerminalBell(100);
    playSound("chime");
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.gains.map((g) => g.gain.setValueAtTime.mock.calls[0]![0])).toEqual([0.08, 0.32, 0.08]);
    expect(ctx.oscillators[0]!.stop).toHaveBeenCalledWith(1.63);
    expect(ctx.gains[0]!.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, 1.62);
  });

  it("fades out even at the lowest nonzero volume", () => {
    playTerminalBell(1);
    const { gain } = FakeAudioContext.instances[0]!.gains[0]!;
    expect(gain.exponentialRampToValueAtTime.mock.calls[0]![0]).toBeLessThan(gain.setValueAtTime.mock.calls[0]![0]);
  });
});

describe("playTone", () => {
  it("plays a tone and closes the AudioContext after the idle timeout", () => {
    playTone({ fadeSec: 0.25 });

    expect(FakeAudioContext.instances).toHaveLength(1);
    const ctx = FakeAudioContext.instances[0]!;
    const osc = ctx.oscillators[0]!;
    const gain = ctx.gains[0]!;

    expect(osc.frequency.value).toBe(880);
    expect(gain.gain.setValueAtTime).toHaveBeenCalledWith(0.08, 1.5);
    expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, 1.75);
    expect(osc.start).toHaveBeenCalledTimes(1);
    expect(osc.stop).toHaveBeenCalledWith(1.75);
    expect(ctx.close).not.toHaveBeenCalled();

    osc.onended?.();
    expect(osc.disconnect).toHaveBeenCalledTimes(1);
    expect(gain.disconnect).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(749);
    expect(ctx.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("closed");
  });

  it("recreates a fresh AudioContext cleanly when replaying after close", () => {
    playTone({ fadeSec: 0.12, durationSec: 0.13 });
    expect(FakeAudioContext.instances).toHaveLength(1);
    const first = FakeAudioContext.instances[0]!;

    vi.advanceTimersByTime(630);
    expect(first.close).toHaveBeenCalledTimes(1);

    playTone({ fadeSec: 0.25 });
    expect(FakeAudioContext.instances).toHaveLength(2);
    const second = FakeAudioContext.instances[1]!;
    expect(second.oscillators).toHaveLength(1);
    expect(second.oscillators[0]!.start).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(750);
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it("reuses the open AudioContext during a burst and extends the close deadline", () => {
    playTone({ fadeSec: 0.12, durationSec: 0.13 });
    vi.advanceTimersByTime(300);
    playTone({ fadeSec: 0.12, durationSec: 0.13 });

    expect(FakeAudioContext.instances).toHaveLength(1);
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.oscillators).toHaveLength(2);

    vi.advanceTimersByTime(629);
    expect(ctx.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("does not shorten an existing close deadline when a shorter tone overlaps a longer one", () => {
    playTone({ fadeSec: 0.25 });
    vi.advanceTimersByTime(10);
    playTone({ fadeSec: 0.12, durationSec: 0.13 });

    const ctx = FakeAudioContext.instances[0]!;
    vi.advanceTimersByTime(630);
    expect(ctx.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(110);
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("resumes a suspended AudioContext and still closes it once idle", () => {
    FakeAudioContext.nextState = "suspended";
    playTone({ fadeSec: 0.25 });

    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(750);
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("recreates the AudioContext if it was closed externally before the idle timer fired", () => {
    playTone({ fadeSec: 0.25 });
    const first = FakeAudioContext.instances[0]!;
    first.state = "closed";

    vi.advanceTimersByTime(100);
    playTone({ fadeSec: 0.25 });

    expect(FakeAudioContext.instances).toHaveLength(2);
    const second = FakeAudioContext.instances[1]!;
    expect(second.oscillators).toHaveLength(1);
    expect(first.close).not.toHaveBeenCalled();
  });

  it("cleans up a freshly created AudioContext if node creation throws", () => {
    FakeAudioContext.failOnCreateOscillator = true;
    expect(() => playTone({ fadeSec: 0.25 })).not.toThrow();

    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]!.close).toHaveBeenCalledTimes(1);
  });

  it("fails silently when AudioContext is unavailable", () => {
    vi.stubGlobal("AudioContext", undefined);
    expect(() => playTone({ fadeSec: 0.25 })).not.toThrow();
  });
});
