/**
 * Guest runtime executed inside the opaque-origin `<iframe sandbox="allow-scripts">`
 * preview frame (and directly in unit tests via {@link evaluateMdxBundle}).
 *
 * Uses `document.currentScript` (`'unsafe-inline'` CSP) rather than `eval` or
 * `new Function`, and has no access to Tauri IPC, storage, cookies, or network.
 */
import { MDXProvider } from "@mdx-js/react";
import * as MDXReact from "@mdx-js/react";
import React, { useEffect, useState } from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import type { MdxBundlePayload, MdxPreviewError } from "./mdxTypes";
import { MDX_FRAME_TAG } from "./mdxTypes";

type ModuleFactory = (
  module: { exports: unknown; id: string },
  exports: Record<string, unknown>,
  require: (specifier: string) => unknown,
  __filename: string,
  __dirname: string,
  process: typeof browserProcessShim,
  global: typeof globalThis,
) => void;

const browserProcessShim = {
  env: { NODE_ENV: "development" },
  browser: true,
  cwd: () => "/",
  platform: "browser",
  version: "v20.0.0",
  versions: {},
  nextTick: (cb: (...args: unknown[]) => void, ...args: unknown[]) => {
    queueMicrotask(() => cb(...args));
  },
};

const posixPathShim = {
  sep: "/",
  delimiter: ":",
  normalize(p: string): string {
    const parts = String(p).replace(/\\/g, "/").split("/");
    const lead = String(p).startsWith("/");
    const out: string[] = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return (lead ? "/" : "") + out.join("/") || (lead ? "/" : ".");
  },
  join(...parts: string[]): string {
    return posixPathShim.normalize(parts.filter(Boolean).join("/"));
  },
  dirname(p: string): string {
    const norm = posixPathShim.normalize(p);
    const idx = norm.lastIndexOf("/");
    if (idx < 0) return ".";
    return idx === 0 ? "/" : norm.slice(0, idx);
  },
  basename(p: string, ext?: string): string {
    const norm = posixPathShim.normalize(p);
    const base = norm.slice(norm.lastIndexOf("/") + 1);
    return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
  },
  extname(p: string): string {
    const base = posixPathShim.basename(p);
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot) : "";
  },
};

class SimpleEventEmitter {
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  on(ev: string, fn: (...args: unknown[]) => void) {
    let set = this.listeners.get(ev);
    if (!set) {
      set = new Set();
      this.listeners.set(ev, set);
    }
    set.add(fn);
    return this;
  }
  off(ev: string, fn: (...args: unknown[]) => void) {
    this.listeners.get(ev)?.delete(fn);
    return this;
  }
  emit(ev: string, ...args: unknown[]): boolean {
    const set = this.listeners.get(ev);
    if (!set?.size) return false;
    for (const fn of [...set]) fn(...args);
    return true;
  }
}

const imperativeRoots = new WeakMap<Element, ReactDOMClient.Root>();
let imperativeRendered = false;

function legacyRender(el: React.ReactNode, container: Element | null, cb?: () => void): void {
  if (!container) throw new Error("ReactDOM.render: target container is null");
  imperativeRendered = true;
  let root = imperativeRoots.get(container);
  if (!root) {
    root = ReactDOMClient.createRoot(container);
    imperativeRoots.set(container, root);
  }
  root.render(el);
  if (typeof cb === "function") queueMicrotask(cb);
}

function unwrapCjs<T extends object>(ns: T): T {
  const rec = ns as Record<string, unknown>;
  if (rec.default && typeof rec.default === "object") {
    return { ...(rec.default as object), ...ns } as T;
  }
  return ns;
}

const ReactUnwrapped = unwrapCjs(React);
const ReactDOMUnwrapped = unwrapCjs(ReactDOM);
const ReactDOMClientUnwrapped = unwrapCjs(ReactDOMClient);
const JsxRuntimeUnwrapped = unwrapCjs(JsxRuntime);
const JsxDevRuntimeUnwrapped = unwrapCjs(JsxDevRuntime);
const MDXReactUnwrapped = unwrapCjs(MDXReact);

