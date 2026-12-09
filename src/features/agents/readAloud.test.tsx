import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { ReplyActions } from "./AgentReply";
import { chunks, installReadAloud, speakableParts, stopReading, toggleReadAloud, useReadAloud } from "./readAloud";
import { readReplyAloudAction } from "./replyActions";

class FakeUtterance {
  voice: SpeechSynthesisVoice | null = null;
  lang = "";
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public text: string) {}
}

const voices = [
  { name: "Samantha", lang: "en-US", localService: true },
  { name: "Kanya", lang: "th-TH", localService: true },
] as SpeechSynthesisVoice[];
let spoken: FakeUtterance[];
let synth: {
  speak: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  getVoices: () => SpeechSynthesisVoice[];
};
let dispose: (() => void) | undefined;

beforeEach(() => {
  spoken = [];
  synth = {
    speak: vi.fn((u: FakeUtterance) => void spoken.push(u)),
    cancel: vi.fn(),
    getVoices: () => voices,
  };
  Object.assign(synth, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("speechSynthesis", synth);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
});

afterEach(() => {
  cleanup();
  dispose?.();
  dispose = undefined;
  stopReading();
  useReadAloud.setState({ available: false, speaking: null });
  vi.unstubAllGlobals();
});

describe("speakable text", () => {
  it("reads the prose and skips code, tables, images and HTML", () => {
    const reply = [
      "## Plan",
      "Run the **tests** with `pnpm test`, see [the guide](https://example.com/guide).",
      "```ts\nconst x = 1;\n```",
      "| a | b |\n|---|---|\n| 1 | 2 |",
      "- first item\n- second item",
      "![diagram](d.png)",
      "> quoted note",
      "<details>hidden</details>",
    ].join("\n\n");
    expect(speakableParts(reply)).toEqual([
      "Plan",
      "Run the tests with pnpm test, see the guide.",
      "first item",
      "second item",
      "quoted note",
    ]);
  });

  it("leaves emoji out", () => {
    expect(speakableParts("Seatbelt's on ✈️ for the Dream World 🌙")).toEqual(["Seatbelt's on for the Dream World"]);
  });

  it("splits long passages at sentence ends", () => {
    const parts = chunks("One two three. Four five six. Seven eight nine.", 20);
    expect(parts).toEqual(["One two three.", "Four five six.", "Seven eight nine."]);
  });
});

describe("reading aloud", () => {
  it("reads each passage, with a Thai voice for Thai text, and stops on a second press", () => {
    toggleReadAloud("Hello there.\n\nสวัสดีครับ");
    expect(spoken.map((u) => u.text)).toEqual(["Hello there.", "สวัสดีครับ"]);
    expect(spoken[0]!.voice).toBeNull();
    expect(spoken[1]!.voice?.name).toBe("Kanya");
    expect(useReadAloud.getState().speaking).toBe("Hello there.\n\nสวัสดีครับ");

    toggleReadAloud("Hello there.\n\nสวัสดีครับ");
    expect(synth.cancel).toHaveBeenCalled();
    expect(useReadAloud.getState().speaking).toBeNull();
  });

  it("forgets the reply once the last passage ends, but not after another one started", () => {
    toggleReadAloud("First reply.");
    const first = spoken[0]!;
    toggleReadAloud("Second reply.");
    first.onend?.();
    expect(useReadAloud.getState().speaking).toBe("Second reply.");
    spoken[1]!.onend?.();
    expect(useReadAloud.getState().speaking).toBeNull();
  });

  it("is available once the system has voices", () => {
    dispose = installReadAloud();
    expect(useReadAloud.getState().available).toBe(true);
  });
});

describe("reply actions", () => {
  it("shows Read Aloud with system voices, pressed while the reply is read", () => {
    dispose = (() => {
      const off = registerActions([readReplyAloudAction]);
      const uninstall = installReadAloud();
      return () => {
        uninstall();
        off();
      };
    })();
    render(<ReplyActions text="A short reply." />);
    const button = screen.getByRole("button", { name: "Read Aloud" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    expect(spoken.map((u) => u.text)).toEqual(["A short reply."]);
    expect(screen.getByRole("button", { name: "Stop Reading" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("has no Read Aloud without voices", () => {
    render(<ReplyActions text="A short reply." />);
    expect(screen.queryByRole("button", { name: "Read Aloud" })).toBeNull();
  });
});
