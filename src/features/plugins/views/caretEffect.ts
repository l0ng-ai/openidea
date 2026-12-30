import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { registerEditorContribution } from "@/editor/api";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { subscribeTheme } from "@/platform/themeWatch";
import { pluginsBackend } from "../backend";
import { defineUiPoint, itemsOf, type UiItem } from "../projection";
import { acceptsSettingValue, type SettingsDecl } from "../settings";
import { usePlugins } from "../store";
import { watchCaretDrag } from "./caretDrag";
import { measureCarets } from "./caretGeometry";
import { CaretOrigins } from "./caretOrigin";
import { createCaretStream } from "./caretStream";
import { frameTheme, frameThemeMessage } from "./frame";
import styles from "./caretEffect.module.css";

interface CaretEffectDecl {
  id: string;
  when?: string | null;
}

/** Send the owner's visual controls with the theme, once per change. */
function caretThemeMessage(pluginId: string) {
  const theme = frameTheme();
  theme.vars["--openidea-reduce-motion"] = document.documentElement.hasAttribute("data-reduce-motion") ? "1" : "0";
  const settings = itemsOf<SettingsDecl>(usePlugins.getState().ui, "settings", pluginId)[0]?.decl;
  const values = useProject.getState().settings?.plugins?.[pluginId];
  const caretSettings: Record<string, string | boolean | number> = Object.create(null);
  for (const field of settings?.properties ?? []) {
    // Free text, lists and tables can contain unrelated user data.
    const color = field.type === "string" && field.presentation === "color";
    const choice = field.type === "string" && field.options?.length;
    const numeric = field.type === "number" || field.type === "integer";
    if (!color && !choice && !numeric && field.type !== "boolean") {
      continue;
    }
    const value = [values?.[field.key], field.default].find((v) => acceptsSettingValue(field, v));
    if (typeof value !== "boolean" && typeof value !== "number" && typeof value !== "string") {
      continue;
    }
    caretSettings[field.key] = value;
    if (color && typeof value === "string" && /^[a-z0-9_-]+$/i.test(field.key)) {
      theme.vars[`--openidea-plugin-color-${field.key}`] = value;
    }
  }
  return { ...frameThemeMessage(theme), caretSettings };
}

/** One surface per editor, including two panes showing the same document. */
class CaretSurface {
  private readonly pluginId: string;
  private readonly frame: HTMLIFrameElement;
  private pageRequest = 0;
  private port?: MessagePort;
  private stream?: ReturnType<typeof createCaretStream>;
  private retrying = false;
  private deadline?: number;
  private destroyed = false;
  private readonly origin: ReturnType<CaretOrigins["watch"]>;
  private readonly drag: ReturnType<typeof watchCaretDrag>;
  private readonly offTheme: () => void;
  private readonly offSettings: () => void;
  private readonly offPlugin: () => void;
  private readonly motion: MutationObserver;

  constructor(
    private readonly view: EditorView,
    { pluginId, decl }: UiItem<CaretEffectDecl>,
    origins: CaretOrigins,
  ) {
    this.pluginId = pluginId;
    const frame = view.dom.ownerDocument.createElement("iframe");
    this.frame = frame;
    frame.className = styles.surface!;
    frame.dataset.pluginWebview = pluginId;
    frame.title = decl.id;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("inert", "");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.addEventListener("load", this.connect);
    frame.addEventListener("error", this.disconnect);
    this.origin = origins.watch(view, this.schedule);
    view.scrollDOM.addEventListener("scroll", this.interrupt, { passive: true });
    view.contentDOM.addEventListener("blur", this.interrupt);
    view.contentDOM.addEventListener("compositionstart", this.interrupt);
    view.contentDOM.addEventListener("compositionend", this.schedule);
    // Releasing the mouse need not produce a selection transaction.
    this.drag = watchCaretDrag(view, () => this.refresh());
    this.offTheme = subscribeTheme(this.postTheme);
    this.offSettings = useProject.subscribe((state, previous) => {
      if (state.settings?.plugins?.[pluginId] !== previous.settings?.plugins?.[pluginId]) {
        this.postTheme();
      }
    });
    this.motion = new MutationObserver(this.postTheme);
    this.motion.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
    // An upgrade can replace the page and its settings without changing the
    // caret declaration. Projection then keeps the existing editor extension.
    let owner = usePlugins.getState().plugins.find((p) => p.id === pluginId);
    this.offPlugin = usePlugins.subscribe((state, previous) => {
      if (state.plugins !== previous.plugins) {
        const next = state.plugins.find((p) => p.id === pluginId);
        if (owner !== next) {
          owner = next;
          void this.loadPage(decl.id);
          return;
        }
      }
      if (state.ui !== previous.ui) {
        this.postTheme();
      }
    });
    void this.loadPage(decl.id);
  }

