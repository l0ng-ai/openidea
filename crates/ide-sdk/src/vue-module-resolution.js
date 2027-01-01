"use strict";
// Companion tsserver plugin for `@vue/typescript-plugin`: when TypeScript cannot resolve an
// extension-less import, retry it with the `.vue` extension. The Vue plugin only
// resolves specifiers that already name the `.vue` file (through a faked `.d.vue.ts`
// declaration), so a directory `index.js` re-exporting a sibling `.vue`
// (`import X from './X'`) leaves the component `any`, and with it every `@event="method"`
// handler type in the project's templates. This is the host-side equivalent of VS Code's
// `patch-tsserver.js`, which adds `.vue` to the extensions tsserver tries.
module.exports = ({ typescript }) => ({
  create(info) {
    const ts = typescript;
    const host = info.languageServiceHost;
    if (!host) {
      return info.languageService;
    }
    const VUE = ".vue";
    const DECLARATION = ".d.vue.ts";
    const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
    const NON_VUE_EXT =
      /\.(?:[cm]?[jt]sx?|json|d\.ts|css|scss|sass|less|styl|stylus|pcss|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|eot|otf|mp[34]|webm|wav|ogg|pdf|wasm|ya?ml|toml|xml|html?|md|mdx|txt|graphql|gql)$/i;
    // Specifiers TypeScript never resolves on its own that could still name an SFC: without a
    // known extension, relative (`./ChildButton`, `./ChildButton/`) or mapped by `paths`
    // (`@/views/ChildButton`, as webpack and Vite resolve it with `.vue` in their extensions).
    const withVueExtension = (moduleName) => {
      if (!moduleName || moduleName.includes("?") || SCHEME_PREFIX.test(moduleName)) {
        return undefined;
      }
      const base = moduleName.replace(/\/+$/, "");
      if (!base || base.endsWith(VUE) || NON_VUE_EXT.test(base)) {
        return undefined;
      }
      return base + VUE;
    };
    const fileExists = (fileName) =>
      typeof host.fileExists === "function" ? host.fileExists(fileName) : ts.sys.fileExists(fileName);
    const readFile = (fileName) => {
      try {
        return typeof host.readFile === "function" ? host.readFile(fileName) : ts.sys.readFile(fileName);
      } catch {
        return undefined;
      }
    };
    // With no target or lib, TS 5 gives a jsconfig the ES5 library, without Map
    // and WeakMap. Spreading toRefs() can then make the whole setup() result `any` (#14658).
    // Change only the default library: raising target also changes module resolution.
    const getDefaultLib = host.getDefaultLibFileName?.bind(host);
    if (getDefaultLib) {
      host.getDefaultLibFileName = (options) => {
        const file = getDefaultLib(options);
        if (
          /(?:^|[\\/])jsconfig\.json$/i.test(options?.configFilePath) &&
          options.target === undefined &&
          options.lib === undefined &&
          /(?:^|[\\/])lib\.d\.ts$/.test(file) &&
          host.getScriptFileNames().some((name) => name.endsWith(VUE))
        ) {
          return ts.getDefaultLibFilePath({ target: ts.ScriptTarget.Latest });
        }
        return file;
      };
    }
    // Volar wraps Vue 2.6 options in Vue.extend. In JS, omitted data or computed
    // infer `any`, making the entire instance intersection `any` (#10116).
    // Default these overloads to TS's `unknown` in the resolved package's snapshot.
    const getSnapshot = host.getScriptSnapshot?.bind(host);
    if (getSnapshot) {
      host.getScriptSnapshot = (fileName) => {
        const snapshot = getSnapshot(fileName);
        const suffix = /[\\/]types[\\/]vue\.d\.ts$/.exec(fileName);
        if (!snapshot || !suffix) return snapshot;
        const manifest = readFile(fileName.slice(0, suffix.index) + "/package.json");
        if (!manifest) return snapshot;
        try {
          const pkg = JSON.parse(manifest);
          if (pkg.name !== "vue" || !/^2\.6\.\d+$/.test(pkg.version)) return snapshot;
        } catch {
          return snapshot;
        }
        const source = snapshot.getText(0, snapshot.getLength());
        const text = source
          .replace(
            "extend<Data, Methods, Computed, PropNames extends string = never>",
            "extend<Data = unknown, Methods = unknown, Computed = unknown, PropNames extends string = never>",
          )
          .replace(
            "extend<Data, Methods, Computed, Props>",
            "extend<Data = unknown, Methods = unknown, Computed = unknown, Props = unknown>",
          );
        return text === source ? snapshot : ts.ScriptSnapshot.fromString(text);
      };
    }
    // TypeScript probes `<specifier>.d.vue.ts` for a `.vue` import under
    // `allowArbitraryExtensions`; answer `true` when the `.vue` itself is on disk.
    const moduleResolutionHost = {
      fileExists: (fileName) =>
        fileName.endsWith(DECLARATION)
          ? fileExists(fileName.slice(0, -DECLARATION.length) + VUE)
          : fileExists(fileName),
      readFile,
      directoryExists: host.directoryExists?.bind(host),
      realpath: host.realpath?.bind(host),
      getCurrentDirectory: host.getCurrentDirectory?.bind(host),
      getDirectories: host.getDirectories?.bind(host),
      useCaseSensitiveFileNames:
        typeof host.useCaseSensitiveFileNames === "function"
          ? host.useCaseSensitiveFileNames.bind(host)
          : host.useCaseSensitiveFileNames,
    };
    // Per-projectVersion caches avoid repeated filesystem probes and `readFile` calls when
    // hundreds of files import the same components, while invalidating on any project change.
    let cachedVersion;
    let resolutionCache;
    const scriptExtCache = new Map();
    const syncCaches = () => {
      if (typeof host.getProjectVersion !== "function") {
        scriptExtCache.clear();
        resolutionCache = undefined;
        return;
      }
      const version = host.getProjectVersion();
      if (version === cachedVersion) {
        return;
      }
      cachedVersion = version;
      scriptExtCache.clear();
      if (typeof ts.createModuleResolutionCache === "function") {
        const cwd = typeof host.getCurrentDirectory === "function" ? host.getCurrentDirectory() : "";
        const caseSensitive =
          typeof host.useCaseSensitiveFileNames === "function"
            ? host.useCaseSensitiveFileNames()
            : Boolean(host.useCaseSensitiveFileNames);
        resolutionCache = ts.createModuleResolutionCache(
          cwd,
          (fileName) => (caseSensitive ? fileName : fileName.toLowerCase()),
          undefined,
        );
      } else {
        resolutionCache = undefined;
      }
    };
    const arbitraryOptions = (options) =>
      options?.allowArbitraryExtensions ? options : { ...options, allowArbitraryExtensions: true };
    // The SFC's service script is TypeScript when it says `<script lang="ts">`, else JavaScript.
    const scriptExtension = (vueFileName) => {
      const cached = scriptExtCache.get(vueFileName);
      if (cached) {
        return cached;
      }
      const head = readFile(vueFileName)?.slice(0, 4096) ?? "";
      const ext = /<script\b[^>]*\blang\s*=\s*["']tsx?["']/i.test(head) ? ".ts" : ".js";
      if (cachedVersion !== undefined) {
        scriptExtCache.set(vueFileName, ext);
      }
      return ext;
    };
    const resolveVue = (moduleName, containingFile, resolveOptions, redirectedReference, resolutionMode) => {
      // `withVueExtension` returns the full `<specifier>.vue`; its stem drives the
      // bundler-order probes: the file, then a directory's `<stem>/index.vue`
      // (`import X from "@/components/DetailLayout"` → `DetailLayout/index.vue`).
      const specifier = withVueExtension(moduleName);
      if (!specifier) {
        return undefined;
      }
      const stem = specifier.slice(0, -VUE.length);
      for (const candidate of [specifier, `${stem}/index${VUE}`]) {
        const result = ts.resolveModuleName(
          candidate,
          containingFile,
          resolveOptions,
          moduleResolutionHost,
          resolutionCache,
          redirectedReference,
          resolutionMode,
        );
        const resolved = result.resolvedModule;
        if (!resolved || !resolved.resolvedFileName.endsWith(DECLARATION)) {
          continue;
        }
        const vueFileName = resolved.resolvedFileName.slice(0, -DECLARATION.length) + VUE;
        return {
          ...resolved,
          resolvedFileName: vueFileName,
          extension: scriptExtension(vueFileName),
        };
      }
      return undefined;
    };
    // Loaded after `@vue/typescript-plugin`, so its decorated resolvers run first; the
    // retry only fills what both it and tsserver left unresolved.
    if (typeof host.resolveModuleNameLiterals === "function") {
      const resolveModuleNameLiterals = host.resolveModuleNameLiterals.bind(host);
      host.resolveModuleNameLiterals = (
        moduleLiterals,
        containingFile,
        redirectedReference,
        options,
        containingSourceFile,
        ...rest
      ) => {
        const results = resolveModuleNameLiterals(
          moduleLiterals,
          containingFile,
          redirectedReference,
          options,
          containingSourceFile,
          ...rest,
        );
        let synced = false;
        let resolveOptions;
        return moduleLiterals.map((literal, i) => {
          if (results[i]?.resolvedModule) {
            return results[i];
          }
          if (!synced) {
            syncCaches();
            resolveOptions = arbitraryOptions(options);
            synced = true;
          }
          const mode = ts.getModeForUsageLocation?.(containingSourceFile, literal, options);
          const resolved = resolveVue(literal.text, containingFile, resolveOptions, redirectedReference, mode);
          return resolved ? { resolvedModule: resolved } : results[i];
        });
      };
    }
    if (typeof host.resolveModuleNames === "function") {
      const resolveModuleNames = host.resolveModuleNames.bind(host);
      host.resolveModuleNames = (
        moduleNames,
        containingFile,
        reusedNames,
        redirectedReference,
        options,
        containingSourceFile,
      ) => {
        const results = resolveModuleNames(
          moduleNames,
          containingFile,
          reusedNames,
          redirectedReference,
          options,
          containingSourceFile,
        );
        const mode = containingSourceFile?.impliedNodeFormat;
        let synced = false;
        let resolveOptions;
        return moduleNames.map((moduleName, i) => {
          if (results[i]) {
            return results[i];
          }
          if (!synced) {
            syncCaches();
            resolveOptions = arbitraryOptions(options);
            synced = true;
          }
          return resolveVue(moduleName, containingFile, resolveOptions, redirectedReference, mode);
        });
      };
    }
    return info.languageService;
  },
});
