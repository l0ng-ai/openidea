/**
 * Guest runtime executed inside the opaque-origin `<iframe sandbox="allow-scripts">`
 * preview frame (and directly in unit tests via {@link evaluateMdxBundle}).
 *
 * Uses `document.currentScript` (`'unsafe-inline'` CSP) rather than `eval` or
 * `new Function`, and has no access to Tauri IPC, storage, cookies, or network.
 */
import { MDXProvider } from "@mdx-js/react";
import * as MDXReact from "@mdx-js/react";
import React, { useEffect, useState, useSyncExternalStore } from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import type { MdxBundlePayload, MdxMediaPayload, MdxMermaidResult, MdxPreviewError } from "./mdxTypes";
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

const INTERCEPTED_HTML_TAGS = new Set(["a", "img", "video", "audio", "pre"]);
const guestHtmlProxies = new Map<string, React.FC<Record<string, unknown>>>();

function getGuestHtmlProxy(tag: string): React.FC<Record<string, unknown>> {
  let proxy = guestHtmlProxies.get(tag);
  if (!proxy) {
    proxy = function GuestHtmlTagProxy(props: Record<string, unknown>) {
      const mdxComponents = MDXReactUnwrapped.useMDXComponents() as Record<
        string,
        React.ComponentType<Record<string, unknown>> | undefined
      >;
      const Override = mdxComponents?.[tag];
      if (Override) return <Override {...props} />;
      return ReactUnwrapped.createElement(tag, props);
    };
    guestHtmlProxies.set(tag, proxy);
  }
  return proxy;
}

function mapGuestElementType(type: unknown): React.ElementType {
  if (typeof type === "string" && INTERCEPTED_HTML_TAGS.has(type)) {
    return getGuestHtmlProxy(type);
  }
  return type as React.ElementType;
}

const guestCreateElement = (type: unknown, props?: unknown, ...children: React.ReactNode[]) =>
  ReactUnwrapped.createElement(
    mapGuestElementType(type),
    (props ?? null) as Record<string, unknown> | null,
    ...children,
  );

const guestReact = {
  ...ReactUnwrapped,
  createElement: guestCreateElement,
};

const guestJsxRuntime = {
  ...JsxRuntimeUnwrapped,
  jsx: (type: unknown, props: unknown, key?: React.Key) =>
    JsxRuntimeUnwrapped.jsx(mapGuestElementType(type), props, key),
  jsxs: (type: unknown, props: unknown, key?: React.Key) =>
    JsxRuntimeUnwrapped.jsxs(mapGuestElementType(type), props, key),
};

const jsxDevCompat = {
  ...guestJsxRuntime,
  ...JsxDevRuntimeUnwrapped,
  Fragment: JsxRuntimeUnwrapped.Fragment ?? ReactUnwrapped.Fragment,
  jsx: guestJsxRuntime.jsx,
  jsxs: guestJsxRuntime.jsxs,
  jsxDEV:
    typeof JsxDevRuntimeUnwrapped.jsxDEV === "function"
      ? (type: unknown, props: unknown, key?: React.Key, isStatic?: boolean, source?: unknown, self?: unknown) =>
          (
            JsxDevRuntimeUnwrapped.jsxDEV as (
              t: React.ElementType,
              p: unknown,
              k?: React.Key,
              s?: boolean,
              src?: unknown,
              sf?: unknown,
            ) => React.ReactElement
          )(mapGuestElementType(type), props, key, isStatic, source, self)
      : (type: unknown, props: unknown, key?: React.Key) => guestJsxRuntime.jsx(type, props, key),
};

const BUILTIN_MODULES: Record<string, unknown> = {
  react: { ...guestReact, default: guestReact, __esModule: true },
  "react/jsx-runtime": { ...guestJsxRuntime, default: guestJsxRuntime, __esModule: true },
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
  const reactScope: Record<string, unknown> = { React: guestReact };
  const reactRecord = guestReact as unknown as Record<string, unknown>;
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
        {items.map((item, i) => {
          const tabLabel = item.props.title || item.props.label || item.props.value || `Tab ${i + 1}`;
          return (
            <button
              key={`${String(item.key)}:${tabLabel}`}
              type="button"
              role="tab"
              aria-selected={i === idx}
              className={i === idx ? "active" : undefined}
              onClick={() => setActive(i)}
            >
              {tabLabel}
            </button>
          );
        })}
      </div>
      <div className="mdx-guest-tabpanel">{items[idx]}</div>
    </div>
  );
}