const reactDomCompat = {
  ...ReactDOMUnwrapped,
  render: legacyRender,
  hydrate: legacyRender,
  createRoot(container: Element | DocumentFragment, opts?: ReactDOMClient.RootOptions) {
    imperativeRendered = true;
    if (container instanceof Element) {
      const existing = imperativeRoots.get(container);
      if (existing) return existing;
      const created = ReactDOMClientUnwrapped.createRoot(container, opts);
      imperativeRoots.set(container, created);
      return created;
    }
    return ReactDOMClientUnwrapped.createRoot(container, opts);
  },
};

const jsxDevCompat = {
  ...JsxRuntimeUnwrapped,
  ...JsxDevRuntimeUnwrapped,
  Fragment: JsxRuntimeUnwrapped.Fragment ?? ReactUnwrapped.Fragment,
  jsxDEV:
    typeof JsxDevRuntimeUnwrapped.jsxDEV === "function"
      ? JsxDevRuntimeUnwrapped.jsxDEV
      : (type: React.ElementType, props: unknown, key?: React.Key) => JsxRuntimeUnwrapped.jsx(type, props, key),
};

const BUILTIN_MODULES: Record<string, unknown> = {
  react: { ...ReactUnwrapped, default: ReactUnwrapped, __esModule: true },
  "react/jsx-runtime": { ...JsxRuntimeUnwrapped, default: JsxRuntimeUnwrapped, __esModule: true },
  "react/jsx-dev-runtime": { ...jsxDevCompat, default: jsxDevCompat, __esModule: true },
  "react-dom": { ...reactDomCompat, default: reactDomCompat, __esModule: true },
  "react-dom/client": {
    ...ReactDOMClientUnwrapped,
    createRoot: reactDomCompat.createRoot,
    default: ReactDOMClientUnwrapped,
    __esModule: true,
  },
  "@mdx-js/react": { ...MDXReactUnwrapped, default: MDXReactUnwrapped, __esModule: true },
  path: { ...posixPathShim, posix: posixPathShim, default: posixPathShim, __esModule: true },
  "path/posix": { ...posixPathShim, default: posixPathShim, __esModule: true },
  events: { EventEmitter: SimpleEventEmitter, default: SimpleEventEmitter, __esModule: true },
  process: { ...browserProcessShim, default: browserProcessShim, __esModule: true },
  util: { format: (...a: unknown[]) => a.map(String).join(" "), deprecate: <T,>(f: T) => f },
  assert: (v: unknown, m?: string) => {
    if (!v) throw new Error(m || "Assertion failed");
  },
  url: { URL: globalThis.URL, URLSearchParams: globalThis.URLSearchParams },
  console: globalThis.console,
};

function createNoopExports(): Record<string, unknown> {
  const noop = () => undefined;
  return Object.defineProperty({ default: noop }, "__esModule", { value: true });
}

type OuterModuleFactory = (reactScope: Record<string, unknown>) => ModuleFactory;

export function compileGuestCjsFactory(cjsCode: string, filePath: string, doc: Document = document): ModuleFactory {
  const hostWin = doc.defaultView ?? window;
  const safePath = encodeURI(filePath.replace(/\\/g, "/"));
  const safeBody = cjsCode.replace(/<\/(script)/gi, "<\\/$1");
  const ambientDecls = AMBIENT_REACT_EXPORTS.map((k) => `${k}=__r.${k}`).join(",");
  const source =
    `if (document.currentScript) document.currentScript.__mdxOuterFactory = function(__r) {\n` +
    `var React=__r.React,${ambientDecls};\n` +
    `return function(module, exports, require, __filename, __dirname, process, global) {\n` +
    safeBody +
    `\n};\n};\n//# sourceURL=mdx-sandbox://${safePath}`;

  let capturedErr: unknown = null;
  const onErr = (ev: ErrorEvent) => {
    if (!capturedErr) capturedErr = ev.error ?? new Error(ev.message || `Syntax error in ${filePath}`);
    ev.preventDefault();
  };
  hostWin.addEventListener("error", onErr);
  const scriptEl = doc.createElement("script") as HTMLScriptElement & {
    __mdxOuterFactory?: OuterModuleFactory;
  };
  scriptEl.textContent = source;
  try {
    (doc.head || doc.documentElement).appendChild(scriptEl);
  } finally {
    scriptEl.remove();
    hostWin.removeEventListener("error", onErr);
  }

  if (capturedErr) throw capturedErr;
  if (typeof scriptEl.__mdxOuterFactory !== "function") {
    throw new Error(`Failed to instantiate module ${filePath}`);
  }
  const reactScope: Record<string, unknown> = { React: ReactUnwrapped };
  const reactRecord = ReactUnwrapped as unknown as Record<string, unknown>;
  for (const key of AMBIENT_REACT_EXPORTS) {
    reactScope[key] = reactRecord[key];
  }
  return scriptEl.__mdxOuterFactory(reactScope);
}