  private async loadPage(id: string) {
    const request = ++this.pageRequest;
    const url = await pluginsBackend()
      .webPageUrl(this.pluginId, id)
      .catch(() => null);
    if (this.destroyed || request !== this.pageRequest) {
      return;
    }
    const src = url && `${url}${url.includes("?") ? "&" : "?"}openidea=caret`;
    if (src && this.frame.getAttribute("src") === src && this.frame.parentNode) {
      this.postTheme();
      return;
    }
    this.disconnect();
    this.frame.remove();
    if (src) {
      this.frame.src = src;
      this.view.dom.appendChild(this.frame);
    }
  }

  private postTheme = () => {
    if (!this.port) return;
    this.frame.contentWindow?.postMessage(caretThemeMessage(this.pluginId), "*");
    this.schedule();
  };

  private show(active: boolean) {
    this.frame.toggleAttribute("data-active", active);
    this.view.scrollDOM.querySelector(":scope > .cm-cursorLayer")?.classList.toggle(styles.replaced!, active);
    window.clearTimeout(this.deadline);
    this.deadline = undefined;
  }

  private disconnect = () => {
    this.port?.close();
    this.port = undefined;
    this.stream = undefined;
    this.retrying = false;
    this.show(false);
  };

  private connect = () => {
    this.disconnect();
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    const stream = createCaretStream(
      (sequence, snapshot) => port1.postMessage({ sequence, snapshot }),
      (snapshot, ready) => {
        this.show(ready && snapshot.carets.length > 0);
        if (!ready && !snapshot.dragging && snapshot.carets.length && this.drag.line === "continue") {
          this.drag.finishRelease();
        }
      },
    );
    this.stream = stream;
    port1.onmessage = ({ data }) => {
      if (this.port !== port1) {
        return;
      }
      if (null === data) {
        return this.disconnect();
      }
      stream.acknowledge(data?.sequence, data?.ready === true);
    };
    // Install settings before the first snapshot can arrive over the transferred port.
    this.frame.contentWindow?.postMessage({ ...caretThemeMessage(this.pluginId), caret: true }, "*", [port2]);
    this.schedule();
  };

  private schedule = () => {
    if (!this.port || this.destroyed) return;
    this.view.requestMeasure({
      key: this,
      read: (view) => measureCarets(view, this.drag.dragging, this.drag.line, this.origin.previousSelection),
      write: this.publish,
    });
  };

  private publish = (measurement: ReturnType<typeof measureCarets>) => {
    if (!this.stream) {
      return;
    }
    const { left, top, snapshot, retry } = measurement;
    const style = this.frame.style;
    style.left = `${left}px`;
    style.top = `${top}px`;
    style.width = `${snapshot.width}px`;
    style.height = `${snapshot.height}px`;
    // CodeMirror measures every layer before writing any of them. Give its
    // cursor layer one write pass before discarding the previous position.
    if (retry && !this.retrying) {
      this.retrying = true;
      this.suspend();
      return;
    }
    this.retrying = false;
    this.origin.update(measurement);
    if (!this.stream.publish(snapshot)) {
      return;
    }
    if (!snapshot.carets.length) {
      this.show(false);
    } else if (this.frame.hasAttribute("data-active") && this.deadline === undefined) {
      // Continuous typing must not postpone the fallback if the page stalls.
      this.deadline = window.setTimeout(() => this.show(false), 100);
    }
    if (this.drag.line === "start" && snapshot.carets.some((rect) => rect.primary)) {
      this.drag.markSent();
    }
  };

  private interrupt = () => {
    this.origin.clear();
    this.drag.cancelRelease();
    this.suspend();
  };