let guestThemeRevision = 0;
let lastThemeSignature = "";
const guestThemeListeners = new Set<() => void>();

function subscribeGuestTheme(cb: () => void): () => void {
  guestThemeListeners.add(cb);
  return () => {
    guestThemeListeners.delete(cb);
  };
}

const guestMediaBlobUrls = new Map<string, { url: string; refs: number }>();
let guestMediaRevision = 0;
const guestMediaListeners = new Set<() => void>();

function subscribeGuestMedia(cb: () => void): () => void {
  guestMediaListeners.add(cb);
  return () => {
    guestMediaListeners.delete(cb);
  };
}

function clearGuestMediaBlobs(): void {
  for (const { url } of guestMediaBlobUrls.values()) {
    URL.revokeObjectURL(url);
  }
  guestMediaBlobUrls.clear();
  guestMediaRevision++;
  for (const fn of guestMediaListeners) fn();
}

function retainGuestMediaBlob(src: string, payload?: MdxMediaPayload): string | null {
  const cached = guestMediaBlobUrls.get(src);
  if (cached) {
    cached.refs++;
    return cached.url;
  }
  if (!payload) return null;
  const url = URL.createObjectURL(new Blob([payload.bytes as Uint8Array<ArrayBuffer>], { type: payload.mime }));
  guestMediaBlobUrls.set(src, { url, refs: 1 });
  return url;
}

function releaseGuestMediaBlob(src: string, url: string): void {
  const cached = guestMediaBlobUrls.get(src);
  if (!cached || cached.url !== url) return;
  cached.refs--;
  if (cached.refs > 0) return;
  guestMediaBlobUrls.delete(src);
  URL.revokeObjectURL(url);
}

function flattenNodeText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return flattenNodeText(node.props.children);
  return "";
}

function extractMermaidCode(children: React.ReactNode): string | null {
  const items = React.Children.toArray(children);
  if (items.length !== 1 || !React.isValidElement<{ className?: unknown; children?: React.ReactNode }>(items[0])) {
    return null;
  }
  const cls = typeof items[0].props.className === "string" ? items[0].props.className : "";
  if (!/(?:^|\s)language-mermaid(?:\s|$)/i.test(cls)) return null;
  const text = flattenNodeText(items[0].props.children);
  return text.trim() ? text : null;
}

function extractChildSourceAttr(children: React.ReactNode): {
  childSrc: string | null;
  keptChildren: React.ReactNode[];
} {
  let childSrc: string | null = null;
  const keptChildren: React.ReactNode[] = [];
  for (const child of React.Children.toArray(children)) {
    if (
      React.isValidElement<{ src?: unknown }>(child) &&
      child.type === "source" &&
      typeof child.props.src === "string" &&
      child.props.src.trim()
    ) {
      if (!childSrc) childSrc = child.props.src;
      continue;
    }
    keptChildren.push(child);
  }
  return { childSrc, keptChildren };
}

