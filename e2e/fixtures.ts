/** Shared helpers: open the workbench with the injected sample project and fail on page errors. */
import { expect, test as base, type Locator, type Page } from "@playwright/test";

export const PROJECT = "acme-api";

/** Boots the workbench and returns a check that no uncaught page error arrived during the test. */
const bootWorkbench = async (page: Page) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => {
    // Not an error: the observer reports the rest in the next frame (platform/boot.ts skips it too).
    if (!e.message.startsWith("ResizeObserver loop")) errors.push(e.stack || e.message);
  });
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /acme-api/ })).toBeVisible();
  // The start-up splash swallows raw mouse presses until it has faded out.
  await expect(page.locator("#splash")).toHaveCount(0);
  return () => expect(errors, "uncaught page errors").toEqual([]);
};

export const test = base.extend<{ workbench: Page }>({
  // Every spec presses ⌘-shortcuts; CodeMirror picks Mod-key bindings from navigator.platform, not the user agent,
  // so without this they silently become Ctrl on the Linux CI. Press them as `Meta+…`: `ControlOrMeta` follows
  // the host, so it is only for the browser's own shortcuts, like copying a selection.
  page: async ({ page }, provide) => {
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "platform", { get: () => "MacIntel" }));
    await provide(page);
  },
  workbench: async ({ page }, provide) => {
    const done = await bootWorkbench(page);
    await provide(page);
    done();
  },
});

/** Like `test`, but the page reads as a non-mac host: ⌥ becomes Ctrl, so Ctrl+drag copies from the press. */
export const testWindows = base.extend<{ workbench: Page }>({
  page: async ({ page }, provide) => {
    await page.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, "userAgent", { get: () => "Mozilla/5.0 (X11; Linux x86_64)" }),
    );
    await provide(page);
  },
  workbench: async ({ page }, provide) => {
    const done = await bootWorkbench(page);
    await provide(page);
    done();
  },
});

export { expect };

/** Single-finger gestures for Chromium's touch emulation. */
export async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", x?: number, y = 350) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y }] });
  return {
    down: (x: number, y?: number) => send("touchStart", x, y),
    move: (x: number, y?: number) => send("touchMove", x, y),
    up: () => send("touchEnd"),
    cancel: () => send("touchCancel"),
  };
}

/** A translating phone sheet can round the two edges of a touch target independently. */
export async function waitForPhoneSheetLayout(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const sheets = document.querySelectorAll("[data-phone-sheet], [data-dialog-backdrop]");
    await Promise.allSettled([...sheets].flatMap((el) => el.getAnimations().map((a) => a.finished)));
  });
}

/**
 * The size a tap still lands on, enlarged hit areas included: how far from the control's centre
 * `elementFromPoint` keeps finding it (or, for an input, its label).
 */
export async function hitSize(target: Locator): Promise<{ width: number; height: number }> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const [cx, cy] = [r.left + r.width / 2, r.top + r.height / 2];
    const labels = el instanceof HTMLInputElement && el.labels ? [...el.labels] : [];
    const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
    const hits = (x: number, y: number) => {
      const at = document.elementFromPoint(x, y);
      return !!at && (el.contains(at) || labels.some((label) => label.contains(at)));
    };
    // A target that reaches the screen edge extends past it: a finger there still lands on it.
    const reach = (dx: number, dy: number) => {
      let d = 0;
      for (; d < 64; d++) {
        const [x, y] = [cx + dx * (d + 1), cy + dy * (d + 1)];
        if (!inside(x, y)) return 64;
        if (!hits(x, y)) break;
      }
      return d;
    };
    if (!inside(cx, cy) || !hits(cx, cy)) return { width: 0, height: 0 };
    return { width: reach(-1, 0) + reach(1, 0) + 1, height: reach(0, -1) + reach(0, 1) + 1 };
  });
}

/** What `stubDesktop` installs on `window.__ipc`; handlers are defined inside `page.evaluate`. */
export interface IpcStub {
  /** Command name as the backend registers it (`lsp_goto`) → its answer; throw `{ kind, message }` for an `IdeError`. */
  handlers: Record<string, (args: Record<string, unknown>) => unknown>;
  calls: { cmd: string; args: Record<string, unknown> }[];
  /** Sends one message down a `Channel` passed to a command. */
  send(channel: unknown, message: unknown): void;
  /** Emits an `IdeEvent` the way the backend does. */
  emit(event: { type: string } & Record<string, unknown>): void;
  dispatch(event: string, payload: unknown): void;
}

