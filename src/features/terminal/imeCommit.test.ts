import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { IME_COMMIT_TIMEOUT_MS, ImeCommitGate, type ImeScheduler } from "./imeCommit";

/** Runs queued callbacks in order, the way setTimeout(0) drains after the current event. */
function manualScheduler() {
  let next = 1;
  const tasks = new Map<number, () => void>();
  const scheduler: ImeScheduler = {
    after: (callback) => {
      const id = next++;
      tasks.set(id, callback);
      return id;
    },
    cancel: (id) => {
      tasks.delete(id);
    },
  };
  const run = () => {
    for (const [id, task] of [...tasks]) {
      tasks.delete(id);
      task();
    }
  };
  return { scheduler, run, pending: () => tasks.size };
}

function gateWithRebase() {
  const { scheduler, run, pending } = manualScheduler();
  let rebased = 0;
  const gate = new ImeCommitGate(() => rebased++, scheduler);
  return { gate, run, pending, rebases: () => rebased };
}

/** Collects the emissions that reach the PTY, like `Session.fromTerminal`. */
function emitter(gate: ImeCommitGate) {
  const sent: string[] = [];
  return { sent, emit: (data: string) => gate.accept(data) && sent.push(data) };
}

describe("ImeCommitGate", () => {
  it.each(["\x1b[<65;3;2M", "\x1b[A", "\x1b[200~paste\x1b[201~"])(
    "keeps control input out of the commit's text quota: %j",
    (control) => {
      const { gate } = gateWithRebase();
      const { sent, emit } = emitter(gate);
      gate.begin();
      emit(control);
      emit("，");
      emit(control);
      emit("好，");
      expect(sent).toEqual([control, "，", control]);
    },
  );

  it("still drops a stale IME deletion but lets a real Backspace through", () => {
    const { gate } = gateWithRebase();
    const { sent, emit } = emitter(gate);
    gate.begin();
    emit("，");
    emit("\x7f");
    gate.keystroke();
    emit("\x7f");
    expect(sent).toEqual(["，", "\x7f"]);
  });

  it.each([true, false])("preserves terminal replies during an IME commit (text first: %s)", async (textFirst) => {
    const { gate } = gateWithRebase();
    const { sent, emit } = emitter(gate);
    const term = new Terminal();
    term.onData(emit);
    try {
      gate.begin();
      if (textFirst) term.input("，");
      await new Promise<void>((done) => term.write("\x1b[6n\x1b[c", done));
      if (!textFirst) term.input("，");
      term.input("好，");
      expect(sent).toEqual(textFirst ? ["，", "\x1b[1;1R", "\x1b[?1;2c"] : ["\x1b[1;1R", "\x1b[?1;2c", "，"]);
    } finally {
      term.dispose();
    }
  });

  it("takes the first emission of a commit and drops the repeated one", () => {
    const { gate } = gateWithRebase();
    gate.begin();
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(false);
  });

  it("keeps the real text of the pi case and drops the stale suffix", () => {
    // xterm sends the committed diff first, then a stale `value.substring(start)`.
    const { gate, run } = gateWithRebase();
    const { sent, emit } = emitter(gate);
    gate.begin();
    emit("在吗");
    gate.finish();
    emit("好在吗");
    run();
    expect(sent).toEqual(["在吗"]);
  });

  it("lets a key the IME did not take through right after a commit", () => {
    // Punctuation committed directly, then Enter within the commit's timeout: Enter must run.
    const { gate, rebases } = gateWithRebase();
    const { sent, emit } = emitter(gate);
    gate.begin();
    emit("，");
    gate.keystroke();
    emit("\r");
    expect(sent).toEqual(["，", "\r"]);
    expect(rebases()).toBe(1);
    // Outside a commit, or during a composition, a keystroke changes nothing.
    gate.keystroke();
    gate.compositionStart();
    gate.keystroke();
    expect(rebases()).toBe(1);
  });

  it("starts a new commit on the next IME keystroke even inside the timeout", () => {
    // Two commits can arrive back to back; the second must not be swallowed by the first
    // commit's still-running timeout.
    const { gate } = gateWithRebase();
    gate.begin();
    expect(gate.accept("text")).toBe(true);
    gate.begin();
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(false);
  });

  it("drops the stale suffix of a WebKitGTK punctuation commit without compositionstart", () => {
    // fcitx5 commits `，` as insertFromComposition + compositionend without compositionstart:
    // xterm sends the keydown diff `，`, then compositionend emits `好，` from the previous
    // composition's position. That suffix is what showed up as a duplicate in the terminal.
    const { gate, run, rebases } = gateWithRebase();
    const { sent, emit } = emitter(gate);
    gate.begin();
    emit("，");
    gate.finish();
    emit("好，");
    run();
    expect(sent).toEqual(["，"]);
    expect(rebases()).toBe(1);
  });

  it("stands down for a real composition, then gates the next commit again", () => {
    // compositionstart must not disable the gate for the whole session: the very next
    // punctuation commit still needs deduplication.
    const { gate, run, rebases } = gateWithRebase();
    gate.begin();
    gate.compositionStart();
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(true);
    gate.finish();
    run();
    expect(rebases()).toBe(1);

    gate.begin();
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(false);
  });

  it("sends the same syllable typed again while the one before is still to be sent", () => {
    const { gate, run } = gateWithRebase();
    const sent: string[] = [];
    const emit = (data: string) => {
      const text = gate.remaining(data);
      if (text && gate.accept(text)) sent.push(text);
    };
    gate.compositionStart();
    for (let i = 0; i < 2; i++) {
      gate.finish();
      gate.compositionStart();
      emit("ㅋ");
      run();
    }
    gate.finish();
    emit("ㅋ");
    run();
    expect(sent).toEqual(["ㅋ", "ㅋ", "ㅋ"]);
  });

  it("takes text a key sent early off two compositions sent together", () => {
    const { gate } = gateWithRebase();
    gate.compositionStart();
    expect(gate.remaining("再说一次")).toBe("再说一次");
    gate.finish();
    gate.compositionStart();
    gate.finish();
    expect(gate.remaining("再说一次完")).toBe("完");
  });

  it("takes text a key sent early off its own composition only", () => {
    const { gate, run } = gateWithRebase();
    gate.compositionStart();
    expect(gate.remaining("你")).toBe("你");
    gate.finish();
    gate.compositionStart();
    expect(gate.remaining("你好")).toBe("好");
    run();
    gate.finish();
    run();

    // Cancelled after the key: nothing follows, and a paste into the next composition stays whole.
    gate.compositionStart();
    expect(gate.remaining("你")).toBe("你");
    gate.finish();
    gate.compositionStart();
    run();
    expect(gate.remaining("你")).toBe("你");
  });

  it("sends composed text once when a key made xterm send it before the composition ended", () => {
    const { gate, run } = gateWithRebase();
    const sent: string[] = [];
    const emit = (data: string) => {
      const text = gate.remaining(data);
      if (text && gate.accept(text)) sent.push(text);
    };
    gate.compositionStart();
    emit("你好");
    emit("\r");
    gate.finish();
    emit("你好世界");
    run();
    expect(sent).toEqual(["你好", "\r", "世界"]);

    // The next one composes the same text, without such a key.
    gate.compositionStart();
    gate.finish();
    emit("你好");
    run();
    expect(sent).toEqual(["你好", "\r", "世界", "你好"]);
  });

  it("accepts every emission while composing", () => {
    const { gate } = gateWithRebase();
    gate.compositionStart();
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(true);
  });

  it("rebases after a composition that xterm sent by itself", () => {
    const { gate, run, rebases } = gateWithRebase();
    gate.compositionStart();
    gate.finish();
    expect(rebases()).toBe(0);
    run();
    expect(rebases()).toBe(1);
  });

  it("rebases after a commit whose compositionend arrives, not before", () => {
    const { gate, run, rebases } = gateWithRebase();
    gate.begin();
    expect(gate.accept("text")).toBe(true);
    gate.finish();
    expect(rebases()).toBe(0);
    run();
    expect(rebases()).toBe(1);
  });

  it("opens a commit from a composition input when no keydown preceded it", () => {
    const { gate } = gateWithRebase();
    gate.input();
    expect(gate.accept("text")).toBe(true);
    expect(gate.accept("text")).toBe(false);
    // A second input event belongs to the same commit and must not reopen it.
    gate.input();
    expect(gate.accept("text")).toBe(false);
  });

  it("closes a commit whose compositionend never arrives", () => {
    const { gate, run, pending, rebases } = gateWithRebase();
    gate.begin();
    expect(pending()).toBe(1);
    run();
    expect(IME_COMMIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(rebases()).toBe(1);
    expect(gate.accept("text")).toBe(true);
  });

  it("does not rebase into a composition that started before the close ran", () => {
    const { gate, run, rebases } = gateWithRebase();
    gate.begin();
    gate.finish();
    gate.compositionStart();
    run();
    expect(rebases()).toBe(0);
  });
});
