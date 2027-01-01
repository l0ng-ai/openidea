import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { registerActions } from "@/platform/actions";
import { useSpeechVoices } from "@/platform/speech";
import { useContributions } from "@/workbench/contributions";
import { ReplyActions } from "./AgentReply";
import {
  chunks,
  installReadAloud,
  speakableParts,
  stopReading,
  toggleReadAloud,
  useReadAloud,
  useReadAloudWhenFinished,
} from "./readAloud";
import { readReplyAloudAction } from "./replyActions";

class FakeUtterance {
  voice: SpeechSynthesisVoice | null = null;
  lang = "";
  rate = 1;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public text: string) {}
}

const voices = [
  { name: "Samantha", lang: "en-US", localService: true },
  { name: "Kanya", lang: "th-TH", localService: true },
  { name: "Daniel", lang: "en-GB", localService: true },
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
  useProject.setState({ settings: null });
  vi.unstubAllGlobals();
});

describe("speakable text", () => {
  it("reads the prose and skips code, tables, images and HTML", async () => {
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
    expect(await speakableParts(reply)).toEqual([
      "Plan",
      "Run the tests with pnpm test, see the guide.",
      "first item",
      "second item",
      "quoted note",
    ]);
  });

  it("leaves emoji out", async () => {
    expect(await speakableParts("Seatbelt's on ✈️ for the Dream World 🌙")).toEqual([
      "Seatbelt's on for the Dream World",
    ]);
  });

  it("splits long passages at sentence ends", () => {
    const parts = chunks("One two three. Four five six. Seven eight nine.", 20);
    expect(parts).toEqual(["One two three.", "Four five six.", "Seven eight nine."]);
  });
});

