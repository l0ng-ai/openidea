/// <reference types="vitest/config" />
import { build as viteBuild, defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { asciiSourcePlugin } from "./scripts/ascii-source.ts";
import { linkedSourceMapsPlugin } from "./scripts/linked-source-maps.ts";

/**
 * Splits the icon SVG strings into a small core set used by the first frame and the rest,
 * loaded after start-up. Bundling all ~1300 SVGs into the entry eagerly costs every window
 * parsing ~1.5 MB of scripts before it can paint.
 */
function iconsPlugin(eager: boolean): Plugin {
  const root = fileURLToPath(new URL("./src/ui", import.meta.url));
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file, out);
      else if (entry.name.endsWith(".svg")) out.push(file);
    }
    return out;
  };
  const directories = ["expui", "openidea", "brands"];
  const core = [
    "expui/nodes/",
    "expui/toolwindows/",
    "expui/general/",
    "openidea/nodes/",
    "openidea/toolwindows/",
    "openidea/general/",
    "openidea/projects/",
  ];
  const coreFiles = new Set(["expui/fileTypes/text.svg", "expui/fileTypes/unknown.svg"]);
  return {
    name: "openidea:icons",
    resolveId(id) {
      return id === "virtual:icons-core" || id.startsWith("virtual:icons-rest") ? `\0${id}` : null;
    },
    load(id) {
      const REST = "\0virtual:icons-rest";
      if (id !== "\0virtual:icons-core" && !id.startsWith(REST)) return null;
      // In core mode every icon is synchronous (tests, dev); in production the rest load by folder.
      const inCore = (rel: string) => eager || core.some((prefix) => rel.startsWith(prefix)) || coreFiles.has(rel);
      const all = directories
        .flatMap((directory) => walk(path.join(root, directory)))
        .map((file) => path.relative(root, file).split(path.sep).join("/"));
      const folderOf = (rel: string) => rel.slice(0, rel.lastIndexOf("/"));
      if (id === REST) {
        const folders = [...new Set(all.filter((rel) => !inCore(rel)).map(folderOf))].sort();
        const entries = folders.map(
          (folder) => `${JSON.stringify(folder)}: () => import(${JSON.stringify(`virtual:icons-rest/${folder}`)})`,
        );
        return `export default { ${entries.join(", ")} };`;
      }
      const folder = id.startsWith(`${REST}/`) ? id.slice(REST.length + 1) : null;
      const icons: Record<string, string> = {};
      for (const rel of all) {
        if (folder === null ? inCore(rel) : !inCore(rel) && folderOf(rel) === folder) {
          // Icon renders its own SVG root and already collapses whitespace between elements.
          icons[`./${rel}`] = readFileSync(path.join(root, rel), "utf8")
            .trim()
            .replace(' xmlns="http://www.w3.org/2000/svg"', "")
            .replace(/>\s+</g, "><");
        }
      }
      return `export default ${JSON.stringify(icons)};`;
    },
  };
}

const host = process.env.TAURI_DEV_HOST;
const webServer = process.env.OPENIDEA_WEB_SERVER;

const VIRTUAL_MDX_GUEST = "virtual:mdx-guest-bundle";
const RESOLVED_MDX_GUEST = `\0${VIRTUAL_MDX_GUEST}`;

