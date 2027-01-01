import { describe, expect, it } from "vitest";
import { usePlatform } from "./platformInfo";
import { DEFAULT_WORKFLOW, validateVcs, validateWorkflow } from "./workflowSettings";

describe("validateWorkflow", () => {
  it("preserves the external link switch independently of the built-in server port", () => {
    expect(validateWorkflow({ debugger: { builtInServerPort: 63343 } }).debugger.allowExternalLinks).toBe(true);
    expect(validateWorkflow({ debugger: { allowExternalLinks: false } }).debugger).toMatchObject({
      allowExternalLinks: false,
      builtInServerPort: 63342,
    });
  });

  it("defaults the bell volume for old settings and bounds it to whole percentages", () => {
    const terminal = (bellVolume?: unknown) => validateWorkflow({ terminal: { bellVolume } }).terminal;
    expect(terminal()).toMatchObject({ audibleBell: true, bellVolume: 50 });
    expect(terminal(Number.NaN).bellVolume).toBe(50);
    expect(terminal(-1).bellVolume).toBe(0);
    expect(terminal(55.6).bellVolume).toBe(56);
    expect(terminal(101).bellVolume).toBe(100);
  });

  it("keeps Rearrange code on save off unless switched on", () => {
    expect(validateWorkflow({}).actionsOnSave).toEqual({ optimizeImports: false, rearrange: false, cleanup: false });
    expect(validateWorkflow({ actionsOnSave: { rearrange: true } }).actionsOnSave.rearrange).toBe(true);
    expect(validateWorkflow({ actionsOnSave: { rearrange: "yes" } }).actionsOnSave.rearrange).toBe(false);
  });

  it("keeps Subversion's interactive mode on unless switched off", () => {
    expect(validateVcs({}).svn).toEqual({
      executable: "",
      interactive: true,
      useCustomConfigDir: false,
      configDir: "",
      branchConfigurations: {},
    });
    const svn = {
      executable: "/opt/svn",
      interactive: false,
      useCustomConfigDir: true,
      configDir: "/tmp/svn",
      branchConfigurations: {
        "https://svn.example.com/repos/app": {
          trunkUrl: "https://svn.example.com/repos/app/trunk",
          branchLocations: ["https://svn.example.com/repos/app/branches"],
        },
      },
    };
    expect(validateVcs({ svn }).svn).toEqual(svn);
    expect(validateVcs({ svn: { interactive: "no" } }).svn.interactive).toBe(true);
  });

  it("starts Subversion non-interactive on Windows, where svn would ask on a hidden console", () => {
    const os = usePlatform.getState().os;
    try {
      usePlatform.setState({ os: "windows" });
      expect(validateVcs({}).svn.interactive).toBe(false);
      expect(validateVcs({ svn: { interactive: true } }).svn.interactive).toBe(true);
    } finally {
      usePlatform.setState({ os });
    }
  });

  it("keeps Git enabled unless switched off", () => {
    const enabled = (value: unknown) => validateWorkflow({ vcs: { git: { enabled: value } } }).vcs.git.enabled;
    expect(enabled(undefined)).toBe(true);
    expect(enabled(false)).toBe(false);
    expect(enabled("off")).toBe(true);
  });

  it("defaults applying creation confirmation to external files off", () => {
    const external = (value: unknown) =>
      validateVcs({ confirmation: { applyToExternalFiles: value } }).confirmation.applyToExternalFiles;
    expect(DEFAULT_WORKFLOW.vcs.confirmation.applyToExternalFiles).toBe(false);
    expect(external(undefined)).toBe(false);
    expect(external(true)).toBe(true);
    expect(external("yes")).toBe(false);
  });

  it("recurses into submodules when cloning unless switched off", () => {
    const recurse = (cloneSubmodules: unknown) =>
      validateWorkflow({ vcs: { git: { cloneSubmodules } } }).vcs.git.cloneSubmodules;
    expect(recurse(undefined)).toBe(true);
    expect(recurse(false)).toBe(false);
    expect(recurse("off")).toBe(true);
  });

  it("keeps all four Git fetch tag modes and uses Auto for older projects", () => {
    const mode = (fetchTagsMode: unknown) =>
      validateWorkflow({ vcs: { git: { fetchTagsMode } } }).vcs.git.fetchTagsMode;
    expect(["auto", "sync", "always", "never"].map(mode)).toEqual(["auto", "sync", "always", "never"]);
    expect(mode(undefined)).toBe("auto");
    expect(mode("prune")).toBe("auto");
  });

  it("defaults inline blame off and accepts only boolean values", () => {
    expect(DEFAULT_WORKFLOW.vcs.git.inlineBlame).toBe(false);
    expect(validateWorkflow({ vcs: { git: { inlineBlame: true } } }).vcs.git.inlineBlame).toBe(true);
    expect(validateWorkflow({ vcs: { git: { inlineBlame: "true" } } }).vcs.git.inlineBlame).toBe(false);
  });

  it("keeps the inline blame label clickable unless switched off", () => {
    const clickable = (inlineBlameClickable: unknown) =>
      validateWorkflow({ vcs: { git: { inlineBlameClickable } } }).vcs.git.inlineBlameClickable;
    expect(DEFAULT_WORKFLOW.vcs.git.inlineBlameClickable).toBe(true);
    expect(clickable(false)).toBe(false);
    expect(clickable("no")).toBe(true);
  });

  it("executes branch operations on all repositories unless switched off", () => {
    const sync = (syncBranchOperations: unknown) =>
      validateWorkflow({ vcs: { git: { syncBranchOperations } } }).vcs.git.syncBranchOperations;
    expect(DEFAULT_WORKFLOW.vcs.git.syncBranchOperations).toBe(true);
    expect(sync(false)).toBe(false);
    expect(sync("off")).toBe(true);
  });

  it("shows the branch beside repository roots in the Project view unless switched off", () => {
    const show = (showBranchInProjectView: unknown) =>
      validateWorkflow({ vcs: { git: { showBranchInProjectView } } }).vcs.git.showBranchInProjectView;
    expect(DEFAULT_WORKFLOW.vcs.git.showBranchInProjectView).toBe(true);
    expect(show(undefined)).toBe(true);
    expect(show(false)).toBe(false);
    expect(show("on")).toBe(true);
  });

  it("keeps incoming/outgoing counts and working-tree markers off unless switched on", () => {
    const details = (showSyncDetailsInProjectView: unknown) =>
      validateWorkflow({ vcs: { git: { showSyncDetailsInProjectView } } }).vcs.git.showSyncDetailsInProjectView;
    expect(DEFAULT_WORKFLOW.vcs.git.showSyncDetailsInProjectView).toBe(false);
    expect(details(undefined)).toBe(false);
    expect(details(true)).toBe(true);
    expect(details("yes")).toBe(false);
  });

  it("counts untracked files in the Project view unless switched off", () => {
    const include = (includeUntrackedInProjectView: unknown) =>
      validateWorkflow({ vcs: { git: { includeUntrackedInProjectView } } }).vcs.git.includeUntrackedInProjectView;
    expect(DEFAULT_WORKFLOW.vcs.git.includeUntrackedInProjectView).toBe(true);
    expect(include(undefined)).toBe(true);
    expect(include(false)).toBe(false);
    expect(include("off")).toBe(true);
  });

  it("records the cherry-pick origin unless explicitly turned off", () => {
    const origin = (addCherryPickOrigin: unknown) =>
      validateWorkflow({ vcs: { git: { addCherryPickOrigin } } }).vcs.git.addCherryPickOrigin;
    expect(origin(undefined)).toBe(true);
    expect(origin(false)).toBe(false);
    expect(origin("false")).toBe(true);
  });

  it("skips empty picks by default and accepts the create-empty choice", () => {
    const action = (emptyCherryPick: unknown) =>
      validateWorkflow({ vcs: { git: { emptyCherryPick } } }).vcs.git.emptyCherryPick;
    expect(action(undefined)).toBe("skip");
    expect(action("createEmpty")).toBe("createEmpty");
    expect(action("other")).toBe("skip");
  });

  it("compares stashed files against the working copy unless the parent is selected", () => {
    const target = (stashDiffTarget: unknown) =>
      validateWorkflow({ vcs: { git: { stashDiffTarget } } }).vcs.git.stashDiffTarget;
    expect(target(undefined)).toBe("local");
    expect(target("parent")).toBe("parent");
    expect(target("other")).toBe("local");
  });

  it("shelves automatically saved changes by default and accepts Stash", () => {
    const policy = (saveChangesPolicy: unknown) =>
      validateWorkflow({ vcs: { git: { saveChangesPolicy } } }).vcs.git.saveChangesPolicy;
    expect(policy(undefined)).toBe("shelve");
    expect(policy("stash")).toBe("stash");
    expect(policy("other")).toBe("shelve");
  });

  it("includes commit changes by default unless explicitly switched off", () => {
    const inclusion = (includeChangesByDefault: unknown) =>
      validateWorkflow({ vcs: { commit: { includeChangesByDefault } } }).vcs.commit.includeChangesByDefault;
    expect(inclusion(undefined)).toBe(true);
    expect(inclusion(true)).toBe(true);
    expect(inclusion(false)).toBe(false);
    expect(inclusion("false")).toBe(true);
  });

  it("keeps Ruff safe fixes on commit opt-in and separate from reformatting", () => {
    expect(DEFAULT_WORKFLOW.vcs.commit.fixOnCommit).toBe(false);
    expect(validateWorkflow({ vcs: { commit: { reformat: true } } }).vcs.commit.fixOnCommit).toBe(false);
    expect(validateWorkflow({ vcs: { commit: { fixOnCommit: true } } }).vcs.commit).toMatchObject({
      fixOnCommit: true,
      reformat: false,
      optimizeImports: false,
    });
    expect(validateWorkflow({ vcs: { commit: { fixOnCommit: "true" } } }).vcs.commit.fixOnCommit).toBe(false);
  });

  it("keeps go fix on commit opt-in", () => {
    expect(DEFAULT_WORKFLOW.vcs.commit.goFix).toBe(false);
    expect(validateWorkflow({ vcs: { commit: { goFix: true } } }).vcs.commit).toMatchObject({
      goFix: true,
      fixOnCommit: false,
      reformat: false,
    });
    expect(validateWorkflow({ vcs: { commit: { goFix: "true" } } }).vcs.commit.goFix).toBe(false);
  });

  it("keeps the double-click choice unset until it is made", () => {
    expect(DEFAULT_WORKFLOW.vcs.commit.doubleClickOpensDiff).toBeNull();
    expect(validateWorkflow(undefined).vcs.commit.doubleClickOpensDiff).toBeNull();
    const commit = (doubleClickOpensDiff: unknown) =>
      validateWorkflow({ vcs: { commit: { doubleClickOpensDiff } } }).vcs.commit.doubleClickOpensDiff;
    expect(commit(true)).toBe(true);
    expect(commit(false)).toBe(false);
    expect(commit("yes")).toBeNull();
  });

  it("defaults Build tool window open/focus and rejects unknown values", () => {
    expect(DEFAULT_WORKFLOW.build).toEqual({
      openToolWindow: "onError",
      focusToolWindow: "never",
      xcodeIndexBuild: true,
      javacVmOptions: "",
      javacOptions: "",
    });
    expect(
      validateWorkflow({
        build: {
          openToolWindow: "always",
          focusToolWindow: "always",
          xcodeIndexBuild: false,
          javacVmOptions: "-Xss8m",
          javacOptions: "-g",
        },
      }).build,
    ).toEqual({
      openToolWindow: "always",
      focusToolWindow: "always",
      xcodeIndexBuild: false,
      javacVmOptions: "-Xss8m",
      javacOptions: "-g",
    });
    expect(
      validateWorkflow({ build: { openToolWindow: "sometimes", focusToolWindow: 1, xcodeIndexBuild: "no" } }).build,
    ).toEqual(DEFAULT_WORKFLOW.build);
  });

  it("accepts only positive whole MiB values for the resident javac heap", () => {
    const heap = (javacHeapMb: unknown) => validateWorkflow({ build: { javacHeapMb } }).build.javacHeapMb;
    expect(heap(4096)).toBe(4096);
    for (const value of [undefined, null, 0, -1, 1.5, "4096", "4g", Infinity, 2 ** 32]) {
      expect(heap(value)).toBeUndefined();
    }
  });

  it("defaults debugger hotSwapAfterCompile to ask and validates enum options", () => {
    expect(DEFAULT_WORKFLOW.debugger.hotSwapAfterCompile).toBe("ask");
    expect(validateWorkflow({ debugger: { hotSwapAfterCompile: "always" } }).debugger.hotSwapAfterCompile).toBe(
      "always",
    );
    expect(validateWorkflow({ debugger: { hotSwapAfterCompile: "never" } }).debugger.hotSwapAfterCompile).toBe("never");
    expect(validateWorkflow({ debugger: { hotSwapAfterCompile: "invalid" } }).debugger.hotSwapAfterCompile).toBe("ask");
  });

  it("defaults Python showReturnValues to off and accepts only booleans", () => {
    expect(DEFAULT_WORKFLOW.debugger.python.showReturnValues).toBe(false);
    expect(validateWorkflow({}).debugger.python).toEqual({
      attachSubprocess: true,
      gevent: false,
      showReturnValues: false,
    });
    const show = (showReturnValues: unknown) =>
      validateWorkflow({ debugger: { python: { showReturnValues } } }).debugger.python.showReturnValues;
    expect(show(true)).toBe(true);
    expect(show(false)).toBe(false);
    for (const value of [undefined, null, "true", 1]) expect(show(value)).toBe(false);
  });

  it("defaults debugger builtInServerPort to 63342 and clamps to valid unprivileged ports", () => {
    expect(DEFAULT_WORKFLOW.debugger.builtInServerPort).toBe(63342);
    expect(validateWorkflow({ debugger: { builtInServerPort: 63341 } }).debugger.builtInServerPort).toBe(63341);
    expect(validateWorkflow({ debugger: { builtInServerPort: 80 } }).debugger.builtInServerPort).toBe(1024);
    expect(validateWorkflow({ debugger: { builtInServerPort: 70000 } }).debugger.builtInServerPort).toBe(65535);
  });

  it("defaults C/C++ debugger paths to empty and accepts absolute and relative paths", () => {
    const defaults = { gdbExecutable: "", lldbDapExecutable: "" };
    expect(validateWorkflow({}).debugger.cpp).toEqual(defaults);
    expect(
      validateWorkflow({ debugger: { cpp: { gdbExecutable: 14, lldbDapExecutable: null } } }).debugger.cpp,
    ).toEqual(defaults);
    const cpp = { gdbExecutable: "tools/gdb-16", lldbDapExecutable: "/opt/LLVM Tools/lldb-dap" };
    expect(validateWorkflow({ debugger: { cpp } }).debugger.cpp).toEqual(cpp);
  });

  it("falls back to defaults for missing or malformed values", () => {
    expect(validateWorkflow(undefined)).toEqual(DEFAULT_WORKFLOW);
    const v = validateWorkflow({
      vcs: {
        historyLimit: -5,
        git: { updateMethod: "squash", incomingCheck: "never", incomingCheckInterval: 0, largeFileMb: 0 },
        confirmation: { onPatchCreated: "always" },
        issueNavigation: [{ pattern: "" }, { pattern: "#(\\d+)", link: "x/$1" }],
      },
      console: {
        bufferKb: 1e12,
        foldPatterns: ["a", 3, ""],
        logColors: { enabled: false, error: "#ff0000", warn: 123 },
      },
      terminal: { cursorShape: "bar", env: { A: "1", B: 2 }, tabName: "  " },
      externalTools: [{ name: "Lint", id: "x" }, { name: "" }, { name: "Again", id: "x" }],
    });
    expect(v.vcs.historyLimit).toBe(10);
    expect(v.vcs.git.updateMethod).toBe("merge");
    expect(v.vcs.git.incomingCheck).toBe("never");
    expect(v.vcs.git.incomingCheckInterval).toBe(1);
    expect(v.vcs.git.largeFileMb).toBe(1);
    expect(v.vcs.issueNavigation).toEqual([{ pattern: "#(\\d+)", link: "x/$1" }]);
    expect(v.vcs.commit.nonModal).toBe(true);
    expect(v.vcs.confirmation.onPatchCreated).toBe("ask");
    expect(v.vcs.shelf.removeApplied).toBe(false);
    expect(v.console.bufferKb).toBe(1_048_576);
    expect(v.console.foldPatterns).toEqual(["a"]);
    expect(v.console.logColors).toEqual({
      enabled: false,
      error: "#ff0000",
      warn: "var(--ansi-yellow)",
      info: "var(--ansi-green)",
      debug: "var(--ansi-cyan)",
      trace: "var(--ansi-magenta)",
    });
    expect(v.terminal).toMatchObject({ cursorShape: "bar", env: { A: "1" }, tabName: "" });
    // A typed "Local" is not the default: a remote window would otherwise replace it.
    expect(validateWorkflow({ terminal: { tabName: "Local" } }).terminal.tabName).toBe("Local");
    expect(v.externalTools.map((t) => [t.id, t.name])).toEqual([
      ["x", "Lint"],
      ["x_", "Again"],
    ]);
  });
});