export function createGuestDocsComponents(options: {
  /** Called when a link's own click handler cancelled the click, so the frame-level link handler skips it. */
  onLinkSuppressed?: (event: Event) => void;
  resolveImage?: (src: string) => Promise<string | null>;
  resolveMedia?: (src: string) => Promise<MdxMediaPayload | null>;
  renderMermaid?: (source: string) => Promise<MdxMermaidResult | null>;
}): NonNullable<React.ComponentProps<typeof MDXProvider>["components"]> {
  const GuestImg = ({
    src,
    alt,
    noZoom: _noZoom,
    ...rest
  }: React.ImgHTMLAttributes<HTMLImageElement> & { noZoom?: boolean }) => {
    const [resolvedPair, setResolvedPair] = useState<{ forSrc: string; url: string } | null>(null);
    const resolveImage = options.resolveImage;
    const isDirect = Boolean(src && /^(?:data|blob):/i.test(src));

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

  const GuestVideo = ({
    src,
    poster,
    preload,
    playsInline,
    children,
    ...rest
  }: React.VideoHTMLAttributes<HTMLVideoElement>) => {
    const mediaRev = useSyncExternalStore(
      subscribeGuestMedia,
      () => guestMediaRevision,
      () => 0,
    );
    const { childSrc, keptChildren } = extractChildSourceAttr(children);
    const rawSrc = typeof src === "string" && src.trim() ? src : (childSrc ?? undefined);
    const isDirect = Boolean(rawSrc && /^(?:data|blob):/i.test(rawSrc));
    const cachedUrl = rawSrc && !isDirect ? guestMediaBlobUrls.get(rawSrc)?.url : undefined;
    const [resolvedMedia, setResolvedMedia] = useState<{ key: string; url: string } | null>(null);
    const [resolvedPoster, setResolvedPoster] = useState<{ forPoster: string; url: string } | null>(null);
    const resolveMedia = options.resolveMedia;
    const resolveImage = options.resolveImage;

    useEffect(() => {
      let live = true;
      if (!rawSrc || isDirect || !resolveMedia) return;
      const existingUrl = retainGuestMediaBlob(rawSrc);
      let retainedUrl = existingUrl;
      if (existingUrl) {
        return () => releaseGuestMediaBlob(rawSrc, existingUrl);
      }
      void resolveMedia(rawSrc).then((payload) => {
        if (!live || !payload) return;
        retainedUrl = retainGuestMediaBlob(rawSrc, payload);
        if (!retainedUrl) return;
        const blobUrl = retainedUrl;
        setResolvedMedia({ key: `${mediaRev}:${rawSrc}`, url: blobUrl });
      });
      return () => {
        live = false;
        if (retainedUrl) releaseGuestMediaBlob(rawSrc, retainedUrl);
      };
    }, [isDirect, mediaRev, rawSrc, resolveMedia]);

    const isDirectPoster = Boolean(poster && /^(?:data|blob):/i.test(poster));
    useEffect(() => {
      let live = true;
      if (!poster || isDirectPoster || !resolveImage) return;
      void resolveImage(poster).then((url) => {
        if (live && url) setResolvedPoster({ forPoster: poster, url });
      });
      return () => {
        live = false;
      };
    }, [isDirectPoster, poster, resolveImage]);

    const effectiveSrc = isDirect
      ? rawSrc
      : (cachedUrl ?? (rawSrc && resolvedMedia?.key === `${mediaRev}:${rawSrc}` ? resolvedMedia.url : undefined));
    const effectivePoster = isDirectPoster
      ? poster
      : resolvedPoster && resolvedPoster.forPoster === poster
        ? resolvedPoster.url
        : undefined;

    return (
      <video
        src={effectiveSrc}
        poster={effectivePoster}
        preload={preload ?? "metadata"}
        playsInline={playsInline ?? true}
        {...rest}
      >
        {keptChildren.length > 0 ? keptChildren : null}
      </video>
    );
  };

  const GuestAudio = ({ src, preload, children, ...rest }: React.AudioHTMLAttributes<HTMLAudioElement>) => {
    const mediaRev = useSyncExternalStore(
      subscribeGuestMedia,
      () => guestMediaRevision,
      () => 0,
    );
    const { childSrc, keptChildren } = extractChildSourceAttr(children);
    const rawSrc = typeof src === "string" && src.trim() ? src : (childSrc ?? undefined);
    const isDirect = Boolean(rawSrc && /^(?:data|blob):/i.test(rawSrc));
    const cachedUrl = rawSrc && !isDirect ? guestMediaBlobUrls.get(rawSrc)?.url : undefined;
    const [resolvedMedia, setResolvedMedia] = useState<{ key: string; url: string } | null>(null);
    const resolveMedia = options.resolveMedia;

    useEffect(() => {
      let live = true;
      if (!rawSrc || isDirect || !resolveMedia) return;
      const existingUrl = retainGuestMediaBlob(rawSrc);
      let retainedUrl = existingUrl;
      if (existingUrl) {
        return () => releaseGuestMediaBlob(rawSrc, existingUrl);
      }
      void resolveMedia(rawSrc).then((payload) => {
        if (!live || !payload) return;
        retainedUrl = retainGuestMediaBlob(rawSrc, payload);
        if (!retainedUrl) return;
        const blobUrl = retainedUrl;
        setResolvedMedia({ key: `${mediaRev}:${rawSrc}`, url: blobUrl });
      });
      return () => {
        live = false;
        if (retainedUrl) releaseGuestMediaBlob(rawSrc, retainedUrl);
      };
    }, [isDirect, mediaRev, rawSrc, resolveMedia]);

    const effectiveSrc = isDirect
      ? rawSrc
      : (cachedUrl ?? (rawSrc && resolvedMedia?.key === `${mediaRev}:${rawSrc}` ? resolvedMedia.url : undefined));

    return (
      <audio src={effectiveSrc} preload={preload ?? "metadata"} {...rest}>
        {keptChildren.length > 0 ? keptChildren : null}
      </audio>
    );
  };

  const GuestMermaid = ({ source }: { source: string }) => {
    const themeRev = useSyncExternalStore(
      subscribeGuestTheme,
      () => guestThemeRevision,
      () => 0,
    );
    const renderMermaid = options.renderMermaid;
    const [drawn, setDrawn] = useState<MdxMermaidResult | null>(null);

    useEffect(() => {
      let live = true;
      if (!renderMermaid || !source.trim()) return;
      void renderMermaid(source).then((res) => {
        if (live && res) setDrawn(res);
      });
      return () => {
        live = false;
      };
    }, [renderMermaid, source, themeRev]);

    if (drawn && "svg" in drawn) {
      return (
        <div
          data-mdx-mermaid="ok"
          className="mdx-mermaid-output"
          style={drawn.width ? ({ "--diagram-width": `${drawn.width}px` } as React.CSSProperties) : undefined}
          // oxlint-disable-next-line react/no-danger -- sanitized by localSvg(reid(...)) on the host
          dangerouslySetInnerHTML={{ __html: drawn.svg }}
        />
      );
    }
    if (drawn && "error" in drawn) {
      return (
        <div data-mdx-mermaid="error">
          <pre>
            <code className="language-mermaid">{source}</code>
          </pre>
          <div role="alert" className="mdx-mermaid-error">
            {drawn.error}
          </div>
        </div>
      );
    }
    return (
      <pre data-mdx-mermaid="pending">
        <code className="language-mermaid">{source}</code>
      </pre>
    );
  };

  const GuestPre = ({ children, ...rest }: React.HTMLAttributes<HTMLPreElement>) => {
    const mermaidSource = extractMermaidCode(children);
    if (mermaidSource !== null) {
      return <GuestMermaid source={mermaidSource} />;
    }
    return <pre {...rest}>{children}</pre>;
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
          if (e.defaultPrevented || !href) {
            options.onLinkSuppressed?.(e.nativeEvent);
            return;
          }
          e.preventDefault();
          if (href.startsWith("#")) {
            const raw = decodeURIComponent(href.slice(1));
            const target = document.getElementById(raw) ?? document.getElementById(`user-content-${raw}`);
            target?.scrollIntoView({ behavior: "smooth" });
          }
          // Opening the link is left to the frame-level click listener (see startSandboxGuest), which
          // only acts on a real click whose target is inside this anchor.
        }}
      >
        {children}
      </a>
    ),
    img: GuestImg,
    video: GuestVideo,
    audio: GuestAudio,
    pre: GuestPre,
    Mermaid: ({ chart, children }: { chart?: string; children?: React.ReactNode }) => (
      <GuestMermaid source={typeof chart === "string" ? chart : flattenNodeText(children)} />
    ),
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
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(theme.vars)) {
    if (k.startsWith("--openidea-")) {
      root.style.setProperty(k, v);
      pairs.push(`${k}=${v}`);
    }
  }
  if (fontSizePx && Number.isFinite(fontSizePx)) {
    root.style.setProperty("--mdx-preview-font-size", `${fontSizePx}px`);
  }
  const sig = `${theme.dark}:${pairs.join(";")}`;
  if (sig !== lastThemeSignature) {
    lastThemeSignature = sig;
    guestThemeRevision++;
    for (const fn of guestThemeListeners) fn();
  }
}

