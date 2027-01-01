import { Terminal } from "@xterm/xterm";
import { beforeEach, describe, expect, it } from "vitest";
import { ownTerminalInput } from "./imeInput";

/** What xterm does with the textarea, in miniature: a listener that must stay out of our commits. */
function setup() {
  const host = document.createElement("div");
  const textarea = document.createElement("textarea");
  host.append(textarea);
  document.body.append(host);
  const sent: string[] = [];
  const reached: string[] = [];
  textarea.addEventListener("input", (e) => reached.push((e as InputEvent).inputType));
  textarea.addEventListener("keydown", () => reached.push("keydown"));
  textarea.addEventListener("keypress", () => reached.push("keypress"));
  textarea.addEventListener("compositionstart", () => reached.push("compositionstart"));
  textarea.addEventListener("compositionend", () => reached.push("compositionend"));
  const dispose = ownTerminalInput({ host, textarea, send: (d) => sent.push(d) });
  return { host, textarea, sent, reached, dispose };
}

function keydown(target: EventTarget, init: { key: string; keyCode: number; isComposing?: boolean; altKey?: boolean }) {
  const e = new KeyboardEvent("keydown", { key: init.key, altKey: init.altKey, bubbles: true, cancelable: true });
  Object.defineProperty(e, "keyCode", { value: init.keyCode });
  if (init.isComposing) Object.defineProperty(e, "isComposing", { value: true });
  target.dispatchEvent(e);
  return e;
}