describe("reading aloud", () => {
  it("reads each passage, with a Thai voice for Thai text, and stops on a second press", async () => {
    await toggleReadAloud("Hello there.\n\nสวัสดีครับ");
    expect(spoken.map((u) => u.text)).toEqual(["Hello there.", "สวัสดีครับ"]);
    expect(spoken[0]!.voice).toBeNull();
    expect(spoken[1]!.voice?.name).toBe("Kanya");
    expect(useReadAloud.getState().speaking).toBe("Hello there.\n\nสวัสดีครับ");

    await toggleReadAloud("Hello there.\n\nสวัสดีครับ");
    expect(synth.cancel).toHaveBeenCalled();
    expect(useReadAloud.getState().speaking).toBeNull();
  });

  it("forgets the reply once the last passage ends, but not after another one started", async () => {
    await toggleReadAloud("First reply.");
    const first = spoken[0]!;
    await toggleReadAloud("Second reply.");
    first.onend?.();
    expect(useReadAloud.getState().speaking).toBe("Second reply.");
    spoken[1]!.onend?.();
    expect(useReadAloud.getState().speaking).toBeNull();
  });

  it("uses the voice and speed chosen in Settings, and a Thai voice for Thai text", async () => {
    useProject.setState({
      settings: { agents: { readAloudVoice: "Daniel", readAloudSpeed: "faster" } } as never,
    });
    await toggleReadAloud("Good morning.\n\nอรุณสวัสดิ์");
    expect(spoken.map((u) => [u.voice?.name ?? null, u.rate])).toEqual([
      ["Daniel", 1.5],
      ["Kanya", 1.5],
    ]);
  });

  it("reads a reply once its turn finishes while shown, and not replies already finished", async () => {
    const { rerender } = renderHook(({ finished }) => useReadAloudWhenFinished(finished, "Done now.", true), {
      initialProps: { finished: false },
    });
    expect(spoken).toEqual([]);
    rerender({ finished: true });
    await waitFor(() => expect(spoken.map((u) => u.text)).toEqual(["Done now."]));
    rerender({ finished: true });
    expect(spoken).toHaveLength(1);

    renderHook(() => useReadAloudWhenFinished(true, "Old reply.", true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(spoken).toHaveLength(1);
  });

  it("doesn't read a finished turn when reading replies is off", async () => {
    const { rerender } = renderHook(({ finished }) => useReadAloudWhenFinished(finished, "Quiet.", false), {
      initialProps: { finished: false },
    });
    rerender({ finished: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(spoken).toEqual([]);
  });

  it("is available once the system has voices", () => {
    const events = new EventTarget();
    Object.assign(synth, {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    });
    synth.getVoices = () => [];
    dispose = installReadAloud();
    expect(useReadAloud.getState().available).toBe(false);
    synth.getVoices = () => voices;
    events.dispatchEvent(new Event("voiceschanged"));
    expect(useReadAloud.getState().available).toBe(true);
  });

  it("registers the Agents window when WebKit can list voices but has no voice events", async () => {
    vi.stubGlobal("speechSynthesis", { ...synth, addEventListener: undefined, removeEventListener: undefined });
    const { activate } = await import("./index");
    dispose = activate();
    expect(useContributions.getState().toolWindows.has("agents")).toBe(true);
    expect(useReadAloud.getState().available).toBe(true);
  });

  it("registers the Agents window even if Read Aloud fails to install", async () => {
    const { activate } = await import("./index");
    const failure = new Error("speech unavailable");
    const install = vi.spyOn(await import("./readAloud"), "installReadAloud").mockImplementationOnce(() => {
      throw failure;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      dispose = activate();
      expect(useContributions.getState().toolWindows.has("agents")).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Read Aloud"), failure);
    } finally {
      warn.mockRestore();
      install.mockRestore();
    }
  });

  it("keeps settings usable and drops the subscriber when voice event setup throws", () => {
    const speech = {
      ...synth,
      addEventListener: vi.fn().mockImplementationOnce(() => {
        throw new Error("voice events unavailable");
      }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("speechSynthesis", speech);
    const settings = renderHook(useSpeechVoices);
    expect(settings.result.current).toEqual(voices);
    dispose = installReadAloud();
    dispose();
    dispose = undefined;
    expect(speech.removeEventListener).toHaveBeenCalledOnce();
  });

  it("reports no voices to settings and Agents when enumeration fails", () => {
    synth.getVoices = () => {
      throw new Error("voices unavailable");
    };
    dispose = installReadAloud();
    expect(useReadAloud.getState().available).toBe(false);
    expect(renderHook(useSpeechVoices).result.current).toEqual([]);
  });

  it("shares the legacy voice handler with settings and restores it after both unsubscribe", () => {
    const previous = vi.fn();
    const speech = { ...synth, addEventListener: undefined, removeEventListener: undefined, onvoiceschanged: previous };
    vi.stubGlobal("speechSynthesis", speech);
    speech.getVoices = () => [];
    dispose = installReadAloud();
    const settings = renderHook(useSpeechVoices);
    expect(useReadAloud.getState().available).toBe(false);
    speech.getVoices = () => voices;
    const event = new Event("voiceschanged");
    act(() => {
      speech.onvoiceschanged(event);
    });
    expect(previous).toHaveBeenCalledWith(event);
    expect(useReadAloud.getState().available).toBe(true);
    expect(settings.result.current).toEqual(voices);
    dispose();
    dispose = undefined;
    speech.getVoices = () => [];
    act(() => {
      speech.onvoiceschanged(event);
    });
    expect(settings.result.current).toEqual([]);
    settings.unmount();
    expect(speech.onvoiceschanged).toBe(previous);
  });

  it.each(["getVoices", "speak", "cancel", "SpeechSynthesisUtterance"])("disables speech without %s", (api) => {
    if (api === "SpeechSynthesisUtterance") vi.stubGlobal(api, undefined);
    else vi.stubGlobal("speechSynthesis", { ...synth, [api]: undefined });
    dispose = installReadAloud();
    expect(useReadAloud.getState().available).toBe(false);
    toggleReadAloud("Hello");
    expect(spoken).toEqual([]);
  });
});

describe("reply actions", () => {
  it("shows Read Aloud with system voices, pressed while the reply is read", async () => {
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
    await waitFor(() => expect(spoken.map((u) => u.text)).toEqual(["A short reply."]));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stop Reading" }).getAttribute("aria-pressed")).toBe("true"),
    );
  });

  it("starts speech from the phone menu and keeps Stop Reading one tap away", async () => {
    const initial = useFormFactor.getState();
    useFormFactor.setState({ formFactor: "phone", touch: true });
    const off = registerActions([readReplyAloudAction]);
    const uninstall = installReadAloud();
    try {
      render(<ReplyActions text="A short reply." />);
      expect(screen.queryByRole("button", { name: "Read Aloud" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Reply Actions" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Read Aloud" }));
      await waitFor(() => expect(spoken.map((u) => u.text)).toEqual(["A short reply."]));
      fireEvent.click(await screen.findByRole("button", { name: "Stop Reading" }));
      expect(screen.queryByRole("button", { name: "Stop Reading" })).toBeNull();
      expect(screen.getByRole("button", { name: "Reply Actions" })).toBeVisible();
    } finally {
      act(() => {
        uninstall();
        off();
        useFormFactor.setState(initial);
      });
    }
  });

  it("has no Read Aloud without voices", () => {
    render(<ReplyActions text="A short reply." />);
    expect(screen.queryByRole("button", { name: "Read Aloud" })).toBeNull();
  });
});