declare global {
  interface Window {
    __ipc: IpcStub;
    /** Releases a stubbed answer a test holds back on purpose (see the ⌥⏎ popup test). */
    __releaseActions?: (() => void) | null;
  }
}

/** Switches the Project tool window to a named view (e.g. "Solution") through its title menu. */
export async function selectProjectView(page: Page, name: string) {
  const project = page.locator('[data-toolwindow="project"]');
  const header = project.locator("header");
  await header.getByRole("button", { name: "Project", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  await expect(header.getByRole("button", { name, exact: true })).toBeVisible();
}

/**
 * Switches the page into desktop mode over a stubbed native layer: commands with a handler answer,
 * every other command fails as unavailable, the way a backend without that feature does. Documents
 * keep their in-memory backend; the project tree keeps its sample only while it isn't reloaded, so
 * open files from it before stubbing.
 */
export async function stubDesktop(page: Page) {
  await page.evaluate(async () => {
    // Documents stay in memory: the editor's backend is chosen once, on first use.
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend();
    const callbacks = new Map<number, (message: unknown) => void>();
    const channelIndex = new Map<number, number>();
    const listeners: { event: string; handler: number }[] = [];
    let nextCallback = 1;
    const ipc: IpcStub = {
      // This window is the only one.
      handlers: {
        "plugin:window|get_all_windows": () => [],
        // The in-memory project keeps deleted files for Undo, like the Trash.
        fs_has_trash: () => true,
        // The browser workbench opens its sample project as trusted.
        project_trust_status: ({ path }) => {
          const trusted = path === "/dev/acme-api";
          return { root: path, trusted, decided: trusted };
        },
      },
      calls: [],
      send(channel, message) {
        const id = (channel as { id: number }).id;
        const index = channelIndex.get(id) ?? 0;
        channelIndex.set(id, index + 1);
        callbacks.get(id)?.({ index, message });
      },
      emit(event) {
        ipc.dispatch("ide://event", event);
      },
      dispatch(event, payload) {
        for (const l of listeners) {
          if (l.event === event) callbacks.get(l.handler)?.({ event, id: 0, payload });
        }
      },
    };
    window.__ipc = ipc;
    Object.defineProperty(window, "__TAURI_EVENT_PLUGIN_INTERNALS__", {
      configurable: true,
      value: { unregisterListener: () => {} },
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
        transformCallback(cb: (message: unknown) => void) {
          const id = nextCallback++;
          callbacks.set(id, cb);
          return id;
        },
        unregisterCallback(id: number) {
          callbacks.delete(id);
        },
        convertFileSrc: (path: string) => path,
        async invoke(cmd: string, args: Record<string, unknown> = {}) {
          ipc.calls.push({ cmd, args });
          if (cmd === "plugin:event|listen") {
            listeners.push({ event: args.event as string, handler: args.handler as number });
            return listeners.length;
          }
          const handler = ipc.handlers[cmd];
          // Mouse hovers ask for the hover plus its plugin source; a spec that stubs only
          // `lsp_hover` gets that hover with no source, as from a backend without plugins.
          if (!handler && cmd === "lsp_mouse_hover" && ipc.handlers.lsp_hover) {
            return [await ipc.handlers.lsp_hover(args), null];
          }
          // A spec that stubs only `agent_entries` gets the same entries with their images inline.
          if (!handler && cmd === "agent_conversation" && ipc.handlers.agent_entries) {
            return { entries: await ipc.handlers.agent_entries(args), images: [] };
          }
          // The phone reads a page of them, compressed.
          if (!handler && cmd === "agent_entries_mobile" && ipc.handlers.agent_entries) {
            const { before, from } = args as { before: number | null; from: number | null };
            const start = from ?? 0;
            const page = ((await ipc.handlers.agent_entries(args)) as unknown[]).slice(start, before ?? undefined);
            const packed = new Blob([JSON.stringify(page)]).stream().pipeThrough(new CompressionStream("gzip"));
            const bytes = new Uint8Array(await new Response(packed).arrayBuffer());
            const entries = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
            return { start, earlier: [], entries, images: [] };
          }
          // On macOS the IDE has a panel of its own for one file or folder.
          if (!handler && cmd === "pick_link") return (await ipc.handlers["plugin:dialog|open"]?.(args)) ?? null;
          // Tauri plugin calls (windows, events) succeed quietly; app commands are what tests stub.
          if (!handler && cmd.startsWith("plugin:")) return null;
          if (!handler) throw { kind: "unavailable", message: `${cmd} is not stubbed`, detail: null };
          return handler(args);
        },
      },
    });
    const ipcModule = "/src/platform/ipc.ts";
    const { ideEventsReady } = await import(/* @vite-ignore */ ipcModule);
    await ideEventsReady();
  });
}

/**
 * Makes `settings_set` answer like the backend: the dotted key lands in the project store (and
 * `null` removes it), so toolbar toggles that write a setting behave as they do in the app.
 */
export async function stubSettingsWrites(page: Page) {
  await page.evaluate(async () => {
    const storeModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ storeModule);
    window.__ipc.handlers.settings_set = (args) => {
      const { key, value } = args as { key: string; value: string };
      const next = structuredClone(useProject.getState().settings ?? {}) as Record<string, unknown>;
      const path = key.split(".");
      let node = next;
      for (const seg of path.slice(0, -1)) {
        node[seg] ??= {};
        node = node[seg] as Record<string, unknown>;
      }
      const last = path[path.length - 1]!;
      const parsed: unknown = JSON.parse(value);
      if (parsed === null) delete node[last];
      else node[last] = parsed;
      useProject.setState({ settings: next as never });
      return next;
    };
  });
}

