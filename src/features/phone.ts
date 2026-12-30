/**
 * The phone's features: its fixed pages start at once (synchronously, as the
 * phone shell mounts them) and the rest start when the user first reaches for
 * them. The desktop workbench imports this module only in phone mode.
 */
import { activate as editor } from "@/editor/core";
import { activate as editorLsp } from "@/editor/lsp";
import { holdRegistrations } from "@/platform/registryStore";
import { activate as mcp } from "./mcp";
import { activate as projectTrust } from "./project-trust";
import { activate as app } from "./app";
import { activate as whatsNew } from "./whats-new";
import { activate as welcome } from "./welcome";
import { activate as projectTree } from "./project-tree";
import { activate as search } from "./search";
import { activate as dependencies } from "./dependencies";
import { activate as codeInsight } from "./code-insight";
import { activate as vcs } from "./vcs";
import { activate as terminal } from "./terminal";
import { activate as run } from "./run";
import { activate as dotnet } from "./dotnet";
import { activate as unity } from "./unity";
import { activate as runAnything } from "./run-anything";
import { activate as macros } from "./macros";
import { activate as debuggerFeature } from "./debugger";
import { activate as coverage } from "./coverage";
import { activate as colorPreview } from "./color-preview";
import { activate as profiler } from "./profiler";
import { activate as logcat } from "./logcat";
import { activate as androidPreview } from "./android-preview";
import { activate as buildTools } from "./build-tools";
import { activate as build } from "./build";
import { activate as templates } from "./templates";
import { activate as todo } from "./todo";
import { activate as settings } from "./settings";
import { deferredSettingsPages } from "./deferredSettingsPages";
import { activate as perf } from "./perf";
import { activate as plugins } from "./plugins";
import { activate as tools } from "./tools";
import { activate as scratch } from "./scratch";
import { activate as libraries } from "./libraries";
import { activate as viewers } from "./viewers";
import { activate as notebook } from "./notebook";
import { activate as plots } from "./plots";
import { activate as pythonConsole } from "./python-console";
import { activate as django } from "./django";
import { activate as jinja } from "./jinja";
import { activate as editorconfig } from "./editorconfig";
import { activate as pythonPackages } from "./python-packages";
import { activate as web } from "./web";
import { activate as analysis } from "./analysis";
import { activate as services } from "./services";
import { activate as github } from "./github";
import { activate as httpClient } from "./http-client";
import { activate as cucumber } from "./cucumber";
import { activate as pytest } from "./pytest";
import { activate as rails } from "./rails";
import { activate as aspnet } from "./aspnet";
import { activate as thymeleaf } from "./thymeleaf";
import { activate as jni } from "./jni";
import { activate as xmlJava } from "./xml-java";
import { activate as database } from "./database";
import { activate as graphql } from "./graphql";
import { activate as deployment } from "./deployment";
import { activate as agents } from "./agents";
import { activate as vim } from "./vim";
import { activate as ssh } from "./ssh";
import { activate as lspMessages } from "./lsp-messages";
import { activate as mobilePairing } from "./mobile-pairing";
import { activate as remoteDev } from "./remote-dev";

type Activate = () => void | (() => void);

const STARTUP: Array<[string, Activate]> = [
  ["project-trust", projectTrust],
  ["editor", editor],
  ["editor-lsp", editorLsp],
  ["viewers", viewers],
  ["app", app],
  ["welcome", welcome],
  ["search", search],
  ["vcs", vcs],
  ["settings", settings],
  ...deferredSettingsPages,
  ["database", database],
  ["agents", agents],
];

const OTHERS: Array<[string, Activate]> = [
  ["mcp", mcp],
  ["whats-new", whatsNew],
  ["project-tree", projectTree],
  ["code-insight", codeInsight],
  ["dependencies", dependencies],
  ["terminal", terminal],
  ["run", run],
  ["dotnet", dotnet],
  ["unity", unity],
  ["run-anything", runAnything],
  ["macros", macros],
  ["debugger", debuggerFeature],
  ["coverage", coverage],
  ["color-preview", colorPreview],
  ["profiler", profiler],
  ["logcat", logcat],
  ["android-preview", androidPreview],
  ["build-tools", buildTools],
  ["build", build],
  ["templates", templates],
  ["todo", todo],
  ["perf", perf],
  ["plugins", plugins],
  ["tools", tools],
  ["scratch", scratch],
  ["libraries", libraries],
  ["notebook", notebook],
  ["plots", plots],
  ["python-console", pythonConsole],
  ["django", django],
  ["jinja", jinja],
  ["editorconfig", editorconfig],
  ["python-packages", pythonPackages],
  ["web", web],
  ["analysis", analysis],
  ["services", services],
  ["github", github],
  ["http-client", httpClient],
  ["cucumber", cucumber],
  ["pytest", pytest],
  ["rails", rails],
  ["aspnet", aspnet],
  ["thymeleaf", thymeleaf],
  ["jni", jni],
  ["xml-java", xmlJava],
  ["graphql", graphql],
  ["deployment", deployment],
  ["vim", vim],
  ["ssh", ssh],
  ["lsp-messages", lspMessages],
  ["remote-dev", remoteDev],
  ["mobile-pairing", mobilePairing],
];

/** Features of the tool windows people pin to the phone's bar, so a pinned one starts alone. */
const TOOL_WINDOW_FEATURE: Readonly<Record<string, string>> = {
  project: "project-tree",
  terminal: "terminal",
  run: "run",
  debug: "debugger",
  services: "services",
  problems: "code-insight",
  usages: "code-insight",
  hierarchy: "code-insight",
  todo: "todo",
  build: "build",
  coverage: "coverage",
  find: "search",
  structure: "search",
  bookmarks: "search",
  notifications: "app",
  commit: "vcs",
  git: "vcs",
};

/**
 * The phone's features: the fixed pages' now. `start(toolWindow)` starts the feature of that
 * tool window, or every other one when it is not known (More lists them all).
 */
export function activatePhoneFeatures(): { dispose: () => void; start: (toolWindow?: string) => void } {
  const started = new Set<string>();
  const disposers: Array<() => void> = [];
  const start = (list: Array<[string, Activate]>) => {
    const release = holdRegistrations();
    try {
      for (const [name, activate] of list) {
        if (started.has(name)) continue;
        started.add(name);
        try {
          const d = activate();
          if (d) disposers.push(d);
        } catch (e) {
          console.error(`feature of ${name} failed to activate`, e);
        }
      }
    } finally {
      release();
    }
  };
  start(STARTUP);
  return {
    dispose: () => disposers.reverse().forEach((d) => d()),
    start: (toolWindow) => {
      const feature = toolWindow && TOOL_WINDOW_FEATURE[toolWindow];
      start(feature ? OTHERS.filter(([name]) => name === feature) : OTHERS);
    },
  };
}
