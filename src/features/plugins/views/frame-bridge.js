/*
 * `window.openidea` inside a plugin view's sandboxed frame: the frame's only
 * way to the IDE. Shared by both kinds of frames: inlined into the `html`
 * bodies plugin code renders (src/features/plugins/views/frame.ts) and
 * injected by the desktop into the pages of web views
 * (src-tauri/src/plugin_web.rs). Part of the plugin API: members are only
 * ever added.
 *
 * The file is one function expression, called with the IDE theme when it is
 * known up front (null otherwise: the workbench posts it once the frame has
 * loaded).
 *
 * Editor panels (`[[contributes.editorPanels]]`) load their page with
 * `?openidea=editor-panel`; only there is `openidea.editor`. The workbench answers
 * its requests only from the frames of editor panels. Overlays
 * (`[[contributes.overlays]]`) load theirs with `?openidea=overlay` and get
 * `openidea.overlay` the same way, and dialogs (`[[contributes.dialogs]]`,
 * `?openidea=dialog`) `openidea.dialog`, run-configuration forms
 * (`[[contributes.runConfigTypes]]`, `?openidea=run-config`) `openidea.runConfig`,
 * keyed web editor tabs (`[[contributes.webTabs]]`, `?openidea=web-tab`) `openidea.tab`,
 * progress bar skins (`[[contributes.progressBar]]`, `?openidea=progress`)
 * `openidea.progress`, and caret effects (`[[contributes.caretEffects]]`,
 * `?openidea=caret`) `openidea.caret`.
 */
