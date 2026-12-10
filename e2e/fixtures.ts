/** Shared helpers: open the workbench with the injected sample project and fail on page errors. */
import { expect, test as base, type Locator, type Page } from "@playwright/test";

export const PROJECT = "acme-api";

export const test = base.extend<{ workbench: Page }>({
  // Every spec presses ⌘-shortcuts; CodeMirror picks Mod-key bindings from navigator.platform, not the user agent,
  // so without this they silently become Ctrl on the Linux CI.
  page: async ({ page }, provide) => {
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "platform", { get: () => "MacIntel" }));
    await provide(page);
  },
  workbench: async ({ page }, provide) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.stack ?? e.message));
    await page.goto("/");
    await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
    await expect(page.getByRole("treeitem", { name: /acme-api/ })).toBeVisible();
    // The start-up splash swallows raw mouse presses until it has faded out.
    await expect(page.locator("#splash")).toHaveCount(0);
    await provide(page);
    expect(errors, "uncaught page errors").toEqual([]);
  },
});

export { expect };

/** What the desktop stubs install on `window.__ipc`. */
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

// This runs in the page, both as a Playwright init script and after the browser workbench boots.
function installDesktopIpc(label: string) {
  const callbacks = new Map<number, (message: unknown) => void>();
  const channelIndex = new Map<number, number>();
  const listeners: { event: string; handler: number }[] = [];
  let nextCallback = 1;
  const ipc: IpcStub = {
    // This window is the only one.
    handlers: {
      "plugin:window|get_all_windows": () => [],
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
      metadata: { currentWindow: { label }, currentWebview: { label, windowLabel: label } },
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
        // Tauri plugin calls (windows, events) succeed quietly; app commands are what tests stub.
        if (!handler && cmd.startsWith("plugin:")) return null;
        if (!handler) throw { kind: "unavailable", message: `${cmd} is not stubbed`, detail: null };
        return handler(args);
      },
    },
  });
}

/** Stubs the native layer before the unmodified HTML entry point runs. `configure` runs in the page. */
export async function stubDesktopAtStartup<T>(page: Page, label: string, configure: (options: T) => void, options: T) {
  await page.addInitScript(`(() => {
    if (window !== window.top) return;
    (${installDesktopIpc.toString()})(${JSON.stringify(label)});
    (${configure.toString()})(${JSON.stringify(options)});
  })()`);
}

/**
 * Switches the page into desktop mode over a stubbed native layer: commands with a handler answer,
 * every other command fails as unavailable, the way a backend without that feature does. Documents
 * keep their in-memory backend; the project tree keeps its sample only while it isn't reloaded, so
 * open files from it before stubbing.
 */
export async function stubDesktop(page: Page, label = "main") {
  await page.evaluate(async () => {
    // Documents stay in memory: the editor's backend is chosen once, on first use.
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend();
  });
  await page.evaluate(installDesktopIpc, label);
  await page.evaluate(async () => {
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
  await page.keyboard.press("Shift");
  await page.keyboard.press("Shift");
}

/** Opens a top-level sample file from the Project tree and waits for the editor. */
export async function openFromTree(page: Page, name: string) {
  await page.getByRole("treeitem", { name, exact: true }).dblclick();
  await expect(page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const editor = page.locator(".cm-editor").first();
  await expect(editor.locator(".cm-content")).not.toBeEmpty();
  return editor;
}