  private suspend = () => {
    this.stream?.suspend();
    this.show(false);
    this.schedule();
  };

  private refresh() {
    const selecting = !this.drag.dragging && !this.drag.line && this.view.state.selection.ranges.some((r) => !r.empty);
    if (!this.view.hasFocus || selecting) {
      this.suspend();
    } else {
      this.schedule();
    }
  }

  update(update: ViewUpdate) {
    if (update.selectionSet || update.docChanged) {
      const pointer = !update.docChanged && update.transactions.some((tr) => tr.isUserEvent("select.pointer"));
      this.drag.select(pointer);
      this.origin.select(pointer);
    }
    if (update.focusChanged || update.selectionSet || update.geometryChanged || update.viewportChanged) {
      this.refresh();
    }
  }

  docViewUpdate() {
    this.schedule();
  }

  destroy() {
    this.destroyed = true;
    this.disconnect();
    this.frame.removeEventListener("load", this.connect);
    this.frame.removeEventListener("error", this.disconnect);
    this.frame.remove();
    this.origin.destroy();
    this.drag.destroy();
    this.offTheme();
    this.offSettings();
    this.offPlugin();
    this.motion.disconnect();
    this.view.scrollDOM.removeEventListener("scroll", this.interrupt);
    this.view.contentDOM.removeEventListener("blur", this.interrupt);
    this.view.contentDOM.removeEventListener("compositionstart", this.interrupt);
    this.view.contentDOM.removeEventListener("compositionend", this.schedule);
  }
}

export function defineCaretEffectUiPoint(): () => void {
  const effects: { index: number; item: UiItem<CaretEffectDecl> }[] = [];
  const panes = new Set<() => void>();
  const origins = new CaretOrigins();
  let current: UiItem<CaretEffectDecl> | undefined;
  let remove: (() => void) | undefined;
  let offContext: (() => void) | undefined;
  let offProject: (() => void) | undefined;
  let queued = false;

  // Context changes can happen on each selection. Keep the editor extension
  // installed and replace only the surface of each mounted view.
  const extension = ViewPlugin.define((view) => {
    let surface: CaretSurface | undefined;
    const replace = () => {
      surface?.destroy();
      surface = current && new CaretSurface(view, current, origins);
    };
    replace();
    panes.add(replace);
    return {
      update(update: ViewUpdate) {
        surface?.update(update);
      },
      docViewUpdate() {
        surface?.docViewUpdate();
      },
      destroy() {
        panes.delete(replace);
        surface?.destroy();
      },
    };
  });
  const refresh = () => {
    const enabled = effects.length > 0 && useProject.getState().project?.trusted !== false;
    const next = enabled ? effects.find(({ item }) => evaluateWhen(item.decl.when ?? undefined))?.item : undefined;
    if (current !== next) {
      current = next;
      for (const replace of panes) {
        replace();
      }
    }
    if (enabled && !remove) {
      remove = registerEditorContribution({ id: "plugins.caretEffect", extensions: () => extension });
    } else if (!enabled && remove) {
      remove();
      remove = undefined;
    }
  };
  const updateSubscriptions = () => {
    if (effects.length) {
      offProject ??= useProject.subscribe((state, previous) => {
        if (state.project?.trusted !== previous.project?.trusted) {
          refresh();
        }
      });
    } else {
      offProject?.();
      offProject = undefined;
    }
    if (effects.some(({ item }) => item.decl.when)) {
      offContext ??= useContextKeys.subscribe(() => {
        // CodeMirror may still be dispatching a focus or selection transaction.
        if (queued) {
          return;
        }
        queued = true;
        queueMicrotask(() => {
          queued = false;
          refresh();
        });
      });
    } else {
      offContext?.();
      offContext = undefined;
    }
    refresh();
  };
  return defineUiPoint<CaretEffectDecl>("caretEffects", {
    title: "Caret Effects",
    orderSensitive: "global",
    project: (item, { index }) => {
      const entry = { item, index };
      effects.push(entry);
      effects.sort((a, b) => a.index - b.index);
      updateSubscriptions();
      return () => {
        effects.splice(effects.indexOf(entry), 1);
        updateSubscriptions();
      };
    },
  });
}