export interface EvaluateGuestResult {
  Component: React.ComponentType<Record<string, unknown>> | null;
  imperativeMount: boolean;
  styles: Array<{ id: string; cssText: string }>;
}

const AMBIENT_REACT_EXPORTS = [
  "Children",
  "Component",
  "Fragment",
  "PureComponent",
  "StrictMode",
  "Suspense",
  "cloneElement",
  "createContext",
  "createElement",
  "createRef",
  "forwardRef",
  "isValidElement",
  "lazy",
  "memo",
  "startTransition",
  "use",
  "useActionState",
  "useCallback",
  "useContext",
  "useDebugValue",
  "useDeferredValue",
  "useEffect",
  "useId",
  "useImperativeHandle",
  "useInsertionEffect",
  "useLayoutEffect",
  "useMemo",
  "useOptimistic",
  "useReducer",
  "useRef",
  "useState",
  "useSyncExternalStore",
  "useTransition",
] as const;

export function evaluateMdxBundle(bundle: MdxBundlePayload, doc: Document = document): EvaluateGuestResult {
  const factories = new Map<string, ModuleFactory>();
  for (const mod of Object.values(bundle.modules)) {
    if (mod.kind === "factory" && mod.cjsCode !== undefined) {
      factories.set(mod.id, compileGuestCjsFactory(mod.cjsCode, mod.id, doc));
    }
  }

  const instances = new Map<string, { exports: unknown }>();
  const styles: Array<{ id: string; cssText: string }> = [...(bundle.globalStyles ?? [])];

  const execModule = (id: string): unknown => {
    if (id.startsWith("builtin:")) {
      const name = id.slice("builtin:".length);
      return BUILTIN_MODULES[name] ?? createNoopExports();
    }
    const existing = instances.get(id);
    if (existing) return existing.exports;

    const mod = bundle.modules[id];
    if (!mod || mod.kind === "noop") {
      const noopRec = { exports: createNoopExports() };
      instances.set(id, noopRec);
      return noopRec.exports;
    }
    if (mod.kind === "asset") {
      const rec = { exports: mod.dataUrl ?? "" };
      instances.set(id, rec);
      return rec.exports;
    }
    if (mod.kind === "json") {
      const rec = { exports: mod.jsonValue };
      instances.set(id, rec);
      return rec.exports;
    }
    if (mod.kind === "css") {
      styles.push({ id: mod.id, cssText: mod.cssText ?? "" });
      const rec = { exports: {} };
      instances.set(id, rec);
      return rec.exports;
    }

    const exportsObj: Record<string, unknown> = {};
    const moduleObj: { exports: unknown; id: string } = { exports: exportsObj, id: mod.id };
    instances.set(mod.id, moduleObj);

    const localRequire = (spec: string): unknown => {
      const clean = spec.startsWith("node:") ? spec.slice(5) : spec;
      if (Object.prototype.hasOwnProperty.call(BUILTIN_MODULES, clean)) {
        return BUILTIN_MODULES[clean];
      }
      const depId = mod.deps[spec];
      if (!depId) throw new Error(`Unresolved require("${spec}") in ${mod.id}`);
      return execModule(depId);
    };

    const factory = factories.get(mod.id);
    if (!factory) throw new Error(`Missing factory for ${mod.id}`);
    factory(moduleObj, exportsObj, localRequire, mod.id, posixPathShim.dirname(mod.id), browserProcessShim, globalThis);
    return moduleObj.exports;
  };

  imperativeRendered = false;
  const entryExports = execModule(bundle.entryId);
  let Component: React.ComponentType<Record<string, unknown>> | null = null;
  if (typeof entryExports === "function") {
    Component = entryExports as React.ComponentType<Record<string, unknown>>;
  } else if (entryExports && typeof entryExports === "object") {
    const rec = entryExports as Record<string, unknown>;
    if (typeof rec.default === "function") {
      Component = rec.default as React.ComponentType<Record<string, unknown>>;
    }
  }

  return { Component, imperativeMount: imperativeRendered, styles };
}

