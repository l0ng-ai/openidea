import type { WindowTab } from "../bindings";

type Entry = { label: string; root: string | null };
type SavedGroup = { active: string; tabs: Entry[] };
type WebTab = Entry & {
  frame: HTMLIFrameElement;
  name: string;
  files: string[];
  refresh?: () => void;
  close?: () => Promise<boolean>;
  openFiles?: (files: string[]) => Promise<void>;
  dirty?: () => boolean;
  command: (name: string, args: Record<string, unknown>) => Promise<unknown> | undefined;
  projectChanged: (root: string | null, name: string) => void;
  updateTitle: (value: string) => void;
};

export type WebTabFrame = HTMLIFrameElement & { openIdeaTab?: WebTab };

function restore(key: string, initial: Entry): SavedGroup {
  try {
    const saved: SavedGroup = JSON.parse(sessionStorage.getItem(key) || "null");
    if (
      saved?.tabs?.length &&
      saved.tabs.some((item) => item.label === saved.active) &&
      saved.tabs.every(
        ({ label, root }) =>
          typeof label === "string" &&
          /^[a-zA-Z0-9_-]{1,64}$/.test(label) &&
          (root === null || typeof root === "string"),
      ) &&
      new Set(saved.tabs.map(({ label }) => label)).size === saved.tabs.length
    )
      return saved;
  } catch {
    // A storage restriction should never prevent the first workbench from starting.
  }
  return { active: initial.label, tabs: [initial] };
}

// Each workbench needs its own module state, editor, keyboard dispatcher and server window.
// Use the packaged entry assets only. Project names, paths and files stay out of HTML.
function workbenchShell() {
  const panel = document.implementation.createHTMLDocument("OpenIDEA");
  panel.documentElement.lang = "en";
  panel.documentElement.dataset.theme = document.documentElement.dataset.theme;
  panel.documentElement.setAttribute("writingsuggestions", "false");
  const web = panel.createElement("meta");
  web.name = "openidea-web";
  web.content = "1";
  panel.head.append(web);
  const boot = panel.createElement("script");
  boot.src = new URL("./boot.js", document.baseURI).href;
  panel.head.append(boot);
  for (const sheet of document.querySelectorAll<HTMLLinkElement>('head link[rel="stylesheet"]')) {
    if (new URL(sheet.href).origin !== location.origin) continue;
    const copy = panel.createElement("link");
    copy.rel = "stylesheet";
    copy.href = sheet.href;
    panel.head.append(copy);
  }
  const root = panel.createElement("div");
  root.id = "root";
  panel.body.append(root);
  const splash = document.getElementById("splash");
  if (splash) panel.body.append(panel.importNode(splash, true));
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  if (!entry || new URL(entry.src).origin !== location.origin) throw new Error("Missing OpenIDEA entry point");
  const script = panel.createElement("script");
  script.type = "module";
  script.src = entry.src;
  panel.body.append(script);
  return "<!doctype html>" + panel.documentElement.outerHTML;
}

