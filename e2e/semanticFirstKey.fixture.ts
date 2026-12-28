// Opt-in desktop check in a Vite-backed OpenIDEA window. Enable a context-switching
// plugin (code → ABC, comment → Simplified Pinyin). Open a scratch .js file:
// let value = 0;
// // long comment
// In the WebView inspector run:
//   import("/e2e/semanticFirstKey.fixture.ts").then(m => m.observeFirstKey()).then(console.log, console.error)
// Click after "let v" (verify ABC), press Down then immediately n, and check the result.
// Cancel composition, restore the fixture and repeat from after "// lo" (verify Pinyin)
// with Up then n. No system input source is selected by this probe.
import { activeEditor } from "../src/editor/api";

export function checkFirstKey(target: "code" | "comment", kind: string, data: string | null, elapsed: number) {
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 150)
    throw Error("Inconclusive: repeat within 150 ms of moving");
  if (data !== "n") throw Error("Expected n as the first input");
  const preedit = kind === "compositionupdate" || kind === "insertCompositionText";
  if (target === "code" && preedit) throw Error("First n entered composition in code");
  if (target === "comment" && kind === "insertText") throw Error("First n bypassed composition in comment");
  if (!preedit && kind !== "insertText") throw Error("Unexpected first input: " + kind);
  return { target, kind, elapsed };
}

export function observeFirstKey() {
  const view = activeEditor()?.view;
  if (!view || view.state.doc.toString().trimEnd() !== "let value = 0;\n// long comment") {
    throw Error("Open the two-line scratch fixture first");
  }
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const dom = view.contentDOM;
    let arrow: number | undefined;
    let key: number | undefined;
    let target: "code" | "comment";
    const timeout = setTimeout(() => fail("No first input within 30 seconds"), 30000);
    function stop() {
      clearTimeout(timeout);
      controller.abort();
    }
    function fail(reason: string) {
      stop();
      reject(Error(reason));
    }
    dom.addEventListener(
      "keydown",
      (event) => {
        if (arrow !== undefined) {
          if (
            key !== undefined ||
            !event.isTrusted ||
            (event.code !== "KeyN" && event.key !== "n" && event.keyCode !== 229)
          ) {
            return fail("Expected a single n after the arrow");
          }
          key = event.timeStamp;
          return;
        }
        const { state } = view;
        const { head, empty } = state.selection.main;
        const line = state.doc.lineAt(head);
        target = line.number === 1 ? "comment" : "code";
        if (
          !event.isTrusted ||
          !empty ||
          head !== line.from + 5 ||
          event.key !== (target === "comment" ? "ArrowDown" : "ArrowUp") ||
          event.isComposing
        ) {
          return fail("Check initial caret position, input source and arrow");
        }
        arrow = event.timeStamp;
      },
      options,
    );
    dom.addEventListener("blur", () => fail("Editor lost focus"), options);
    const input = (event: InputEvent | CompositionEvent) => {
      if (event.type === "compositionupdate" && !event.data) return;
      stop();
      const { state } = view;
      const line = state.doc.lineAt(state.selection.main.head);
      if (!event.isTrusted || !view.hasFocus || arrow === undefined || line.number !== (target === "code" ? 1 : 2)) {
        return fail("Missing trusted movement to the target line");
      }
      try {
        resolve(
          checkFirstKey(
            target,
            "inputType" in event ? event.inputType : event.type,
            event.data,
            (key ?? event.timeStamp) - arrow,
          ),
        );
      } catch (error) {
        reject(error);
      }
    };
    dom.addEventListener("compositionupdate", input, options);
    dom.addEventListener("beforeinput", input, options);
  });
}