function keypress(target: EventTarget, key: string) {
  const e = new KeyboardEvent("keypress", { key, charCode: key.charCodeAt(0), bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

function keyup(target: EventTarget, keyCode: number) {
  const e = new KeyboardEvent("keyup", { key: "", bubbles: true });
  Object.defineProperty(e, "keyCode", { value: keyCode });
  target.dispatchEvent(e);
  return e;
}

function input(target: EventTarget, init: { inputType: string; data?: string; isComposing?: boolean }) {
  const e = new Event("input", { bubbles: true, cancelable: true });
  Object.defineProperties(e, {
    inputType: { value: init.inputType },
    data: { value: init.data ?? null },
    composed: { value: true },
    isComposing: { value: init.isComposing ?? false },
  });
  target.dispatchEvent(e);
  return e;
}

function composition(target: EventTarget, type: string, data: string) {
  target.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
}

describe("ownTerminalInput", () => {
  beforeEach(() => {
    document.body.replaceChildren();
  });

  it("sends a commit that xterm's input-event gate would drop", () => {
    // Doubao on macOS: a 229 keydown, then insertText while the keydown is still pending —
    // CoreBrowserTerminal._inputEvent ignores exactly that and the character disappears.
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "1", keyCode: 229, isComposing: true });
    input(textarea, { inputType: "insertText", data: "1", isComposing: true });
    expect(sent).toEqual(["1"]);
    expect(reached).toEqual([]);
  });

  it("leaves a commit the keyup already unblocked to xterm", () => {
    // Late injection with no keydown pending: xterm's own _inputEvent accepts it.
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "1", keyCode: 229 });
    keyup(textarea, 229);
    input(textarea, { inputType: "insertText", data: "1" });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["insertText"]);
  });

  it("sends every key of a fast run exactly once", () => {
    const { textarea, sent } = setup();
    for (const key of "1234567890") {
      keydown(textarea, { key, keyCode: 229 });
      input(textarea, { inputType: "insertText", data: key });
      keyup(textarea, 229);
    }
    expect(sent.join("")).toBe("1234567890");
  });

  it("sends a multi-character commit once", () => {
    const { textarea, sent } = setup();
    keydown(textarea, { key: "1", keyCode: 229 });
    input(textarea, { inputType: "insertText", data: "123" });
    expect(sent).toEqual(["123"]);
  });

  it("sends the whole text of one key event carrying several characters", () => {
    // Telex tools on macOS retype `ông` as one synthetic key; xterm's keypress sends only `ô`.
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "ông", keyCode: 65 });
    keypress(textarea, "ông");
    input(textarea, { inputType: "insertText", data: "ông" });
    keyup(textarea, 65);
    expect(sent).toEqual(["ông"]);
    expect(reached).toEqual(["keydown"]);
  });

  it("leaves a single-character keypress to xterm", () => {
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "ô", keyCode: 65 });
    keypress(textarea, "ô");
    input(textarea, { inputType: "insertText", data: "ô" });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["keydown", "keypress", "insertText"]);
  });

  it("sends a composition commit reported without compositionstart", () => {
    const { textarea, sent } = setup();
    input(textarea, { inputType: "insertFromComposition", data: "，" });
    expect(sent).toEqual(["，"]);
  });

  it("leaves keys xterm's keydown path already sent to xterm", () => {
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "a", keyCode: 65 });
    input(textarea, { inputType: "insertText", data: "a" });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["keydown", "insertText"]);
  });

  it("leaves third-level shift characters to xterm's keypress path", () => {
    // Option+key (optionAsMeta off) / AltGr: xterm sends the character from keypress, so the
    // input event that follows must not be sent a second time.
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "2", keyCode: 50, altKey: true });
    input(textarea, { inputType: "insertText", data: "™" });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["keydown", "insertText"]);
  });

  it("sends a shifted character an IME commits before its keydown", () => {
    // WeChat / Pinyin on macOS, Shift+/ for `？`: insertText arrives while only Shift is down.
    // Its keydown armed xterm's gate, which then drops the first press.
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "Shift", keyCode: 16 });
    input(textarea, { inputType: "insertText", data: "？" });
    keydown(textarea, { key: "？", keyCode: 229 });
    keyup(textarea, 191);
    expect(sent).toEqual(["？"]);
    expect(reached).toEqual(["keydown"]);
  });

  it("leaves shifted keys xterm sent itself to xterm", () => {
    const { textarea, sent, reached } = setup();
    keydown(textarea, { key: "Shift", keyCode: 16 });
    keydown(textarea, { key: "A", keyCode: 65 });
    input(textarea, { inputType: "insertText", data: "A" });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["keydown", "keydown", "insertText"]);
  });

  it("leaves input with no keydown behind it to xterm", () => {
    // Dictation, an on-screen keyboard or the emoji picker.
    const { textarea, sent, reached } = setup();
    input(textarea, { inputType: "insertText", data: "😀" });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["insertText"]);
  });

  describe("macOS Korean 2-Set, which updates a syllable without composition events", () => {
    /** What the terminal shows for what was sent: DEL erases one character. */
    const shown = (sent: string[]) =>
      [...sent.join("")].reduce((line, c) => (c === "\x7f" ? [...line].slice(0, -1).join("") : line + c), "");

    /** One key: the IME edits the textarea by range before the key's keydown arrives. */
    function hangulKey(textarea: HTMLTextAreaElement, ...edits: Array<{ insert?: string; replace?: string }>) {
      for (const { insert, replace } of edits) {
        if (insert) {
          textarea.value += insert;
          input(textarea, { inputType: "insertText", data: insert });
        } else if (replace) {
          expect(textarea.value, "the syllable the IME replaces is still there").not.toBe("");
          textarea.value = textarea.value.slice(0, -1) + replace;
          input(textarea, { inputType: "insertReplacementText", data: replace });
        }
      }
      keydown(textarea, { key: "ㅇ", keyCode: 229 });
    }

    it("writes every syllable once", () => {
      const { textarea, sent, reached } = setup();
      // 저는: the consonant typed after 저 joins it (전) until the next vowel takes it away.
      hangulKey(textarea, { insert: "ㅈ" });
      keyup(textarea, 229);
      hangulKey(textarea, { replace: "저" });
      keyup(textarea, 229);
      hangulKey(textarea, { replace: "전" });
      keyup(textarea, 229);
      hangulKey(textarea, { replace: "저" }, { insert: "느" });
      keyup(textarea, 229);
      hangulKey(textarea, { replace: "는" });
      keyup(textarea, 229);
      expect(shown(sent)).toBe("저는");
      expect(textarea.value).toBe("저는");
      // The space commits the syllable again before its own keydown.
      input(textarea, { inputType: "insertReplacementText", data: "는" });
      keydown(textarea, { key: " ", keyCode: 32 });
      expect(shown(sent)).toBe("저는");
      expect(reached).toEqual(["keydown"]);
    });

    it("keeps every letter when a key is pressed before the last one is released", () => {
      const { textarea, sent } = setup();
      hangulKey(textarea, { insert: "ㅇ" });
      hangulKey(textarea, { replace: "아" });
      hangulKey(textarea, { replace: "안" });
      keyup(textarea, 229);
      hangulKey(textarea, { insert: "ㄴ" });
      hangulKey(textarea, { replace: "녀" });
      hangulKey(textarea, { replace: "녕" });
      expect(shown(sent)).toBe("안녕");
    });

    it("takes the first letter while the space before it is still held", () => {
      const { textarea, sent, reached } = setup();
      keydown(textarea, { key: " ", keyCode: 32 });
      keypress(textarea, " ");
      input(textarea, { inputType: "insertText", data: " " });
      hangulKey(textarea, { insert: "ㅇ" });
      hangulKey(textarea, { replace: "이" });
      hangulKey(textarea, { replace: "입" });
      expect(shown(sent)).toBe("입");
      expect(reached).toEqual(["keydown", "keypress", "insertText"]);
    });

    it("leaves a letter xterm sent from its keypress, and longer replacements, alone", () => {
      const { textarea, sent } = setup();
      keydown(textarea, { key: "ㅇ", keyCode: 68 });
      keypress(textarea, "ㅇ");
      input(textarea, { inputType: "insertText", data: "ㅇ" });
      expect(sent).toEqual([]);
      input(textarea, { inputType: "insertReplacementText", data: "the" });
      expect(sent).toEqual([]);
    });
  });

  it("keeps out of real compositions", () => {
    const { textarea, sent, reached } = setup();
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    keydown(textarea, { key: "Process", keyCode: 229, isComposing: true });
    input(textarea, { inputType: "insertCompositionText", data: "你", isComposing: true });
    expect(sent).toEqual([]);
    expect(reached).toEqual(["compositionstart", "keydown", "insertCompositionText"]);
  });

  it("keeps the input-source switch from ending a composition early", () => {
    // CapsLock with macOS Pinyin: xterm would send the composition on this keydown and again on
    // compositionend.
    const { textarea, reached } = setup();
    composition(textarea, "compositionstart", "");
    keydown(textarea, { key: "CapsLock", keyCode: 20, isComposing: true });
    keydown(textarea, { key: "Unidentified", keyCode: 0, isComposing: true });
    expect(reached).toEqual(["compositionstart", "keydown"]);
  });

  it.each([
    ["aw d", "awd", false],
    ["claude co de", "claudecode", false],
    // WeChat Input Method inserts the `'` itself (#9035); a `'` typed as a separator stays.
    ["ni'hao", "nihao", false],
    ["xi'an", "xi'an", true],
  ])("commits the letters typed for %j without the IME's syllable separators", (shown, typed, quote) => {
    const { textarea } = setup();
    textarea.value = "ls ";
    composition(textarea, "compositionstart", "");
    keydown(textarea, { key: shown.at(-1)!, keyCode: 229, isComposing: true });
    if (quote) keydown(textarea, { key: "'", keyCode: 229, isComposing: true });
    composition(textarea, "compositionupdate", shown);
    textarea.value = `ls ${shown}`;
    composition(textarea, "compositionend", shown);
    expect(textarea.value).toBe(`ls ${typed}`);
  });

  it("keeps the spaces of a phrase macOS Dictation commits", () => {
    // Dictation composes each phrase it hears, without a key going down.
    const { textarea } = setup();
    const phrase = "git status and then git log";
    textarea.value = "";
    composition(textarea, "compositionstart", "");
    composition(textarea, "compositionupdate", phrase);
    textarea.value = phrase;
    composition(textarea, "compositionend", phrase);
    expect(textarea.value).toBe(phrase);
  });

  it.each([
    ["ni hao", "你好"],
    ["helloworld", "hello world"],
  ])("keeps a candidate chosen for %j as committed", (shown, chosen) => {
    const { textarea } = setup();
    composition(textarea, "compositionstart", "");
    composition(textarea, "compositionupdate", shown);
    textarea.value = chosen;
    composition(textarea, "compositionend", chosen);
    expect(textarea.value).toBe(chosen);
  });

  it("stops an IME keydown and its keypress before xterm sees them", () => {
    const { textarea, reached } = setup();
    keydown(textarea, { key: "1", keyCode: 229 });
    keypress(textarea, "1");
    expect(reached).toEqual([]);
  });

  it("clears the textarea after a commit", () => {
    const { textarea } = setup();
    textarea.value = "1";
    keydown(textarea, { key: "1", keyCode: 229 });
    input(textarea, { inputType: "insertText", data: "1" });
    expect(textarea.value).toBe("");
  });

  it("stops listening once disposed", () => {
    const { textarea, sent, dispose } = setup();
    dispose();
    keydown(textarea, { key: "1", keyCode: 229 });
    input(textarea, { inputType: "insertText", data: "1" });
    expect(sent).toEqual([]);
  });
});