/** The commands the page has invoked so far under `stubDesktop`, by name. */
/** The text of an editor-based field (`src/editor/TextField.tsx`), as a textarea's value: one line per row, placeholder left out. */
export async function fieldText(field: Locator): Promise<string> {
  return field.evaluate((el) =>
    [...el.querySelectorAll(".cm-line")]
      .map((line) => {
        const copy = line.cloneNode(true) as Element;
        for (const hint of copy.querySelectorAll(".cm-placeholder")) hint.remove();
        return copy.textContent ?? "";
      })
      .join("\n"),
  );
}

export async function ipcCalls(page: Page, cmd: string): Promise<Record<string, unknown>[]> {
  return page.evaluate((cmd) => window.__ipc.calls.filter((c) => c.cmd === cmd).map((c) => c.args), cmd);
}

/** Tool windows currently laid out (visible) in the workbench. */
export async function visibleToolWindows(page: Page): Promise<string[]> {
  return page
    .locator("section[aria-label]")
    .evaluateAll((els) =>
      els
        .filter((e) => (e as HTMLElement).offsetParent !== null && e.getBoundingClientRect().width > 0)
        .map((e) => e.getAttribute("aria-label") ?? ""),
    );
}

export async function doubleShift(page: Page) {
  // The gesture window is 300 ms (DOUBLE_TAP_STEP_MS). On a loaded CI runner two
  // `press` calls can land further apart than that — one CI trace showed 344 ms —
  // and the gesture is silently dropped. A real user in the same situation just
  // taps Shift again, so retry the gesture once before giving up. The header
  // button is not a fallback here: the shortcut itself is what callers exercise.
  const dialog = page.getByRole("dialog", { name: "Search Everywhere" });
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.keyboard.press("Shift");
    await page.keyboard.press("Shift");
    try {
      await dialog.waitFor({ state: "visible", timeout: 400 });
      return;
    } catch {
      // The gesture missed its window; tap again.
    }
  }
}

/** Opens a top-level sample file from the Project tree and waits for the editor. */
export async function openFromTree(page: Page, name: string) {
  await page.getByRole("treeitem", { name, exact: true }).dblclick();
  const tab = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  // Scope to the tab's own panel: other CodeMirror instances (the agent composer) may
  // sit before the file editor in the DOM. The panel id is `editor-<pane>-panel-<tabId>`
  // and the tab id is a document URI, so the id holds characters a `#id` selector cannot
  // take raw; an attribute selector takes any characters, and a missing panel falls
  // back to the first editor instead of resolving to nothing.
  const panelId = await tab.getAttribute("aria-controls");
  const panel = panelId ? page.locator(`[id="${panelId}"]`) : page.locator("[data-panel-missing]");
  const editor = (await panel.count()) ? panel.locator(".cm-editor").first() : page.locator(".cm-editor").first();
  await expect(editor.locator(".cm-content")).not.toBeEmpty();
  return editor;
}
