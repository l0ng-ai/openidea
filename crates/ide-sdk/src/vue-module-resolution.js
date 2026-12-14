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
    // Specifiers TypeScript never resolves on its own that could still name an SFC: without a
    // known extension, relative (`./ChildButton`, `./ChildButton/`) or mapped by `paths`
    // (`@/views/ChildButton`, as webpack and Vite resolve it with `.vue` in their extensions).
    const withVueExtension = (moduleName) => {
      const base = moduleName.replace(/\/+$/, "");
      if (!base || base.endsWith(VUE) || /\.[cm]?[jt]sx?$/.test(base) || /\.json$/.test(base)) {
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
    // The SFC's service script is TypeScript when it says `<script lang="ts">`, else JavaScript.
    const scriptExtension = (vueFileName) => {
      const head = readFile(vueFileName)?.slice(0, 4096) ?? "";
      return /<script\b[^>]*\blang\s*=\s*["']tsx?["']/i.test(head) ? ".ts" : ".js";
    };
    const resolveVue = (moduleName, containingFile, options, redirectedReference, resolutionMode) => {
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
          { ...options, allowArbitraryExtensions: true },
          moduleResolutionHost,
          undefined,
          redirectedReference,
          resolutionMode,
        );
        const resolved = result.resolvedModule;
        if (!resolved || !resolved.resolvedFileName.endsWith(DECLARATION)) {
          continue;
        }
        const vueFileName = resolved.resolvedFileName.slice(0, -DECLARATION.length) + VUE;
        resolved.resolvedFileName = vueFileName;
        resolved.extension = scriptExtension(vueFileName);
        return resolved;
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
        return moduleLiterals.map((literal, i) => {
          if (results[i]?.resolvedModule) {
            return results[i];
          }
          const mode = ts.getModeForUsageLocation?.(containingSourceFile, literal, options);
          const resolved = resolveVue(literal.text, containingFile, options, redirectedReference, mode);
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
        return moduleNames.map(
          (moduleName, i) => results[i] ?? resolveVue(moduleName, containingFile, options, redirectedReference, mode),
        );
      };
    }
    return info.languageService;
  },
});
