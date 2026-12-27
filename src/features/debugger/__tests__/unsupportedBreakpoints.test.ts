import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import {
  addFieldWatchpoint,
  addMethodBreakpoint,
  loadSpecialBreakpoints,
  syncSpecial,
  useSpecialBreakpoints,
} from "../breakpoints/special";
import { loadBreakpoints } from "../breakpoints/store";
import { breakpointGutter } from "../editor/breakpointGutter";
import styles from "../editor/editor.module.css";
import { handleDebugEvent, useDebug, type DebugSession } from "../state";

const REASON = "Method breakpoints are not supported by this debugger";
const ipc = vi.hoisted(() => ({
  debugSetFunctionBreakpoints: vi.fn(),
  debugSetDataBreakpoints: vi.fn(),
  debugReplaceBreakpoints: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const path = "/p/A.java";
const session = (id: number, functionBreakpoints: boolean, dataBreakpoints: boolean) =>
  ({
    id,
    status: "running",
    parent: null,
    frames: [],
    caps: { functionBreakpoints, dataBreakpoints },
  }) as unknown as DebugSession;
const run = (...sessions: DebugSession[]) =>
  useDebug.setState({ sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), active: sessions[0]!.id });
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  localStorage.clear();
  useProject.setState({ project: null, settings: null });
  loadBreakpoints("/p");
  loadSpecialBreakpoints("/p");
  ipc.debugSetFunctionBreakpoints.mockResolvedValue({
    status: "ok",
    data: [{ line: 0, verified: false, message: REASON }],
  });
  ipc.debugSetDataBreakpoints.mockResolvedValue({ status: "ok", data: [{ line: 0, verified: true, message: null }] });
});
afterEach(() => {
  loadSpecialBreakpoints(null);
  loadBreakpoints(null);
  useDebug.setState({ sessions: {}, active: null });
  vi.clearAllMocks();
});

it("shows why a method breakpoint does not stop when its gutter icon is hovered", async () => {
  const method = addMethodBreakpoint("a.A#run", { path, line: 0 });
  const ctx = { doc: 1, path, language: "java", uiMode: null, readOnly: false };
  const view = new EditorView({
    state: EditorState.create({ doc: "void run() {\n}", extensions: [lineNumbers(), breakpointGutter(ctx)] }),
    parent: document.body,
  });
  try {
    useSpecialBreakpoints.setState({ status: { [method.id]: { verified: false, message: REASON, line: 0 } } });
    run(session(1, false, false));
    await settle();
    const icon = view.dom.querySelector<HTMLElement>(`.cm-lineNumbers .${styles.unverified}`)!;
    const hover = () => icon.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    hover();
    expect(icon.title).toBe(REASON);
    useDebug.setState({ sessions: {}, active: null });
    hover();
    expect(icon.title).toBe("");
  } finally {
    view.destroy();
  }
});

it("re-reads what the remaining debugger supports when another session ends", async () => {
  const method = addMethodBreakpoint("a.A#run", { path, line: 0 });
  addFieldWatchpoint({ dataId: "a.A#n", label: "A.n" }, { path, line: 1 });
  useSpecialBreakpoints.setState({ status: { [method.id]: { verified: true, message: null, line: 0 } } });
  // Java under java-debug beside a debugger with field watchpoints only.
  run(session(1, true, true), session(2, false, true));
  handleDebugEvent(1, { kind: "terminated" });
  await settle();
  expect(useSpecialBreakpoints.getState().status[method.id]).toMatchObject({ verified: false, message: REASON });
  // Sending a debugger the same list again can restart its hit counts.
  expect(ipc.debugSetDataBreakpoints).not.toHaveBeenCalled();
});

it("ignores an answer from before a session ended", async () => {
  const method = addMethodBreakpoint("a.A#run", { path, line: 0 });
  const field = addFieldWatchpoint({ dataId: "a.A#n", label: "A.n" }, { path, line: 1 });
  const answer = (verified: boolean) => ({ status: "ok", data: [{ line: 0, verified, message: null }] });
  let reply!: (value: ReturnType<typeof answer>) => void;
  const hold = () => ipc.debugSetFunctionBreakpoints.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
  hold();
  run(session(1, true, true), session(2, false, true), session(3, false, true));
  const edited = syncSpecial();
  handleDebugEvent(1, { kind: "terminated" });
  await settle();
  reply(answer(true));
  await edited;
  const status = () => useSpecialBreakpoints.getState().status;
  expect(status()[method.id]).toMatchObject({ verified: false, message: REASON });
  expect(status()[field.id]).toMatchObject({ verified: true });

  // Neither does one bring states back once nothing runs.
  hold();
  handleDebugEvent(2, { kind: "terminated" });
  handleDebugEvent(3, { kind: "terminated" });
  reply(answer(false));
  await settle();
  expect(status()).toEqual({});
});

it("sends nothing when a session ends beside one that may support both kinds, or without such breakpoints", async () => {
  run(session(1, false, false), session(2, false, false));
  handleDebugEvent(1, { kind: "terminated" });
  addMethodBreakpoint("a.A#run", { path, line: 0 });
  run(session(1, false, false), session(2, true, true));
  handleDebugEvent(1, { kind: "terminated" });
  run(session(1, false, false), { ...session(2, false, false), caps: null });
  handleDebugEvent(1, { kind: "terminated" });
  await settle();
  expect(ipc.debugSetFunctionBreakpoints).not.toHaveBeenCalled();
});