function startSandboxGuest(): void {
  const mountEl = document.getElementById("mdx-mount");
  if (!mountEl) return;
  const win = window as unknown as { __OPENIDEA_MDX_NONCE__?: unknown };
  const initNonce = typeof win.__OPENIDEA_MDX_NONCE__ === "string" ? win.__OPENIDEA_MDX_NONCE__ : "";
  delete win.__OPENIDEA_MDX_NONCE__;

  // Capture native APIs before any untrusted MDX module runs in this realm, so guest code cannot
  // patch them to forge link clicks or to reach the private MessagePort through an event object.
  const parentPost = window.parent.postMessage.bind(window.parent);
  const apply = Reflect.apply;
  const ownDescriptor = Object.getOwnPropertyDescriptor;
  const nativeGetter = <T,>(proto: object, key: string): ((target: T) => unknown) | null => {
    const get = ownDescriptor(proto, key)?.get;
    return get ? (target: T) => apply(get, target, []) : null;
  };
  const eventType = nativeGetter<Event>(Event.prototype, "type");
  const eventTarget = nativeGetter<Event>(Event.prototype, "target");
  const eventDefaultPrevented = nativeGetter<Event>(Event.prototype, "defaultPrevented");
  const keyEventKey = nativeGetter<KeyboardEvent>(KeyboardEvent.prototype, "key");
  const keyEventCode = nativeGetter<KeyboardEvent>(KeyboardEvent.prototype, "code");
  const keyEventMeta = nativeGetter<KeyboardEvent>(KeyboardEvent.prototype, "metaKey");
  const keyEventCtrl = nativeGetter<KeyboardEvent>(KeyboardEvent.prototype, "ctrlKey");
  const keyEventAlt = nativeGetter<KeyboardEvent>(KeyboardEvent.prototype, "altKey");
  const keyEventShift = nativeGetter<KeyboardEvent>(KeyboardEvent.prototype, "shiftKey");
  const messageData = nativeGetter<MessageEvent>(MessageEvent.prototype, "data");
  const nativeClosest = Element.prototype.closest;
  const nativeGetAttribute = Element.prototype.getAttribute;
  const nativePreventDefault = Event.prototype.preventDefault;
  const readMessageData = (ev: MessageEvent): unknown => (messageData ? messageData(ev) : null);
  // `isTrusted` is an unforgeable (non-configurable) own accessor of every event instance.
  const isTrustedEvent = (ev: Event): boolean => {
    try {
      const get = ownDescriptor(ev, "isTrusted")?.get;
      return get !== undefined && apply(get, ev, []) === true;
    } catch {
      return false;
    }
  };
  const suppressedClicks = new WeakSet<Event>();

  const reactRoot = ReactDOMClient.createRoot(mountEl);
  let seq = 0;
  let reqSeq = 1;
  let clickSeq = 1;
  let portPost: ((payload: Record<string, unknown>) => void) | null = null;
  const pendingImgs = new Map<number, (dataUrl: string | null) => void>();
  const pendingMedia = new Map<number, (media: MdxMediaPayload | null) => void>();
  const pendingMermaid = new Map<number, (res: MdxMermaidResult | null) => void>();

  const postToHost = (payload: Record<string, unknown>) => {
    portPost?.({ tag: MDX_FRAME_TAG, ...payload });
  };

  // Links open only from a real user click whose target is inside the anchor. The listener is
  // registered on window in the bubble phase before any MDX runs, so it sees the click after the
  // anchor's own handlers and cannot be invoked by guest code with an event of its choosing.
  window.addEventListener("click", (ev) => {
    if (!isTrustedEvent(ev) || eventType?.(ev) !== "click") return;
    let anchor: Element | null;
    try {
      anchor = apply(nativeClosest, eventTarget?.(ev), ["a[href]"]) as Element | null;
    } catch {
      return;
    }
    if (!anchor) return;
    apply(nativePreventDefault, ev, []);
    if (suppressedClicks.has(ev)) return;
    const href = apply(nativeGetAttribute, anchor, ["href"]) as string | null;
    if (!href || href.startsWith("#")) return;
    const clickId = clickSeq++;
    postToHost({ op: "openLink", href, clickId });
  });

  // Forward unhandled modifier shortcuts (e.g. ⌥⌘← / ⌥⌘→ Back/Forward) to the host keymap.
  window.addEventListener("keydown", (ev) => {
    if (!isTrustedEvent(ev) || eventType?.(ev) !== "keydown" || eventDefaultPrevented?.(ev) === true) return;
    const metaKey = keyEventMeta?.(ev) === true;
    const ctrlKey = keyEventCtrl?.(ev) === true;
    const altKey = keyEventAlt?.(ev) === true;
    if (!metaKey && !ctrlKey && !altKey) return;
    const target = eventTarget?.(ev);
    if (
      !metaKey &&
      !ctrlKey &&
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    )
      return;
    const key = keyEventKey?.(ev);
    const code = keyEventCode?.(ev);
    if (typeof key !== "string" || typeof code !== "string") return;
    postToHost({
      op: "keydown",
      key,
      code,
      metaKey,
      ctrlKey,
      altKey,
      shiftKey: keyEventShift?.(ev) === true,
    });
  });

  const components = createGuestDocsComponents({
    onLinkSuppressed: (ev) => suppressedClicks.add(ev),
    resolveImage: (src) =>
      new Promise((resolve) => {
        const reqId = reqSeq++;
        pendingImgs.set(reqId, resolve);
        postToHost({ op: "resolveImage", reqId, src });
      }),
    resolveMedia: (src) =>
      new Promise((resolve) => {
        const reqId = reqSeq++;
        pendingMedia.set(reqId, resolve);
        postToHost({ op: "resolveMedia", reqId, src });
      }),
    renderMermaid: (source) =>
      new Promise((resolve) => {
        const reqId = reqSeq++;
        pendingMermaid.set(reqId, resolve);
        postToHost({ op: "renderMermaid", reqId, source });
      }),
  });

  const handleHostMessage = (event: MessageEvent) => {
    const data = readMessageData(event) as {
      tag?: unknown;
      op?: unknown;
      theme?: { dark: boolean; vars: Record<string, string> };
      fontSize?: number;
      bundle?: MdxBundlePayload;
      reqId?: number;
      dataUrl?: string | null;
      bytes?: Uint8Array | ArrayBuffer | null;
      mime?: string | null;
      result?: MdxMermaidResult | null;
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

    if (data.op === "invalidateMedia") {
      clearGuestMediaBlobs();
      return;
    }

    if (data.op === "imageResolved" && typeof data.reqId === "number") {
      const cb = pendingImgs.get(data.reqId);
      pendingImgs.delete(data.reqId);
      cb?.(data.dataUrl ?? null);
      return;
    }

    if (data.op === "mediaResolved" && typeof data.reqId === "number") {
      const cb = pendingMedia.get(data.reqId);
      pendingMedia.delete(data.reqId);
      if (data.bytes && typeof data.mime === "string") {
        const arr = data.bytes instanceof Uint8Array ? data.bytes : new Uint8Array(data.bytes);
        cb?.({ bytes: arr, mime: data.mime });
      } else {
        cb?.(null);
      }
      return;
    }

    if (data.op === "mermaidRendered" && typeof data.reqId === "number") {
      const cb = pendingMermaid.get(data.reqId);
      pendingMermaid.delete(data.reqId);
      cb?.(data.result ?? null);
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
  };

  // One-time bootstrap over window.postMessage to receive the private per-document MessagePort.
  const onConnect = (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const data = event.data as { tag?: unknown; nonce?: unknown; op?: unknown } | null;
    if (!data || data.tag !== MDX_FRAME_TAG || data.nonce !== initNonce) return;
    if (data.op === "helloPing") {
      parentPost({ tag: MDX_FRAME_TAG, nonce: initNonce, op: "guestHello" }, "*");
      return;
    }
    if (data.op === "connect" && event.ports[0]) {
      window.removeEventListener("message", onConnect);
      const port = event.ports[0];
      portPost = port.postMessage.bind(port);
      port.onmessage = handleHostMessage;
      port.start();
      postToHost({ op: "guestReady" });
    }
  };
  window.addEventListener("message", onConnect);
  parentPost({ tag: MDX_FRAME_TAG, nonce: initNonce, op: "guestHello" }, "*");
}

if (
  typeof window !== "undefined" &&
  (window as unknown as { __OPENIDEA_MDX_SANDBOX__?: boolean }).__OPENIDEA_MDX_SANDBOX__ === true
) {
  startSandboxGuest();
}