describe("ownTerminalInput with xterm", () => {
  type Step =
    | ["keydown" | "keyup", string, number, boolean?]
    | ["keypress", string]
    | ["compositionstart" | "compositionupdate" | "compositionend", string]
    | ["input", string, string | null, string];

  /** Replays a WKWebView event trace on xterm's textarea, setting the value the IME left. */
  async function replay(steps: Step[]) {
    const host = document.createElement("div");
    document.body.append(host);
    const term = new Terminal();
    term.open(host);
    const textarea = term.textarea!;
    const sent: string[] = [];
    term.onData((d) => sent.push(d));
    ownTerminalInput({ host, textarea, send: (d) => sent.push(d) });
    const task = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (const step of steps) {
      if (step[0] === "keydown") {
        const e = keydown(textarea, { key: step[1], keyCode: step[2], isComposing: step[3] });
        // A browser fires no keypress for a keydown xterm cancelled.
        if (!step[3] && !e.defaultPrevented && step[1].length === 1) keypress(textarea, step[1]);
      } else if (step[0] === "keypress") {
        keypress(textarea, step[1]);
      } else if (step[0] === "keyup") {
        keyup(textarea, step[2]);
      } else if (step[0] === "input") {
        textarea.value = step[3];
        input(textarea, { inputType: step[1], data: step[2] ?? undefined, isComposing: step[1] !== "insertText" });
      } else {
        composition(textarea, step[0], step[1]);
      }
      // oxlint-disable-next-line no-await-in-loop -- each IME event must settle before the next event is dispatched
      await task();
    }
    await task();
    term.dispose();
    return sent;
  }

  it("sends `？` on the first and the second press of Shift+/ with a direct-commit IME", async () => {
    const sent = await replay([
      ["keydown", "Shift", 16],
      ["input", "insertText", "？", "？"],
      ["keydown", "？", 229],
      ["keyup", "？", 191],
      ["input", "insertText", "？", "？？"],
      ["keydown", "？", 229],
      ["keyup", "？", 191],
      ["keyup", "Shift", 16],
      ["keydown", "Shift", 16],
      ["keydown", "A", 65],
      ["input", "insertText", "A", "？？A"],
      ["keyup", "A", 65],
      ["keyup", "Shift", 16],
    ]);
    expect(sent).toEqual(["？", "？", "A"]);
  });

  it.each([true, false])("sends a retyped word and following plain keys once (keyup first: %s)", async (release) => {
    // Uppercase typing reaches both keypress and input; lowercase keydown is cancelled by xterm.
    const sent = await replay([
      ["keydown", "ông", 65],
      ["keypress", "ông"],
      ["input", "insertText", "ông", "ông"],
      ...(release ? ([["keyup", "ông", 65]] as Step[]) : []),
      ["keydown", "A", 65],
      ["input", "insertText", "A", "A"],
      ["keyup", "A", 65],
      ["keydown", "b", 66],
      ["input", "insertText", "b", "Ab"],
      ["keyup", "b", 66],
    ]);
    expect(sent).toEqual(["ông", "A", "b"]);
  });

  it.each([
    ["Enter", 13, "\r"],
    ["Tab", 9, "\t"],
    ["Backspace", 8, "\x7f"],
    ["Escape", 27, "\x1b"],
    ["ArrowUp", 38, "\x1b[A"],
    ["ArrowDown", 40, "\x1b[B"],
    ["ArrowLeft", 37, "\x1b[D"],
    ["ArrowRight", 39, "\x1b[C"],
    ["Dead", 0, ""],
    ["Process", 229, ""],
    ["Unidentified", 0, ""],
  ] as const)("leaves %s keydown handling intact after a retyped word", async (key, code, expected) => {
    const sent = await replay([
      ["keydown", "ông", 65],
      ["keypress", "ông"],
      ["input", "insertText", "ông", "ông"],
      ["keyup", "ông", 65],
      ["keydown", key, code],
      ["keyup", key, code],
    ]);
    expect(sent.join("")).toBe("ông" + expected);
  });

  // Text first: `replay` waits between the steps, and xterm reads how far the text goes a task after
  // `compositionupdate`. A browser fires both in one task.
  const update = (text: string): Step[] => [
    ["input", "insertCompositionText", text, text],
    ["compositionupdate", text],
  ];
  const cmd: Step[] = [
    ["keydown", "Meta", 91, true],
    ["keyup", "Meta", 91],
  ];
  const commit = (text: string): Step[] => [
    ["input", "insertFromComposition", text, text],
    ["compositionend", text],
  ];

  it.each<[string, Step[], string]>([
    ["Cmd", [...update("你"), ...cmd, ...commit("你")], "你"],
    ["Cmd twice", [...update("你"), ...cmd, ...update("你好"), ...cmd, ...commit("你好")], "你好"],
    // Zhuyin: the letters are not final yet.
    ["Cmd before the letters are converted", [...update("ㄋㄧ"), ...cmd, ...update("你"), ...commit("你")], "你"],
    ["Cmd after a dead key", [...update("´"), ...cmd, ...commit("é")], "é"],
    [
      "Cmd+V, which the input method takes",
      [...update("你"), ["keydown", "Meta", 91, true], ["keydown", "v", 229, true], ...commit("你")],
      "你",
    ],
    // Dictation: no text was typed, so the spaces stay.
    ["Cmd during dictation", [...update("git status"), ...cmd, ...commit("git status")], "git status"],
    [
      "Cmd+Shift during dictation",
      [...update("git status"), ["keydown", "Meta", 91, true], ["keydown", "Shift", 16, true], ...commit("git status")],
      "git status",
    ],
  ])("sends the commit once after %s", async (_, steps, expected) => {
    const sent = await replay([["compositionstart", ""], ...steps]);
    expect(sent.join("")).toBe(expected);
  });

  it("hands Cmd to xterm again once the composition has ended", () => {
    const { textarea, reached } = setup();
    composition(textarea, "compositionstart", "");
    keydown(textarea, { key: "Meta", keyCode: 91, isComposing: true });
    composition(textarea, "compositionend", "你");
    keydown(textarea, { key: "Meta", keyCode: 91 });
    expect(reached).toEqual(["compositionstart", "compositionend", "keydown"]);
  });

  function composeThenSwitch(before: string, shown: string[]): Step[] {
    const steps: Step[] = [["compositionstart", ""]];
    for (const text of shown) {
      steps.push(
        ["compositionupdate", text],
        ["input", "insertCompositionText", text, before + text],
        ["keydown", text.at(-1)!, 229, true],
        ["keyup", text.at(-1)!, text.toUpperCase().charCodeAt(text.length - 1), true],
      );
    }
    const committed = shown.at(-1)!;
    steps.push(
      ["keydown", "CapsLock", 20, true],
      ["keydown", "Unidentified", 0, true],
      ["input", "deleteCompositionText", null, before],
      ["input", "insertFromComposition", committed, before + committed],
      ["compositionend", committed],
      ["keyup", "CapsLock", 20],
    );
    return steps;
  }

  it("sends what was typed once when macOS Pinyin switches to English mid-composition", async () => {
    // Safari trace: `awd` in Pinyin, CapsLock, `cl` in English, CapsLock, `claudecode` in Pinyin,
    // CapsLock. Before: "aw d" and "claude code" were each sent twice.
    const sent = await replay([
      ...composeThenSwitch("", ["a", "a w", "aw d"]),
      ["keydown", "c", 67],
      ["input", "insertText", "c", "awdc"],
      ["keyup", "c", 67],
      ["keydown", "l", 76],
      ["input", "insertText", "l", "awdcl"],
      ["keyup", "l", 76],
      ["keydown", "CapsLock", 20],
      ["keydown", "Unidentified", 0],
      ["keyup", "CapsLock", 20],
      ...composeThenSwitch("awdcl", [
        "c",
        "c l",
        "c la",
        "cl au",
        "claud",
        "claude",
        "claude c",
        "claude co",
        "claude co d",
        "claude code",
      ]),
    ]);
    expect(sent).toEqual(["awd", "c", "l", "claudecode"]);
  });
});
