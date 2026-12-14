import { afterEach, describe, expect, it, vi } from "vitest";
import { previewVoice, voiceFor } from "./speech";

const voices = [
  { name: "Samantha", lang: "en-US", localService: true },
  { name: "Narisa", lang: "th-TH", localService: false },
  { name: "Kanya", lang: "th-TH", localService: true },
  { name: "Daniel", lang: "en-GB", localService: true },
] as SpeechSynthesisVoice[];

afterEach(() => vi.unstubAllGlobals());

describe("voice for a passage", () => {
  it("uses the system's default voice when nothing is chosen, and a local Thai voice for Thai", () => {
    expect(voiceFor("Hello", voices)).toBeNull();
    expect(voiceFor("สวัสดี", voices)?.name).toBe("Kanya");
  });

  it("uses the chosen voice for passages in its script only", () => {
    expect(voiceFor("Hello", voices, "Daniel")?.name).toBe("Daniel");
    expect(voiceFor("สวัสดี", voices, "Daniel")?.name).toBe("Kanya");
    expect(voiceFor("สวัสดี", voices, "Narisa")?.name).toBe("Narisa");
    expect(voiceFor("Hello", voices, "Narisa")).toBeNull();
  });

  it("falls back when the chosen voice isn't on this device", () => {
    expect(voiceFor("Hello", voices, "Alex")).toBeNull();
  });
});

describe("voice preview", () => {
  it("stops other speech and speaks once with the chosen voice and speed", () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      speak,
      cancel,
      getVoices: () => voices,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        voice: SpeechSynthesisVoice | null = null;
        lang = "";
        rate = 1;
        constructor(public text: string) {}
      },
    );
    previewVoice("Sample", "Daniel", "slow");
    expect(cancel).toHaveBeenCalled();
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: "Sample", rate: 0.8, lang: "en-GB" }));
    expect(speak.mock.calls[0]![0].voice.name).toBe("Daniel");
  });
});