export function startWebTabs(label: string) {
  const html = workbenchShell();
  const requested = new URLSearchParams(location.search).get("project");
  const key = JSON.stringify(["openidea.web.tabs.v1", location.pathname, label, requested]);
  const state = restore(key, { label, root: requested });
  const tabs: WebTab[] = [];
  let active = state.active;
  let closing = false;

  function sync() {
    try {
      sessionStorage.setItem(key, JSON.stringify({ active, tabs: tabs.map(({ label, root }) => ({ label, root })) }));
    } catch {
      // Tabs still work for the lifetime of the page.
    }
    for (const tab of tabs) tab.refresh?.();
  }
  function select(label: string) {
    const next = tabs.find((tab) => tab.label === label);
    if (!next) return;
    active = next.label;
    // A display:none frame boots with a 0x0 viewport. In WebKit this can trigger
    // a ResizeObserver loop during startup when restoring background projects.
    for (const tab of tabs) {
      tab.frame.style.visibility = tab === next ? "visible" : "hidden";
      tab.frame.inert = tab !== next;
    }
    document.title = next.frame.contentDocument?.title || next.name;
    next.frame.contentWindow?.focus();
    sync();
  }
  async function closeTabs(labels: string[], keep: string) {
    if (closing) return;
    closing = true;
    try {
      for (const label of labels) {
        const tab = tabs.find((tab) => tab.label === label);
        if (!tab || tabs.length === 1 || !tab.close) continue;
        // Every confirmation must be visible, including for Close Other Tabs.
        select(label);
        // oxlint-disable-next-line no-await-in-loop -- show one save dialog at a time
        if (!(await tab.close())) return;
        const index = tabs.indexOf(tab);
        tabs.splice(index, 1);
        tab.frame.remove();
        select(tabs.find((item) => item.label === keep)?.label ?? tabs[Math.min(index, tabs.length - 1)]!.label);
      }
    } finally {
      closing = false;
    }
  }
  function add({ label, root }: Entry, files: string[] = []) {
    const frame: WebTabFrame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
    frame.style.visibility = "hidden";
    frame.title = root?.split("/").pop() || "OpenIDEA";
    const tab: WebTab = {
      frame,
      label,
      root,
      name: frame.title,
      files,
      projectChanged(root, name) {
        if (tab.root === root && tab.name === name) return;
        tab.root = root;
        tab.name = name;
        frame.title = name;
        sync();
      },
      updateTitle(title) {
        if (active === label) document.title = title;
      },
      command(cmd, args) {
        switch (cmd) {
          case "window_group_current":
            return Promise.resolve(
              tabs.map((item): WindowTab => ({
                label: item.label,
                root: item.root,
                name: item.name,
                current: item === tab,
              })),
            );
          case "window_close_context":
            return Promise.resolve({ quitting: false, windows: tabs.length });
          case "plugin:window|close":
            if (tabs.length > 1) return closeTabs([label], active);
            return;
          case "window_open_projects":
            // Only windows belonging to this page can be focused via the project switcher.
            return Promise.resolve(
              tabs
                .filter((item) => item.root)
                .map((item) => ({
                  name: item.name,
                  root: item.root,
                  current: item === tab,
                  remote: null,
                })),
            );
          case "window_open_project": {
            if (typeof args.path !== "string") return;
            const existing = tabs.find((item) => item.root === args.path);
            const files = Array.isArray(args.files) ? args.files.filter((p): p is string => typeof p === "string") : [];
            if (existing) {
              select(existing.label);
              if (!existing.openFiles) existing.files.push(...files);
              return Promise.resolve(existing.openFiles?.(files)).then(() => ({
                kind: "focused",
                label: existing.label,
              }));
            }
            if (!args.inTab) return;
            const id = "web-" + crypto.getRandomValues(new Uint32Array(3)).join("-");
            add({ label: id, root: args.path }, files);
            select(id);
            return Promise.resolve({ kind: "opened", label: id });
          }
          case "window_group_select":
            select(String(args.label));
            return Promise.resolve(null);
          case "window_group_reorder": {
            const order = Array.isArray(args.labels) ? args.labels : [];
            if (order.length === tabs.length && tabs.every((t) => order.includes(t.label))) {
              tabs.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
              sync();
            }
            return Promise.resolve(null);
          }
          case "window_group_close":
            return closeTabs([String(args.label)], active);
          case "window_group_close_tabs":
            return closeTabs(Array.isArray(args.labels) ? args.labels : [], String(args.keep));
          case "window_group_set_hibernation_blocked":
          case "window_group_restore":
            return Promise.resolve(null);
          default:
            return;
        }
      },
    };
    frame.openIdeaTab = tab;
    tabs.push(tab);
    frame.srcdoc = html;
    document.body.append(frame);
  }

  window.addEventListener("beforeunload", (event) => {
    if (tabs.some((item) => item.dirty?.())) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  for (const item of state.tabs) add(item);
  select(active);
  document.getElementById("splash")?.remove();
  window.dispatchEvent(new Event("openidea:boot-ready"));
}