class GuestErrorBoundary extends React.Component<
  { resetKey: number; onError: (err: MdxPreviewError) => void; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prev: { resetKey: number }) {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    this.props.onError({
      kind: "runtime",
      message: error.message || String(error),
      stack: [error.stack, info.componentStack].filter(Boolean).join("\n"),
    });
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function TabsGuest({ children }: { children?: React.ReactNode }) {
  const items = React.Children.toArray(children).filter(
    (c): c is React.ReactElement<{ title?: string; label?: string; value?: string }> => React.isValidElement(c),
  );
  const [active, setActive] = useState(0);
  if (!items.length) return <div data-mdx-tabs="">{children}</div>;
  const idx = Math.min(active, items.length - 1);
  return (
    <div data-mdx-tabs="">
      <div className="mdx-guest-tabbar" role="tablist">
        {items.map((item, i) => (
          <button
            key={i}
            type="button"
            role="tab"
            aria-selected={i === idx}
            className={i === idx ? "active" : undefined}
            onClick={() => setActive(i)}
          >
            {item.props.title || item.props.label || item.props.value || `Tab ${i + 1}`}
          </button>
        ))}
      </div>
      <div className="mdx-guest-tabpanel">{items[idx]}</div>
    </div>
  );
}

export function createGuestDocsComponents(options: {
  onOpenLink: (href: string) => void;
  resolveImage?: (src: string) => Promise<string | null>;
}): NonNullable<React.ComponentProps<typeof MDXProvider>["components"]> {
  const GuestImg = ({
    src,
    alt,
    noZoom: _noZoom,
    ...rest
  }: React.ImgHTMLAttributes<HTMLImageElement> & { noZoom?: boolean }) => {
    const [resolvedPair, setResolvedPair] = useState<{ forSrc: string; url: string } | null>(null);
    const resolveImage = options.resolveImage;
    const isDirect = Boolean(src && /^data:/i.test(src));

    useEffect(() => {
      let live = true;
      if (!src || isDirect || !resolveImage) return;
      void resolveImage(src).then((resolved) => {
        if (live && resolved) {
          setResolvedPair({ forSrc: src, url: resolved });
        }
      });
      return () => {
        live = false;
      };
    }, [isDirect, resolveImage, src]);

    const effectiveSrc = isDirect ? src : resolvedPair && resolvedPair.forSrc === src ? resolvedPair.url : undefined;
    return <img src={effectiveSrc} alt={alt ?? ""} {...rest} />;
  };

  const makeCallout =
    (variant: string, fallbackTitle: string) =>
    ({ title, children }: { title?: string; children?: React.ReactNode }) => (
      <aside data-mdx-callout={variant}>
        <p data-mdx-callout-title="">{title || fallbackTitle}</p>
        <div>{children}</div>
      </aside>
    );

  return {
    a: ({ href, children, onClick, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
      <a
        href={href}
        {...rest}
        onClick={(e) => {
          onClick?.(e);
          if (e.defaultPrevented || !href) return;
          e.preventDefault();
          if (href.startsWith("#")) {
            const raw = decodeURIComponent(href.slice(1));
            const target = document.getElementById(raw) ?? document.getElementById(`user-content-${raw}`);
            target?.scrollIntoView({ behavior: "smooth" });
            return;
          }
          options.onOpenLink(href);
        }}
      >
        {children}
      </a>
    ),
    img: GuestImg,
    Note: makeCallout("note", "Note"),
    Tip: makeCallout("tip", "Tip"),
    Info: makeCallout("info", "Info"),
    Warning: makeCallout("warning", "Warning"),
    Caution: makeCallout("danger", "Caution"),
    Danger: makeCallout("danger", "Danger"),
    Check: makeCallout("check", "Check"),
    Callout: ({ type = "info", title, children }: { type?: string; title?: string; children?: React.ReactNode }) => (
      <aside data-mdx-callout={type === "error" ? "danger" : type}>
        <p data-mdx-callout-title="">{title || "Note"}</p>
        <div>{children}</div>
      </aside>
    ),
    Card: ({ title, href, children }: { title?: string; href?: string; children?: React.ReactNode }) => (
      <div data-mdx-card="">
        {title && (
          <p data-mdx-card-title="">
            {href ? (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  options.onOpenLink(href);
                }}
              >
                {title}
              </a>
            ) : (
              title
            )}
          </p>
        )}
        <div>{children}</div>
      </div>
    ),
    CardGroup: ({ cols = 2, children }: { cols?: number; children?: React.ReactNode }) => (
      <div data-mdx-cards={String(Math.max(1, Math.min(4, Number(cols) || 2)))}>{children}</div>
    ),
    Cols: ({ cols = 2, children }: { cols?: number; children?: React.ReactNode }) => (
      <div data-mdx-cards={String(Math.max(1, Math.min(4, Number(cols) || 2)))}>{children}</div>
    ),
    Steps: ({ children }: { children?: React.ReactNode }) => <div data-mdx-steps="">{children}</div>,
    Step: ({ title, children }: { title?: string; children?: React.ReactNode }) => (
      <div data-mdx-step="">
        {title && <p data-mdx-step-title="">{title}</p>}
        <div>{children}</div>
      </div>
    ),
    Tabs: TabsGuest,
    CodeGroup: TabsGuest,
    Tab: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    AccordionGroup: ({ children }: { children?: React.ReactNode }) => <div data-mdx-accordions="">{children}</div>,
    Accordion: ({
      title,
      defaultOpen,
      children,
    }: {
      title?: string;
      defaultOpen?: boolean;
      children?: React.ReactNode;
    }) => (
      <details open={defaultOpen}>
        <summary>{title || "Details"}</summary>
        <div>{children}</div>
      </details>
    ),
    Expandable: ({
      title,
      defaultOpen,
      children,
    }: {
      title?: string;
      defaultOpen?: boolean;
      children?: React.ReactNode;
    }) => (
      <details open={defaultOpen}>
        <summary>{title || "Details"}</summary>
        <div>{children}</div>
      </details>
    ),
    Frame: ({ caption, children }: { caption?: string; children?: React.ReactNode }) => (
      <figure data-mdx-frame="">
        <div>{children}</div>
        {caption && <figcaption>{caption}</figcaption>}
      </figure>
    ),
    Badge: ({ children }: { children?: React.ReactNode }) => <span data-mdx-badge="">{children}</span>,
    Update: ({
      label,
      description,
      children,
    }: {
      label?: string;
      description?: string;
      children?: React.ReactNode;
    }) => (
      <section data-mdx-update="">
        {(label || description) && (
          <p data-mdx-update-head="">
            {label && <strong>{label}</strong>}
            {description && <span>{description}</span>}
          </p>
        )}
        <div>{children}</div>
      </section>
    ),
    ParamField: ({
      name,
      path,
      body,
      query,
      header,
      type,
      required,
      children,
    }: {
      name?: string;
      path?: string;
      body?: string;
      query?: string;
      header?: string;
      type?: string;
      required?: boolean;
      children?: React.ReactNode;
    }) => (
      <div data-mdx-param="">
        <p data-mdx-param-head="">
          <code>{name || path || body || query || header || "param"}</code>
          {type && <span>{type}</span>}
          {required && <strong data-mdx-badge="">required</strong>}
        </p>
        <div>{children}</div>
      </div>
    ),
    ResponseField: ({
      name,
      type,
      required,
      children,
    }: {
      name?: string;
      type?: string;
      required?: boolean;
      children?: React.ReactNode;
    }) => (
      <div data-mdx-param="">
        <p data-mdx-param-head="">
          <code>{name || "field"}</code>
          {type && <span>{type}</span>}
          {required && <strong data-mdx-badge="">required</strong>}
        </p>
        <div>{children}</div>
      </div>
    ),
    Icon: ({ icon, size = 16 }: { icon?: string; size?: number }) => (
      <span
        data-mdx-icon={icon || ""}
        aria-hidden="true"
        style={{ width: size, height: size, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      >
        <svg viewBox="0 0 16 16" width={size} height={size} fill="none">
          <rect x="2" y="2" width="12" height="12" rx="3" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </svg>
      </span>
    ),
  };
}

function syncGuestStyles(styles: ReadonlyArray<{ id: string; cssText: string }>, doc: Document): void {
  const wanted = new Map(styles.map((s) => [s.id, s.cssText]));
  doc.querySelectorAll<HTMLStyleElement>("style[data-mdx-module]").forEach((el) => {
    const id = el.dataset.mdxModule ?? "";
    if (!wanted.has(id)) el.remove();
  });
  for (const [id, css] of wanted) {
    let el = doc.querySelector<HTMLStyleElement>(`style[data-mdx-module="${CSS.escape(id)}"]`);
    if (!el) {
      el = doc.createElement("style");
      el.dataset.mdxModule = id;
      doc.head.appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
  }
}

function applyGuestTheme(theme: { dark: boolean; vars: Record<string, string> }, fontSizePx?: number): void {
  const root = document.documentElement;
  root.dataset.theme = theme.dark ? "dark" : "light";
  root.classList.toggle("dark", theme.dark);
  root.style.colorScheme = theme.dark ? "dark" : "light";
  for (const [k, v] of Object.entries(theme.vars)) {
    if (k.startsWith("--openidea-")) root.style.setProperty(k, v);
  }
  if (fontSizePx && Number.isFinite(fontSizePx)) {
    root.style.setProperty("--mdx-preview-font-size", `${fontSizePx}px`);
  }
}

function startSandboxGuest(): void {
  const mountEl = document.getElementById("mdx-mount");
  if (!mountEl) return;
  const reactRoot = ReactDOMClient.createRoot(mountEl);
  let seq = 0;
  let imgReqSeq = 1;
  const pendingImgs = new Map<number, (dataUrl: string | null) => void>();

  const postToHost = (payload: Record<string, unknown>) => {
    window.parent.postMessage({ tag: MDX_FRAME_TAG, ...payload }, "*");
  };

  const components = createGuestDocsComponents({
    onOpenLink: (href) => postToHost({ op: "openLink", href }),
    resolveImage: (src) =>
      new Promise((resolve) => {
        const reqId = imgReqSeq++;
        pendingImgs.set(reqId, resolve);
        postToHost({ op: "resolveImage", reqId, src });
      }),
  });

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data as {
      tag?: unknown;
      op?: unknown;
      theme?: { dark: boolean; vars: Record<string, string> };
      fontSize?: number;
      bundle?: MdxBundlePayload;
      reqId?: number;
      dataUrl?: string | null;
    } | null;
    if (!data || data.tag !== MDX_FRAME_TAG) return;

    if (data.op === "ping") {
      postToHost({ op: "guestReady" });
      return;
    }

    if (data.op === "theme" && data.theme) {
      applyGuestTheme(data.theme, data.fontSize);
      return;
    }

    if (data.op === "imageResolved" && typeof data.reqId === "number") {
      const cb = pendingImgs.get(data.reqId);
      pendingImgs.delete(data.reqId);
      cb?.(data.dataUrl ?? null);
      return;
    }

    if (data.op === "evaluate" && data.bundle) {
      if (data.theme) applyGuestTheme(data.theme, data.fontSize);
      document.body.dataset.mdxMode = data.bundle.frontmatter?.mode === "custom" ? "custom" : "prose";
      try {
        const res = evaluateMdxBundle(data.bundle, document);
        syncGuestStyles(res.styles, document);
        const renderKey = ++seq;
        const Comp = res.Component;
        if (Comp) {
          reactRoot.render(
            <GuestErrorBoundary
              resetKey={renderKey}
              onError={(runtimeErr) => postToHost({ op: "runtimeError", error: runtimeErr })}
            >
              <MDXProvider components={components}>
                <Comp components={components} />
              </MDXProvider>
            </GuestErrorBoundary>,
          );
        } else if (!res.imperativeMount) {
          reactRoot.render(null);
        }
        postToHost({ op: "rendered" });
      } catch (err) {
        const runtimeErr: MdxPreviewError = {
          kind: "runtime",
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        };
        postToHost({ op: "runtimeError", error: runtimeErr });
      }
    }
  });

  postToHost({ op: "guestReady" });
}

if (
  typeof window !== "undefined" &&
  (window as unknown as { __OPENIDEA_MDX_SANDBOX__?: boolean }).__OPENIDEA_MDX_SANDBOX__ === true
) {
  startSandboxGuest();
}
