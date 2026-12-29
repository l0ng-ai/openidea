/**
 * PyCharm's "Install package <name>" quick fix on an import the type checker cannot resolve:
 * installs the package for the file's interpreter (`uv add` in a uv project, else pip) as a
 * background task, then the type checkers restart and the error goes away.
 */
import { forEachDiagnostic, setDiagnosticsEffect } from "@codemirror/lint";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { Channel } from "@tauri-apps/api/core";
import {
  intentionProviders,
  intentionsChanged,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import type { EditorDiagnostic } from "@/editor/lsp/diagnostics";
import { executeAction, getAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, isErrorKind, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { dirname, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { queueTask, upsertTask } from "@/workbench/tasks";

/** basedpyright / Pyright, ty, Pyrefly (without the package, without its source, and a former name). */
const MISSING_IMPORT_CODES = new Set([
  "reportMissingImports",
  "reportMissingModuleSource",
  "unresolved-import",
  "missing-import",
  "missing-source-for-stubs",
  "import-error",
]);

const MODULE = /^\.*[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

/**
 * The dotted module an unresolved-import diagnostic names: the text it covers (`yaml.parser` in
 * `from yaml.parser import …`), else the first quoted name of its message. `null` for other
 * diagnostics and relative imports.
 */
export function missingModule(code: string | null | undefined, text: string, message: string): string | null {
  if (!code || !MISSING_IMPORT_CODES.has(code)) return null;
  const covered = text.trim();
  const name = MODULE.test(covered) ? covered : /["'`]([^"'`]+)["'`]/.exec(message)?.[1];
  if (!name || name.startsWith(".") || !MODULE.test(name)) return null;
  return name;
}

/**
 * Import names whose distribution is called something else. Dotted names are parts of a package
 * several projects share; `null` is such a package itself, whose other parts can't be told.
 */
const DISTRIBUTIONS: Record<string, string | null> = {
  airflow: "apache-airflow",
  "airflow.providers": null,
  allauth: "django-allauth",
  attr: "attrs",
  Bio: "biopython",
  bs4: "beautifulsoup4",
  cairo: "pycairo",
  corsheaders: "django-cors-headers",
  Crypto: "pycryptodome",
  Cryptodome: "pycryptodomex",
  cv2: "opencv-python",
  dateutil: "python-dateutil",
  debug_toolbar: "django-debug-toolbar",
  decouple: "python-decouple",
  django_filters: "django-filter",
  dns: "dnspython",
  docx: "python-docx",
  dotenv: "python-dotenv",
  engineio: "python-engineio",
  environ: "django-environ",
  faiss: "faiss-cpu",
  fitz: "PyMuPDF",
  gi: "PyGObject",
  git: "GitPython",
  github: "PyGithub",
  gitlab: "python-gitlab",
  google: null,
  "google.adk": "google-adk",
  "google.api": "googleapis-common-protos",
  "google.api_core": "google-api-core",
  "google.auth": "google-auth",
  "google.cloud.bigquery": "google-cloud-bigquery",
  "google.cloud.firestore": "google-cloud-firestore",
  "google.cloud.pubsub": "google-cloud-pubsub",
  "google.cloud.pubsub_v1": "google-cloud-pubsub",
  "google.cloud.secretmanager": "google-cloud-secret-manager",
  "google.cloud.storage": "google-cloud-storage",
  "google.genai": "google-genai",
  "google.generativeai": "google-generativeai",
  "google.oauth2": "google-auth",
  "google.protobuf": "protobuf",
  "google.rpc": "googleapis-common-protos",
  "google.type": "googleapis-common-protos",
  googleapiclient: "google-api-python-client",
  gridfs: "pymongo",
  grpc: "grpcio",
  grpc_health: "grpcio-health-checking",
  grpc_reflection: "grpcio-reflection",
  grpc_status: "grpcio-status",
  grpc_tools: "grpcio-tools",
  hydra: "hydra-core",
  imblearn: "imbalanced-learn",
  jenkins: "python-jenkins",
  jose: "python-jose",
  jwt: "PyJWT",
  kafka: "kafka-python",
  ldap: "python-ldap",
  magic: "python-magic",
  mpl_toolkits: "matplotlib",
  "mpl_toolkits.basemap": "basemap",
  MySQLdb: "mysqlclient",
  nacl: "PyNaCl",
  nmap: "python-nmap",
  oauth2_provider: "django-oauth-toolkit",
  OpenGL: "PyOpenGL",
  OpenSSL: "pyOpenSSL",
  osgeo: "GDAL",
  paho: "paho-mqtt",
  PIL: "Pillow",
  pptx: "python-pptx",
  pylab: "matplotlib",
  pynvml: "nvidia-ml-py",
  pythoncom: "pywin32",
  pythonjsonlogger: "python-json-logger",
  pywintypes: "pywin32",
  pywt: "PyWavelets",
  rest_framework: "djangorestframework",
  rest_framework_simplejwt: "djangorestframework-simplejwt",
  serial: "pyserial",
  skimage: "scikit-image",
  sklearn: "scikit-learn",
  skopt: "scikit-optimize",
  slugify: "python-slugify",
  snappy: "python-snappy",
  socketio: "python-socketio",
  socks: "PySocks",
  speech_recognition: "SpeechRecognition",
  storages: "django-storages",
  tabula: "tabula-py",
  talib: "TA-Lib",
  telegram: "python-telegram-bot",
  umap: "umap-learn",
  usb: "pyusb",
  vlc: "python-vlc",
  websocket: "websocket-client",
  webview: "pywebview",
  whisper: "openai-whisper",
  win32api: "pywin32",
  win32clipboard: "pywin32",
  win32com: "pywin32",
  win32con: "pywin32",
  win32event: "pywin32",
  win32file: "pywin32",
  win32gui: "pywin32",
  win32pipe: "pywin32",
  win32print: "pywin32",
  win32process: "pywin32",
  win32security: "pywin32",
  win32service: "pywin32",
  win32serviceutil: "pywin32",
  wx: "wxPython",
  xdist: "pytest-xdist",
  Xlib: "python-xlib",
  yaml: "PyYAML",
  z3: "z3-solver",
  zmq: "pyzmq",
};

/** `sys.stdlib_module_names` of Python 3.14, and modules removed since 3.11. */
const STDLIB = new Set(
  `abc aifc annotationlib antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb
  binascii bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections
  colorsys compileall compression concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes
  curses dataclasses datetime dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno
  faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext
  glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress
  itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap
  modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator
  optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath
  pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline
  reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd smtplib
  sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string
  stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios
  textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle
  turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg
  winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo`.split(/\s+/),
);

/**
 * The PyPI project to install for the dotted `module`; `null` for the standard library, and
 * where the project can't be told.
 */
export function packageFor(module: string): string | null {
  const parts = module.split(".");
  const top = parts[0]!;
  if (STDLIB.has(top) || top.startsWith("_")) return null;
  for (let length = parts.length; length > 0; length--) {
    const distribution = DISTRIBUTIONS[parts.slice(0, length).join(".")];
    if (distribution !== undefined) return distribution;
  }
  return top;
}

/**
 * Whether the top-level package of `module` is the project's own: in the project, one of its
 * content roots or an attached dependency project, or — where navigation roots don't reach —
 * next to the file or in the project's `src/`. A missing path is `null`; other IPC failures are
 * rethrown so a failed check isn't cached as an answer.
 */
async function isProjectModule(module: string, path: string, root: string): Promise<boolean> {
  const top = module.split(".")[0]!;
  let failed = false;
  let failure: unknown = null;
  const resolved = await call(commands.navResolveModule(top, path)).catch((e: unknown) => {
    if (isErrorKind(e, "notFound")) return null;
    failed = true;
    failure = e;
    return null;
  });
  if (resolved) return true;
  const dir = dirname(path);
  const src = `${root}/src`;
  // `navResolveModule` covers `.py`, `.pyi`, `__init__.py` and `__init__.pyi` in the navigation
  // roots but not namespace folders, and navigation roots don't include the file's folder or a
  // `src/` layout.
  const candidates: string[] = [];
  const files = (folder: string) => [`${folder}/${top}.py`, `${folder}/${top}`, `${folder}/${top}.pyi`];
  if (dir !== root) candidates.push(...files(dir));
  candidates.push(`${root}/${top}`);
  if (src !== dir) candidates.push(...files(src));
  // One round of checks, as the navigation lookup was: they are only for layouts it doesn't search.
  const kinds = await Promise.all(
    candidates.map((p) =>
      call(commands.fsEntryKind(p)).catch((e: unknown) => {
        // `invalidInput` is a path below a file (NotADirectory): nothing is there.
        if (isErrorKind(e, "notFound") || isErrorKind(e, "invalidInput")) return null;
        failed = true;
        failure ??= e;
        return null;
      }),
    ),
  );
  if (kinds.some(Boolean)) return true;
  if (failed) throw failure;
  return false;
}

/** By module, the package each unresolved import of the document can be fixed by installing. */
const setInstallable = StateEffect.define<ReadonlyMap<string, string>>();
const installableField = StateField.define<ReadonlyMap<string, string>>({
  create: () => new Map(),
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setInstallable)) return effect.value;
    return value;
  },
});

/** The unresolved imports of `view` overlapping `from..to`, with their modules. */
function missingImports(view: EditorView, from = 0, to = view.state.doc.length) {
  const out: { from: number; to: number; module: string }[] = [];
  forEachDiagnostic(view.state, (d, start, end) => {
    if (end < from || start > to) return;
    const problem = (d as EditorDiagnostic).problem;
    const module = missingModule(problem?.code, view.state.sliceDoc(start, end), d.message);
    if (module) out.push({ from: start, to: end, module });
  });
  return out;
}

const installing = new Set<string>();

/** Installs `pkg` for the interpreter of the file at `path`, as a background task. */
export async function installMissingPackage(path: string, pkg: string): Promise<void> {
  if (installing.has(pkg)) return;
  installing.add(pkg);
  const id = `python-install-package:${pkg}`;
  const title = tx`Installing package ${pkg}`;
  try {
    await queueTask("python-install-package", { id, title }, async () => {
      const request = nextRequestId();
      const cancel = () => void commands.cancelRequest(request);
      const progress = (message: string | null) =>
        upsertTask({ id, title, message, fraction: null, done: false, cancel });
      progress(null);
      const channel = new Channel<string>();
      channel.onmessage = (line) => line.trim() && progress(line.trim());
      try {
        await call(commands.sdkPythonAddPackage(path, pkg, request, channel));
      } finally {
        upsertTask({ id, title, message: null, fraction: 1, done: true });
      }
    });
    if (getAction("libraries.reload")) void executeAction("libraries.reload");
    notifications().notify({ level: "info", title: tx`Package ${pkg} installed` });
  } catch (e) {
    if (!isCancelled(e))
      notifications().notify({
        level: "error",
        title: tx`Cannot install package ${pkg}`,
        body: e instanceof Error ? e.message : String(e),
      });
  } finally {
    installing.delete(pkg);
  }
}

function fixes(doc: EditorDocContext) {
  return (view: EditorView, from: number, to: number): ContributedIntention[] => {
    const installable = view.state.field(installableField, false);
    if (!installable?.size) return [];
    const packages = new Set(missingImports(view, from, to).flatMap(({ module }) => installable.get(module) ?? []));
    return [...packages].map((pkg) => ({
      id: `python.installPackage:${pkg}`,
      label: tx`Install package ${pkg}`,
      quickFix: true,
      emphasis: true,
      run: () => void installMissingPackage(doc.path, pkg),
    }));
  };
}

/**
 * How long a module check is reused when no file-system or root change event says it is stale:
 * invalidation is event-driven, and this is only a backstop for changes no event reported
 * (watchers can miss events).
 */
export const MODULE_CHECK_BACKSTOP_MS = 60_000;

/** Finds which unresolved imports name an installable package each time the diagnostics change. */
const checker = (doc: EditorDocContext) =>
  ViewPlugin.fromClass(
    class {
      private seq = 0;
      private root: string | undefined;
      /** By project root, document and top-level module, the in-flight or settled check. */
      private readonly modules = new Map<string, { at: number; result: Promise<boolean> }>();
      private readonly unsubscribes: (() => void)[];
      constructor(private readonly view: EditorView) {
        this.unsubscribes = [
          onIdeEvent("fsChanged", (e) => {
            if (e.ignoreRules?.length) this.invalidate();
            else if (e.created.length || e.removed.length) this.invalidateNamed([...e.created, ...e.removed]);
          }),
          onIdeEvent("projectRootsChanged", () => this.invalidate()),
          onIdeEvent("excludedDirsChanged", () => this.invalidate()),
          useProject.subscribe((s, prev) => {
            if (
              s.project?.root !== prev.project?.root ||
              s.settings?.projectStructure !== prev.settings?.projectStructure
            )
              this.invalidate();
          }),
        ];
      }
      destroy() {
        this.seq++;
        this.unsubscribes.forEach((off) => off());
        this.modules.clear();
      }
      update(u: ViewUpdate) {
        if (u.transactions.some((tr) => tr.effects.some((e) => e.is(setDiagnosticsEffect)))) void this.check();
      }
      /** Clears cached checks and refreshes the installable packages for the current diagnostics. */
      private invalidate() {
        this.modules.clear();
        void this.check();
      }
      /**
       * Drops the cached checks whose top-level module a created or removed path names (`x`,
       * `x.py` or `x.pyi` as one of its segments) and refreshes only when one was dropped: any
       * other path leaves the answer for every cached module unchanged.
       */
      private invalidateNamed(paths: readonly string[]) {
        const names = new Set<string>();
        for (const path of paths)
          for (const segment of path.split(/[\\/]/)) {
            names.add(segment);
            const dot = segment.lastIndexOf(".");
            const extension = dot < 0 ? "" : segment.slice(dot);
            if (extension === ".py" || extension === ".pyi") names.add(segment.slice(0, dot));
          }
        let dropped = false;
        for (const key of this.modules.keys()) {
          if (!names.has(key.slice(key.lastIndexOf("\0") + 1))) continue;
          this.modules.delete(key);
          dropped = true;
        }
        if (dropped) void this.check();
      }
      private projectModule(module: string, root: string): Promise<boolean> {
        const top = module.split(".")[0]!;
        const key = `${root}\0${doc.path}\0${top}`;
        const now = Date.now();
        const cached = this.modules.get(key);
        if (cached && now - cached.at < MODULE_CHECK_BACKSTOP_MS) return cached.result;
        const result = isProjectModule(top, doc.path, root);
        const entry = { at: now, result };
        this.modules.set(key, entry);
        void result.catch(() => {
          // A failed check is retried on the next update rather than cached.
          if (this.modules.get(key) === entry) this.modules.delete(key);
        });
        return result;
      }
      private async check() {
        const seq = ++this.seq;
        const root = useProject.getState().project?.root;
        if (root !== this.root) {
          this.root = root;
          this.modules.clear();
        }
        // A run target's interpreter (Docker, WSL) is the image's: the IDE doesn't install into it.
        const interpreter = useProject.getState().settings?.languages?.python?.interpreter ?? "";
        const modules = [...new Set(missingImports(this.view).map((m) => m.module))];
        const installable = new Map<string, string>();
        if (root && !interpreter.trim().startsWith("target:")) {
          try {
            await Promise.all(
              modules.map(async (module) => {
                const pkg = packageFor(module);
                if (pkg && !(await this.projectModule(module, root))) installable.set(module, pkg);
              }),
            );
          } catch {
            // A failed module check is evicted from the cache and retried on the next update.
            return;
          }
        }
        if (seq !== this.seq) return;
        const current = this.view.state.field(installableField, false);
        if (!current) return;
        const same = current.size === installable.size && [...installable].every(([m, p]) => current.get(m) === p);
        if (same) return;
        this.view.dispatch({ effects: [setInstallable.of(installable), intentionsChanged.of(null)] });
      }
    },
  );

export function missingImportFixes(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly || doc.language !== "python") return [];
  const provide = fixes(doc);
  return [
    installableField,
    checker(doc),
    intentionProviders.of((view) => {
      const selection = view.state.selection.main;
      return provide(view, selection.from, selection.to);
    }),
    quickFixProviders.of(provide),
  ];
}