(initialTheme) => {
  const TAG = "openidea-view";
  const listeners = [];
  const themeListeners = [];
  const documentListeners = [];
  const outlineNavigateListeners = [];
  const runConfigListeners = [];
  const tabListeners = [];
  const viewListeners = [];
  const progressListeners = [];
  const fileDropListeners = [];
  const fileDragStateListeners = [];
  const editorListeners = {
    target: [],
    viewport: [],
    highlights: [],
    problems: [],
    layout: [],
    selections: [],
    changes: [],
  };
  const editorPanel = /(?:^|[?&])openidea=editor-panel(?:&|$)/.test(location.search.slice(1));
  const overlayFrame = /(?:^|[?&])openidea=overlay(?:&|$)/.test(location.search.slice(1));
  const dialogFrame = /(?:^|[?&])openidea=dialog(?:&|$)/.test(location.search.slice(1));
  const runConfigFrame = /(?:^|[?&])openidea=run-config(?:&|$)/.test(location.search.slice(1));
  const webTabFrame = /(?:^|[?&])openidea=web-tab(?:&|$)/.test(location.search.slice(1));
  const progressFrame = /(?:^|[?&])openidea=progress(?:&|$)/.test(location.search.slice(1));
  const caretFrame = /(?:^|[?&])openidea=caret(?:&|$)/.test(location.search.slice(1));
  const pending = new Map();
  const root = document.documentElement;
  let theme = null;
  let applied = [];
  let nextCall = 1;
  let progressDocument;
  let progressPort;
  let progressReady;

  const safely = (fn, value) => {
    try {
      fn(value);
    } catch (err) {
      console.error(err);
    }
  };

  const applyTheme = (t) => {
    if (!t || typeof t !== "object" || !t.vars || typeof t.vars !== "object") return;
    const vars = {};
    for (const [k, v] of Object.entries(t.vars)) if (k.startsWith("--openidea-") && typeof v === "string") vars[k] = v;
    for (const k of applied) if (!(k in vars)) root.style.removeProperty(k);
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    applied = Object.keys(vars);
    root.dataset.theme = t.dark ? "dark" : "light";
    // Chromium (WebView2) paints an opaque backdrop behind a frame whose color-scheme differs from the
    // workbench's, so web view pages (no BASE_STYLE) would turn white under a dark theme.
    root.style.colorScheme = t.dark ? "dark" : "light";
    theme = Object.freeze({ dark: !!t.dark, vars: Object.freeze(vars) });
    for (const l of themeListeners) safely(l, theme);
  };

  /** A request to the workbench; resolves with its reply. */
  const call = (op, args, transfer) =>
    new Promise((resolve, reject) => {
      const id = nextCall++;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ tag: TAG, call: id, op, args }, "*", transfer || []);
    });
  const sendProgressReady = () => call("progress.ready", { ready: progressReady, documentVersion: progressDocument });
  if (progressFrame) {
    window.addEventListener("pagehide", () => progressPort?.postMessage(null));
  }
  window.addEventListener("pagehide", () => {
    if (fileDropListeners.length > 0) window.parent.postMessage({ tag: TAG, fileDrop: false }, "*");
  });

  const bytesOf = async (data) => {
    if (typeof data === "string") return new TextEncoder().encode(data);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    throw new TypeError("data must be a string, bytes or a Blob");
  };

  if (initialTheme) applyTheme(initialTheme);

  // A fresh port for each loaded document. The only reply is whether this
  // document painted the current snapshot. The page gets no editor commands.
  if (caretFrame) {
    let port;
    let latest;
    let renderer;
    let settings = Object.freeze(Object.create(null));
    const paint = () => {
      if (!port || !latest) return;
      let ready = false;
      try {
        ready = renderer?.(latest.snapshot) === true;
      } catch (err) {
        console.error(err);
      }
      port.postMessage({ sequence: latest.sequence, ready });
    };
    const release = () => {
      port?.postMessage(null);
      port?.close();
      port = latest = undefined;
    };
    window.addEventListener("pagehide", release);
    window.addEventListener("error", release);
    window.addEventListener("unhandledrejection", release);
    window.addEventListener("message", (e) => {
      if (e.source !== window.parent || e.data?.tag !== TAG) return;
      if (e.data.theme) {
        // Theme listeners can repaint immediately. Install the matching settings first.
        settings = Object.freeze(Object.assign(Object.create(null), e.data.caretSettings));
        applyTheme(e.data.theme);
      }
      if (e.data.caret !== true || !e.ports[0]) return;
      release();
      port = e.ports[0];
      port.onmessage = ({ data }) => {
        for (const rect of data.snapshot.carets) Object.freeze(rect);
        Object.freeze(data.snapshot.carets);
        Object.freeze(data.snapshot);
        latest = data;
        paint();
      };
    });
    window.openidea = Object.freeze({
      get theme() {
        return theme;
      },
      onThemeChange: (fn) => {
        if (typeof fn === "function") themeListeners.push(fn);
      },
      caret: Object.freeze({
        get settings() {
          return settings;
        },
        /** Draw the latest snapshot and each change. Return true only after painting all visible carets. */
        render(fn) {
          if (typeof fn !== "function") throw new TypeError("Expected a caret renderer");
          renderer = fn;
          paint();
          return () => {
            if (renderer !== fn) return;
            renderer = undefined;
            paint();
          };
        },
      }),
    });
    return;
  }

  const stepFrameFontZoom = (delta) => {
    const cur = Math.round((parseFloat(root.style.zoom || "1") || 1) * 100);
    const next = delta === 0 ? 100 : Math.max(60, Math.min(200, cur + delta * 8));
    root.style.zoom = next === 100 ? "" : (next / 100).toFixed(2);
  };

  // Report frame activation to the host so focus tracking and focus-scope highlighting
  // stay in sync even when switching directly into or between sandboxed plugin frames.
  const notifyFocus = () => window.parent.postMessage({ tag: TAG, focus: true }, "*");
  window.addEventListener("focus", notifyFocus);
  window.addEventListener("pointerdown", notifyFocus, true);

  // A sandboxed page can't focus a field before the user acts on it (WebKit ignores `autofocus`
  // and `focus()` there), so a key typed while nothing in the page has the focus goes to the
  // page's `autofocus` field, as it would have had the field kept the focus.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.key === "Tab" || e.key === "Escape") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const field = document.querySelector("[autofocus]");
      if (field && typeof field.focus === "function") field.focus();
    },
    true,
  );

  // IDE shortcuts (Save, Close, Find Action…) pressed while the page has focus:
  // the ones the page left alone go to the workbench. Editing keys stay here.
  const EDITING_KEYS = new Set(["a", "c", "v", "x", "z", "y"]);
  const forwardKey = (e) => {
    const { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat } = e;
    window.parent.postMessage({ tag: TAG, key: { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat } }, "*");
  };
  // Switcher (Ctrl+Tab / Ctrl+Shift+Tab) must be prevented synchronously in capture phase
  // so browser/WebKit Tab focus traversal or a page's plain-Tab handler cannot consume it.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || !e.ctrlKey || e.metaKey || e.altKey || e.key !== "Tab") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      forwardKey(e);
    },
    true,
  );
  window.addEventListener("keydown", (e) => {
    const fn = /^F\d{1,2}$/.test(e.key);
    const mod = (e.metaKey || e.ctrlKey || e.altKey) && !EDITING_KEYS.has(e.key.toLowerCase());
    // In a dialog, Escape the page leaves alone closes it, as in the IDE's own dialogs.
    const esc = dialogFrame && e.key === "Escape";
    if (e.isComposing || (!fn && !mod && !esc)) return;
    // After every handler of the page has seen it.
    setTimeout(() => {
      if (e.defaultPrevented) return;
      forwardKey(e);
    }, 0);
  });
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== window.parent || !m || m.tag !== TAG) return;
    if (m.theme) applyTheme(m.theme);
    else if (m.fontZoomDelta === -1 || m.fontZoomDelta === 0 || m.fontZoomDelta === 1)
      stepFrameFontZoom(m.fontZoomDelta);
    else if (typeof m.reply === "number") {
      const p = pending.get(m.reply);
      pending.delete(m.reply);
      if (p) "error" in m ? p.reject(new Error(String(m.error))) : p.resolve(m.value);
    } else if (typeof m.outlineNavigate === "string") {
      for (const l of outlineNavigateListeners) safely(l, m.outlineNavigate);
    } else if (m.document) {
      for (const l of documentListeners) safely(l, m.document);
    } else if (runConfigFrame && m.runConfig && typeof m.runConfig === "object") {
      for (const l of runConfigListeners) safely(l, m.runConfig);
    } else if (webTabFrame && m.webTab && typeof m.webTab === "object") {
      for (const l of tabListeners) safely(l, m.webTab);
    } else if (m.viewGeometry && typeof m.viewGeometry === "object") {
      for (const l of viewListeners) safely(l, m.viewGeometry);
    } else if (progressFrame && typeof m.progressDocument === "number") {
      progressDocument = m.progressDocument;
      progressPort = e.ports[0];
      if (progressReady !== undefined) void sendProgressReady();
    } else if (progressFrame && "progress" in m && typeof m.progress === "object") {
      for (const l of [...progressListeners]) safely(l, m.progress);
    } else if (editorPanel && typeof m.editor === "string") {
      // Only those lists: not `constructor` and the like.
      const list = editorListeners[m.editor];
      if (Array.isArray(list)) for (const l of list) safely(l, m.value);
    } else if (Array.isArray(m.fileDrop)) {
      for (const l of [...fileDropListeners]) safely(l, m.fileDrop);
    } else if (m.fileDragState && typeof m.fileDragState === "object" && typeof m.fileDragState.active === "boolean") {
      const state = { active: m.fileDragState.active };
      for (const l of [...fileDragStateListeners]) safely(l, state);
    } else if (typeof m.text === "string") {
      for (const l of listeners) safely(l, m.text);
    }
  });

  const documentApi = Object.freeze({
    /** `{ version, text, readOnly, name }` of the document a custom editor shows (`name`: the file's, no directory). */
    get: () => call("document.get"),
    /** The bytes of the file the custom editor shows (read-only, so the disk is current). */
    bytes: () => call("document.bytes"),
    size: () => call("document.size"),
    readRange: (offset, length) => call("document.readRange", { offset, length }),
    /** The id of the language the text editor would use for a binary custom editor's file. */
    resolveLanguage: () => call("document.resolveLanguage"),
    setOutline: (nodes) => call("document.setOutline", { nodes }),
    onOutlineNavigate: (fn) => {
      if (typeof fn === "function") outlineNavigateListeners.push(fn);
    },
    /** Called with `{ version, text }` when the document changes other than through this frame. */
    onChange: (fn) => {
      if (typeof fn === "function") documentListeners.push(fn);
    },
    /**
     * Applies `edits` (`{ from, to, insert }`, offsets in UTF-16 code units of
     * the text at `version`) as one change; rejects with "stale" when the
     * document is no longer at `version`. Resolves with the new version.
     */
    edit: (version, edits) => call("document.edit", { version, edits }),
    /** Replaces the whole text (sent as the smallest edit). */
    replace: (version, text) => call("document.replace", { version, text: String(text) }),
  });

  const listen = (list) => (fn) => {
    if (typeof fn === "function") list.push(fn);
  };
  /** The text editor of the editor group the panel is in. */
  const editorApi = Object.freeze({
    /** `{ path, language, version, lineCount, tabSize }` of the group's file, or null. */
    get: () => call("editor.get"),
    /** Called with the new `get()` value when the group shows another file, or none, or the file's tab size changes. */
    onTarget: listen(editorListeners.target),
    /** The group's document, read-only (`edit` / `replace` reject). */
    document: documentApi,
    /** `{ firstLine, lastLine, lineCount, scrollTop, scrollHeight, clientHeight }`; 0-based, fractional lines. */
    viewport: () => call("editor.viewport"),
    /** Called with `viewport()` after scrolling, resizing and folding, at most once a frame. */
    onViewport: listen(editorListeners.viewport),
    /** Scrolls so that (fractional) `line` is at the top of the visible area. */
    scrollTo: (line) => call("editor.scrollTo", { line: Number(line) }),
    /** Scrolls the editor by `pixels` (the page's wheel). */
    scrollBy: (pixels) => call("editor.scrollBy", { pixels: Number(pixels) }),
    /** Syntax colours of lines `fromLine` up to `toLine` (exclusive), at most 2000: per line `[{ from, to, color }]`. */
    highlights: (fromLine, toLine) => call("editor.highlights", { fromLine: Number(fromLine), toLine: Number(toLine) }),
    /** Called with `{ fromLine, toLine }` when those lines' colours may have changed. */
    onHighlights: listen(editorListeners.highlights),
    /** The marker bar's problems: `[{ line, lastLine, severity }]`, severity `error`, `warning` or `weakWarning`. */
    problems: () => call("editor.problems"),
    /** Called with `problems()` when a problem appears or goes away, or its lines move, at most once a frame. */
    onProblems: listen(editorListeners.problems),
    /** The folded ranges: `[{ fromLine, toLine }]`, the line that stays visible and the last one hidden. */
    folded: () => call("editor.folded"),
    /** Visual rows of lines `fromLine` up to `toLine` (exclusive), at most 2000; 0 for folded-away lines. Null without soft wrap. */
    wrapped: (fromLine, toLine) => call("editor.wrapped", { fromLine: Number(fromLine), toLine: Number(toLine) }),
    /** Called with `{ folded, softWrap }` when folds change, soft wrap turns on or off, or wrapped rows may have changed, at most once a frame. */
    onLayout: listen(editorListeners.layout),
    /** The caret and selections: `[{ anchor: { line, column }, head: { line, column } }]`, the main one first; a caret has `anchor` equal to `head`. */
    selections: () => call("editor.selections"),
    /** Called with `selections()` when the caret moves, a selection changes, or the group shows another file, at most once a frame. */
    onSelections: listen(editorListeners.selections),
    /** The VCS changes beside the line numbers: `[{ line, lastLine, kind }]`, kind `added`, `modified` or `deleted` (`lastLine` equals `line`, the line below the deleted text). */
    changes: () => call("editor.changes"),
    /** Called with `changes()` when the changes are recomputed or edits move them, or the group shows another file, at most once a frame. */
    onChanges: listen(editorListeners.changes),
  });

  /** Where the overlay floats over the window. */
  const overlayApi = Object.freeze({
    /** `{ anchor, width, height, x?, y? }`: one of nine anchors or `custom`, and the size in pixels. */
    get: () => call("overlay.get"),
    /** Moves or resizes the overlay (any of `anchor`, `x`, `y`, `width`, `height`; sizes 40–800, within the window); resolves with `get()`. */
    place: ({ anchor, x, y, width, height } = {}) => call("overlay.place", { anchor, x, y, width, height }),
  });

  /** The run configuration being edited (`[[contributes.runConfigTypes]]`). */
  const runConfigApi = Object.freeze({
    get: () => call("runConfig.get"),
    patch: (patch) => call("runConfig.patch", { patch }),
    setErrors: (errors) => call("runConfig.setErrors", { errors }),
    setHeight: (height) => call("runConfig.setHeight", { height: Number(height) }),
    onChange: listen(runConfigListeners),
  });

  // The native review stays outside the sandbox. File contents never cross the frame boundary.
  let detachReview;
  const review = async (element, revision, initialComparisonKey) => {
    if (element !== null && !(element instanceof Element)) throw new TypeError("expected a review element or null");
    detachReview?.();
    detachReview = undefined;
    if (element === null) return call("tab.review", { revision: null });
    let frame = 0;
    let last;
    const report = (comparisonKey) => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      let left = Math.max(0, rect.left);
      let top = Math.max(0, rect.top);
      let right = Math.min(innerWidth, rect.right);
      let bottom = Math.min(innerHeight, rect.bottom);
      // Keep the host surface inside scrolling containers, clear of fixed page controls.
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        const bounds = parent.getBoundingClientRect();
        if (style.overflowX !== "visible") {
          left = Math.max(left, bounds.left + parent.clientLeft);
          right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
        }
        if (style.overflowY !== "visible") {
          top = Math.max(top, bounds.top + parent.clientTop);
          bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
        }
      }
      const hidden = !element.isConnected || getComputedStyle(element).visibility !== "visible";
      const width = hidden ? 0 : Math.max(0, right - left);
      const height = hidden ? 0 : Math.max(0, bottom - top);
      const box = { revision, left: Math.min(left, innerWidth), top: Math.min(top, innerHeight), width, height };
      const key = JSON.stringify(box);
      if (key === last) return;
      last = key;
      return call("tab.review", { ...box, initialComparisonKey: comparisonKey });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => report()?.catch(console.warn));
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(element);
    const mutation = new MutationObserver(schedule);
    mutation.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    const stop = () => {
      resize.disconnect();
      mutation.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
    detachReview = stop;
    try {
      return await report(initialComparisonKey);
    } catch (error) {
      if (detachReview === stop) {
        stop();
        detachReview = undefined;
      }
      throw error;
    }
  };

  /** The keyed web editor tab hosting this page (`[[contributes.webTabs]]`, API 1.23). */
  const tabApi = Object.freeze({
    /** `{ tabId, key, title, params, visible }` of this tab. */
    get: () => call("tab.get"),
    ...(new URLSearchParams(location.search).get("review") === "1" ? { review } : {}),
    /** Called when `title`, `params`, or `visible` changes. */
    onChange: listen(tabListeners),
    /** Closes this tab. */
    close: () => call("tab.close"),
  });

  /** The operation this progress skin shows (`[[contributes.progressBar]]`). */
  const progressApi = Object.freeze({
    /** `{ title, message, fraction, done }`: `fraction` is 0..1 or null while the task can't say. */
    get: () => call("progress.get"),
    /** Called with changes at most once a frame. Returns an unsubscribe function. */
    onChange: (fn) => {
      if (typeof fn !== "function") return () => {};
      const listener = (value) => fn(value);
      progressListeners.push(listener);
      return () => {
        const i = progressListeners.indexOf(listener);
        if (i !== -1) progressListeners.splice(i, 1);
      };
    },
    /** Show the skin after drawing, or pass false to restore the native indicator. */
    ready: (ready = true) => {
      progressReady = ready !== false;
      return progressDocument === undefined ? Promise.resolve(null) : sendProgressReady();
    },
  });

  /** The view's rectangle in the IDE window and the IDE window's screen rectangle. */
  const viewApi = Object.freeze({
    /** `{ view: { x, y, width, height }, window: { x, y, width, height }, devicePixelRatio }` in CSS pixels. */
    geometry: () => call("view.geometry"),
    /** Open a declared popup at a rectangle in this frame, in CSS pixels. */
    showPopup: (id, { x, y, width, height }, { showHeader = true, side = "bottom" } = {}) =>
      call("view.showPopup", { id, x, y, width, height, showHeader, side }),
    /** Called with `geometry()` when the view moves or resizes, at most once a frame. */
    onGeometry: listen(viewListeners),
  });

  window.openidea = Object.freeze({
    /** To the plugin's code (`ViewEvent::Message`, or `ViewEvent::TabMessage` inside a web tab). */
    postMessage: (text) => window.parent.postMessage({ tag: TAG, text: String(text) }, "*"),
    /** From the plugin's code (`host::post_view_message`, or `host::post_tab_message` inside a web tab). */
    onMessage: (fn) => {
      if (typeof fn === "function") listeners.push(fn);
    },
    get theme() {
      return theme;
    },
    onThemeChange: (fn) => {
      if (typeof fn === "function") themeListeners.push(fn);
    },
    document: documentApi,
    /**
     * Asks the user where to save `data` (a string, bytes or a Blob), starting
     * with `name`; resolves with the chosen path, or null when cancelled.
     */
    saveFile: async ({ name, data, filters } = {}) => {
      // A copy: its buffer is handed over, the caller's data stays usable.
      const bytes = (await bytesOf(data)).slice();
      return call("saveFile", { name: String(name || "untitled"), filters, bytes }, [bytes.buffer]);
    },
    /** Asks the user for a file; resolves with `{ name, data }` (bytes), or null when cancelled. */
    openFile: ({ filters } = {}) => call("openFile", { filters }),
    /**
     * Opts this frame into receiving dropped files (`Array<{ name, data }>`).
     * Returns an unsubscribe function; when all listeners unsubscribe, default
     * IDE file-drop handling resumes.
     */
    onFileDrop: (fn) => {
      if (typeof fn !== "function") return () => {};
      const listener = (files) => fn(files);
      const wasEmpty = fileDropListeners.length === 0;
      fileDropListeners.push(listener);
      if (wasEmpty) window.parent.postMessage({ tag: TAG, fileDrop: true }, "*");
      return () => {
        const i = fileDropListeners.indexOf(listener);
        if (i === -1) return;
        fileDropListeners.splice(i, 1);
        if (fileDropListeners.length === 0) window.parent.postMessage({ tag: TAG, fileDrop: false }, "*");
      };
    },
    /** Called with `{ active: boolean }` while files are dragged over this frame. Returns an unsubscribe function. */
    onFileDragState: (fn) => {
      if (typeof fn !== "function") return () => {};
      const listener = (state) => fn(state);
      fileDragStateListeners.push(listener);
      return () => {
        const i = fileDragStateListeners.indexOf(listener);
        if (i !== -1) fileDragStateListeners.splice(i, 1);
      };
    },
    view: viewApi,
    ...(editorPanel ? { editor: editorApi } : {}),
    ...(overlayFrame ? { overlay: overlayApi } : {}),
    ...(dialogFrame
      ? {
          dialog: Object.freeze({
            close: () => call("dialog.close"),
            /** Resizes the dialog (any of `width`, `height`, clamped to allowed bounds); resolves with `{ width, height }`. */
            resize: ({ width, height } = {}) => call("dialog.resize", { width, height }),
          }),
        }
      : {}),
    ...(runConfigFrame ? { runConfig: runConfigApi } : {}),
    ...(webTabFrame ? { tab: tabApi } : {}),
    ...(progressFrame ? { progress: progressApi } : {}),
  });
};