function mdxGuestBundlePlugin(): Plugin {
  let cachedBundlePromise: Promise<string> | null = null;
  const guestDir = path.resolve(import.meta.dirname, "src/features/viewers/markdown");
  const guestEntry = path.join(guestDir, "mdxGuest.tsx");

  const buildGuestIife = () => {
    if (!cachedBundlePromise) {
      cachedBundlePromise = viteBuild({
        configFile: false,
        mode: "production",
        logLevel: "silent",
        oxc: {
          jsx: {
            runtime: "automatic",
            development: false,
          },
        },
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
        },
        build: {
          write: false,
          target: "safari15.4",
          minify: "oxc",
          sourcemap: false,
          lib: {
            entry: guestEntry,
            name: "__OpenIdeaMdxGuest",
            formats: ["iife"],
            fileName: () => "mdx-guest.js",
          },
        },
      }).then((output) => {
        const roll = Array.isArray(output) ? output[0] : output;
        if (!roll || !("output" in roll)) {
          throw new Error("Failed to bundle mdxGuest.tsx");
        }
        const chunk = roll.output.find((item) => item.type === "chunk");
        if (!chunk) throw new Error("No JS chunk produced for mdxGuest.tsx");
        return `window.__OPENIDEA_MDX_SANDBOX__ = true;\n${chunk.code}`;
      });
    }
    return cachedBundlePromise;
  };

  return {
    name: "openidea:mdx-guest-bundle",
    resolveId(id) {
      if (id === VIRTUAL_MDX_GUEST) return RESOLVED_MDX_GUEST;
      return null;
    },
    handleHotUpdate(ctx) {
      if (ctx.file.startsWith(`${guestDir}${path.sep}`) || ctx.file === guestEntry) {
        cachedBundlePromise = null;
      }
    },
    async load(id) {
      if (id !== RESOLVED_MDX_GUEST) return null;
      const code = await buildGuestIife();
      return `export default ${JSON.stringify(code)};`;
    },
  };
}

export default defineConfig(({ mode }) => ({
  // Relative asset URLs keep both desktop bundles and reverse-proxied web deployments subpath-agnostic.
  base: "./",
  // WebKit needs the phone viewport before it paints the splash or measures the safe areas.
  define: {
    "import.meta.env.VITE_VIEWPORT": JSON.stringify(
      process.env.VITE_OPENIDEA_PHONE
        ? "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover"
        : "width=device-width, initial-scale=1.0",
    ),
  },
  plugins: [
    iconsPlugin(mode !== "production" && mode !== "perf"),
    react(),
    mdxGuestBundlePlugin(),
    asciiSourcePlugin(),
    linkedSourceMapsPlugin(),
  ],
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      // `invoke` with remote-development routing (src/platform/tauriCore.ts).
      {
        find: /^@tauri-apps\/api\/core$/,
        replacement: fileURLToPath(new URL("./src/platform/tauriCore.ts", import.meta.url)),
      },
    ],
  },
  // Tauri: keep Rust errors visible, fixed port, don't watch the backend.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host } : undefined,
    ...(webServer
      ? {
          proxy: {
            "/api": {
              target: webServer,
              ws: true,
            },
          },
        }
      : {}),
    watch: {
      ignored: [
        "**/src-tauri/**",
        "**/crates/**",
        "**/target/**",
        // The packages' sources and builds (not `src/features/plugins`).
        `${fileURLToPath(new URL("./plugins", import.meta.url))}/**`,
      ],
    },
  },
  // The app's own entry only: plugins' web pages (`plugins/**/web-src`) are
  // separate projects with their own dependencies, never part of this bundle.
  optimizeDeps: {
    entries: ["index.html"],
    include: [
      "@tiptap/react",
      "@tiptap/starter-kit",
      "@tiptap/extension-list",
      "@tiptap/extension-table",
      "katex",
      "mermaid",
    ],
  },
  build: {
    target: "safari15.4",
    // Preloading adds a `<link>` for every chunk a dynamic import needs, about 800 while the
    // features start. The files are local, so it saves nothing. Styles still load with their chunk.
    modulePreload: false,
    // No source maps in the shipped bundle: Tauri embeds every file in `dist/`,
    // and the maps added ~17 MB (brotli-compressed) to the app for no runtime benefit.
    sourcemap: false,
  },
  test: {
    pool: "threads",
    // Loaded CI runners occasionally push an unchanged test past the 5 s default (issue #11780).
    testTimeout: 15_000,
    environment: "jsdom",
    globals: false,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "perf/**/*.test.ts", "scripts/**/*.test.ts"],
  },
}));
