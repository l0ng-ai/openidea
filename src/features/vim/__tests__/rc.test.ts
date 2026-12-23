import { describe, expect, it } from "vitest";
import { PRESETS } from "@/platform/keymap";
import { exOfRhs, parseVimrc, resolveActionId } from "../rc";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { readSourcedFiles } from "../rcFile";

const RC = `
" OpenIDEA vimrc
set textwidth=100 nopcre
set ideajoin surround
let mapleader = " "
nnoremap <leader>f :action FindInPath<CR>
nmap <silent> gd <Action>(GotoDeclaration)
map <leader>r <Action>(ReformatCode)
imap jk <Esc>
vnoremap < <gv
noremap H ^
xmap <leader>c <Action>(code.commentLine)
let g:mapleader = ","
nmap <leader>w :w<CR>
source ~/.vimrc
nnoremap
Plug 'tpope/vim-surround'
`;

describe("ideavimrc parsing", () => {
  const { commands, ignored } = parseVimrc(RC);

  it("parses set options, keeping only ones the engine supports", () => {
    expect(commands.filter((c) => c.kind === "set")).toEqual([
      { kind: "set", name: "textwidth", value: "100" },
      { kind: "set", name: "pcre", value: false },
    ]);
    expect(ignored.map((i) => i.reason)).toEqual(
      expect.arrayContaining(["option not supported: ideajoin", "option not supported: surround"]),
    );
  });

  it("parses set with Vim's =, +=, -= and ^= forms", () => {
    expect(parseVimrc("set clipboard=unnamedplus").commands).toEqual([
      { kind: "set", name: "clipboard", value: "unnamedplus" },
    ]);
    expect(parseVimrc("set clipboard+=unnamed cb^=unnamedplus tw-=10").commands).toEqual([
      { kind: "set", name: "clipboard", value: "unnamed", op: "+=" },
      { kind: "set", name: "cb", value: "unnamedplus", op: "^=" },
      { kind: "set", name: "tw", value: "10", op: "-=" },
    ]);
    expect(parseVimrc("set ideajoin+=x").ignored.map((i) => i.reason)).toEqual(["option not supported: ideajoin"]);
  });

  it.each([
    ['set relativenumber " number lines', [{ kind: "set", name: "relativenumber", value: true }]],
    ['set tw=80\t"wrap here, not at 100', [{ kind: "set", name: "tw", value: "80" }]],
    ['set nu " a "quoted" word', [{ kind: "set", name: "nu", value: true }]],
    ["set langmap=Э\",э'", [{ kind: "set", name: "langmap", value: "Э\",э'" }]],
  ])("ends a set line at a comment: %s", (line, commands) => {
    expect(parseVimrc(line)).toEqual({ commands, ignored: [] });
  });

  it("reports a set line that only has a comment", () => {
    expect(parseVimrc('set " number').ignored.map((i) => i.reason)).toEqual(["set without options"]);
  });

  it.each([
    ['let mapleader = "," " comma', ","],
    ['let mapleader = " " " the "space" key', "<Space>"],
    ['let mapleader = "\\<Space>"" no gap', "<Space>"],
    ["let mapleader = ',' \" it's a comma", ","],
    ['let mapleader = "\\" " backslash', "\\"],
    ['let mapleader = "\\"" " quote', '"'],
    ["let mapleader = '\"' \" quote", '"'],
    ['let mapleader = "\\\\" " backslash', "\\"],
  ])("reads the leader before a comment: %s", (line, leader) => {
    expect(parseVimrc(`${line}\nnmap <leader>a b`)).toEqual({
      commands: [{ kind: "map", mode: "normal", noremap: false, lhs: `${leader}a`, rhs: "b" }],
      ignored: [],
    });
  });

  it("does not take text after the leader's value for a comment", () => {
    expect(parseVimrc('let mapleader = "," . "x"').ignored).toHaveLength(1);
  });

  it("keeps a quote on the right-hand side of a mapping, where Vim has no comments", () => {
    expect(parseVimrc('nnoremap Y "+y').commands[0]).toMatchObject({ lhs: "Y", rhs: '"+y' });
    expect(parseVimrc('nnoremap x y " z').commands[0]).toMatchObject({ lhs: "x", rhs: 'y " z' });
  });

  it.each([
    ["nm nma nmap", "normal", false],
    ["vm vma vmap", "visual", false],
    ["xm xma xmap", "visual", false],
    ["im ima imap", "insert", false],
    ["om oma omap", "operatorPending", false],
    ["map", undefined, false],
    ["no nor nore norem norema noremap", undefined, true],
    ["nn nno nnoremap", "normal", true],
    ["vn vno vnoremap", "visual", true],
    ["xn xno xnoremap", "visual", true],
    ["ino inor inoremap", "insert", true],
    ["ono onor onoremap", "operatorPending", true],
  ])("accepts Vim's abbreviations: %s", (words, mode, noremap) => {
    for (const word of words.split(" ")) {
      expect(parseVimrc(`${word} x y`).commands).toEqual([{ kind: "map", mode, noremap, lhs: "x", rhs: "y" }]);
    }
  });

  it.each(["n", "m", "ma", "in", "on", "vne", "norm", "nmapx"])(
    "leaves %s alone: in Vim it is not a map command",
    (word) => {
      expect(parseVimrc(`${word} x y`)).toMatchObject({
        commands: [],
        ignored: [{ reason: `unsupported command: ${word}` }],
      });
    },
  );

  it("parses map variants with modes, noremap and the leader in effect at that line", () => {
    const maps = commands.filter((c) => c.kind !== "set");
    expect(maps).toEqual([
      { kind: "mapEx", mode: "normal", lhs: "<Space>f", ex: "action FindInPath" },
      { kind: "mapEx", mode: "normal", lhs: "gd", ex: "action GotoDeclaration" },
      { kind: "mapEx", mode: undefined, lhs: "<Space>r", ex: "action ReformatCode" },
      { kind: "map", mode: "insert", noremap: false, lhs: "jk", rhs: "<Esc>" },
      { kind: "map", mode: "visual", noremap: true, lhs: "<", rhs: "<gv" },
      { kind: "map", mode: undefined, noremap: true, lhs: "H", rhs: "^" },
      { kind: "mapEx", mode: "visual", lhs: "<Space>c", ex: "action code.commentLine" },
      { kind: "mapEx", mode: "normal", lhs: ",w", ex: "w" },
    ]);
  });

  it.each([
    "nmap <nowait><silent> gd x",
    "nmap <silent>gd x",
    "nmap<silent> gd x",
    "nmap<nowait><silent>gd x",
    "nmap <buffer>  <silent>\tgd x",
    "nmap <special><script><unique> gd x",
    "nmap <Silent> gd x",
  ])("skips flags before the left-hand side, with or without spaces: %s", (line) => {
    expect(parseVimrc(line)).toEqual({
      commands: [{ kind: "map", mode: "normal", noremap: false, lhs: "gd", rhs: "x" }],
      ignored: [],
    });
  });

  it("reads a key right after the command", () => {
    expect(parseVimrc("nmap<F2> x").commands[0]).toMatchObject({ lhs: "<F2>", rhs: "x" });
  });

  it("takes flags only before the left-hand side", () => {
    expect(parseVimrc("inoremap ,s <script>").commands[0]).toMatchObject({ lhs: ",s", rhs: "<script>" });
    expect(parseVimrc("nmap a <silent> x").commands[0]).toMatchObject({ lhs: "a", rhs: "<silent> x" });
    expect(parseVimrc("nmap <silent><leader>a b").commands[0]).toMatchObject({ lhs: "\\a", rhs: "b" });
  });

  it("keeps the spaces inside a right-hand side", () => {
    expect(parseVimrc("nmap  gn \t :s/a  b/c<CR>").commands[0]).toMatchObject({ lhs: "gn", ex: "s/a  b/c" });
  });

  it.each(["nmap <silent>", "nmap <silent> gd", "nmap <nowait><silent>gd", "nmap <expr> j"])(
    "reports a mapping without a right-hand side: %s",
    (line) => {
      expect(parseVimrc(line)).toMatchObject({
        commands: [],
        ignored: [{ reason: "mapping needs a left and right side" }],
      });
    },
  );

  it.each([
    "nnoremap <expr> j v:count ? 'j' : 'gj'",
    "nnoremap <silent><expr> k v:count ? 'k' : 'gk'",
    "nnoremap <Expr><silent>k 'gk'",
  ])("reports an <expr> mapping instead of typing the expression: %s", (line) => {
    expect(parseVimrc(line)).toEqual({
      commands: [],
      ignored: [{ line: 1, text: line, reason: "<expr> mappings are not supported" }],
    });
  });

  it("gives <localleader> its own key, the backslash by default", () => {
    const rc = [
      'let mapleader = ","',
      "nmap <localleader>a b",
      'let g:maplocalleader = "\\<Space>" " space',
      "nmap <LocalLeader>a <leader><localleader>",
    ].join("\n");
    expect(parseVimrc(rc)).toEqual({
      commands: [
        { kind: "map", mode: "normal", noremap: false, lhs: "\\a", rhs: "b" },
        { kind: "map", mode: "normal", noremap: false, lhs: "<Space>a", rhs: ",<Space>" },
      ],
      ignored: [],
    });
  });

  it("canonicalises special-key names in mappings, whatever their case", () => {
    const { commands } = parseVimrc("inoremap jk <esc>\nmap <c-c> <C-C>\nimap <CR> <cr>");
    expect(commands).toEqual([
      { kind: "map", mode: "insert", noremap: true, lhs: "jk", rhs: "<Esc>" },
      { kind: "map", mode: undefined, noremap: false, lhs: "<C-c>", rhs: "<C-C>" },
      { kind: "map", mode: "insert", noremap: false, lhs: "<CR>", rhs: "<CR>" },
    ]);
  });

  it.each([
    ["esc", "<Esc>"],
    ["cr", "<CR>"],
    ["enter", "<CR>"],
    ["return", "<CR>"],
    ["tab", "<Tab>"],
    ["bs", "<BS>"],
    ["backspace", "<BS>"],
    ["space", "<Space>"],
    ["del", "<Del>"],
    ["delete", "<Del>"],
    ["up", "<Up>"],
    ["down", "<Down>"],
    ["left", "<Left>"],
    ["right", "<Right>"],
    ["home", "<Home>"],
    ["end", "<End>"],
    ["pageup", "<PageUp>"],
    ["pagedown", "<PageDown>"],
    ["ins", "<Ins>"],
    ["insert", "<Ins>"],
    ["bar", "|"],
    ["bslash", "\\"],
    ...Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `<F${i + 1}>`]),
  ])("normalizes %s on both sides in any case", (name, canonical) => {
    for (const spelling of [name!, name!.toUpperCase(), name![0]!.toUpperCase() + name!.slice(1)]) {
      expect(parseVimrc(`nmap <${spelling}> <${spelling}>`).commands[0]).toMatchObject({
        lhs: canonical,
        rhs: canonical,
      });
    }
  });

  it.each([
    ["<c-f>", "<C-f>"],
    ["<s-tab>", "<S-Tab>"],
    ["<s-cr>", "<S-CR>"],
    ["<a-x>", "<A-x>"],
    ["<m-x>", "<A-x>"],
    ["<d-x>", "<M-x>"],
    ["<s-c-x>", "<C-S-X>"],
    ["<C-S-x>", "<C-S-X>"],
    ["<s-x>", "X"],
    ["<d-a-c-s-x>", "<C-A-M-S-X>"],
    ["<c-C>", "<C-C>"],
    ["<frob>", "<frob>"],
    ["<c-Frob>", "<c-Frob>"],
    ["<z-esc>", "<z-esc>"],
    ["<constructor>", "<constructor>"],
    ["<toString>", "<toString>"],
    ["<", "<"],
    ["<<esc>", "<<Esc>"],
    ["<c->", "<c->"],
  ])("normalizes modifiers and preserves unknown tokens: %s", (keys, canonical) => {
    expect(parseVimrc(`nmap ${keys} ${keys}`).commands[0]).toMatchObject({ lhs: canonical, rhs: canonical });
  });

  it("keeps escaped less-than separate from following key names", () => {
    expect(parseVimrc("nmap <LT> <Lt>Esc>").commands[0]).toMatchObject({ lhs: "<", rhs: "<lt>Esc>" });
    expect(parseVimrc("nmap <c-f> <pageup><lt>x").commands[0]).toMatchObject({
      lhs: "<C-f>",
      rhs: "<PageUp><lt>x",
    });
  });

  it("expands mixed-case leaders on both sides without replacement-string interpolation", () => {
    expect(parseVimrc('let mapleader="$&"\nnmap <LeAdEr>a <LEADER>b').commands[0]).toMatchObject({
      lhs: "$&a",
      rhs: "$&b",
    });
    expect(parseVimrc('let mapleader="\\<tAb>"\nnmap <LEADER>a <leader>b').commands[0]).toMatchObject({
      lhs: "<Tab>a",
      rhs: "<Tab>b",
    });
  });

  it("normalizes Ex mapping lhs while preserving command and action text", () => {
    expect(parseVimrc("nmap <f1> <Action>(GotoDeclaration)\nnmap <s-tab> :echo <cr>").commands).toEqual([
      { kind: "mapEx", mode: "normal", lhs: "<F1>", ex: "action GotoDeclaration" },
      { kind: "mapEx", mode: "normal", lhs: "<S-Tab>", ex: "echo" },
    ]);
  });

  it.each(["cr", "CR", "enter", "ENTER", "return", "RETURN"])("recognizes Ex terminator <%s>", (enter) => {
    expect(parseVimrc(`nmap <f1> :w<${enter}>`).commands[0]).toEqual({
      kind: "mapEx",
      mode: "normal",
      lhs: "<F1>",
      ex: "w",
    });
  });

  it("reports everything else as ignored, never executed", () => {
    const reasons = ignored.map((i) => `${i.line}:${i.reason}`);
    expect(reasons).toContain("15:cannot read file");
    expect(reasons).toContain("16:mapping needs a left and right side");
    expect(reasons).toContain("17:unsupported command: Plug");
  });

  it("recognises :action and <Action>() right-hand sides", () => {
    expect(exOfRhs("<Action>(GotoDeclaration)")).toBe("action GotoDeclaration");
    expect(exOfRhs(":action ReformatCode<CR>")).toBe("action ReformatCode");
    expect(exOfRhs(":<C-u>action Back<cr>")).toBe("action Back");
    expect(exOfRhs("dd")).toBeNull();
    expect(exOfRhs(":action A<CR>j")).toBeNull();
  });

  it("parses a leader written as \\<Space> and a comma", () => {
    const space = parseVimrc('let mapleader="\\<Space>"\nnmap <Leader>a b');
    expect(space.commands).toEqual([{ kind: "map", mode: "normal", noremap: false, lhs: "<Space>a", rhs: "b" }]);
    const def = parseVimrc("nmap <leader>a b");
    expect(def.commands[0]).toMatchObject({ lhs: "\\a" });
  });
});

describe("line continuation", () => {
  it("joins lines that start with a backslash, skipping comments between them", () => {
    const rc = 'nnoremap <silent>\r\n  \\ gh\r\n  "\\ a comment\r\n\t\\ :action GotoDeclaration<CR>\r\nset nu';
    expect(parseVimrc(rc)).toEqual({
      commands: [
        { kind: "mapEx", mode: "normal", lhs: "gh", ex: "action GotoDeclaration" },
        { kind: "set", name: "nu", value: true },
      ],
      ignored: [],
    });
  });

  it("adds only what follows the backslash", () => {
    expect(parseVimrc("nmap gi abc\n  \\def").commands[0]).toMatchObject({ rhs: "abcdef" });
    expect(parseVimrc("nmap gi abc \n  \\def").commands[0]).toMatchObject({ rhs: "abc def" });
  });

  it("continues a comment, and stops at a blank or an ordinary comment line", () => {
    expect(parseVimrc('" note\n  \\ nmap a b')).toEqual({ commands: [], ignored: [] });
    for (const between of ["", '" note']) {
      expect(parseVimrc(`nmap a x\n${between}\n  \\ y`).commands).toMatchObject([{ lhs: "a", rhs: "x" }]);
    }
  });

  it("reports a joined line at its first line, and later lines at their own", () => {
    expect(parseVimrc("call plug#begin(\n  \\ 'x')\nPlug 'a'").ignored).toEqual([
      { line: 1, text: "call plug#begin( 'x')", reason: "unsupported command: call" },
      { line: 3, text: "Plug 'a'", reason: "unsupported command: Plug" },
    ]);
    expect(parseVimrc("\\ x").ignored).toMatchObject([{ line: 1, text: "\\ x" }]);
  });

  it("applies to source lines", async () => {
    const text = "source\n  \\ ~/.vimrc";
    const sources = await readSourcedFiles(text, async () => "set\n  \\ nu", "/home/me");
    expect(parseVimrc(text, sources)).toEqual({ commands: [{ kind: "set", name: "nu", value: true }], ignored: [] });
  });
});

describe(":action ids", () => {
  it("maps IdeaVim ids to OpenIDEA ids and passes our own ids through", () => {
    expect(resolveActionId("GotoDeclaration")).toBe("navigate.declaration");
    expect(resolveActionId("ReformatCode")).toBe("code.reformat");
    expect(resolveActionId("FindInPath")).toBe("find.inPath");
    expect(resolveActionId("SaveAs")).toBe("file.saveAs");
    expect(resolveActionId("EditorCutLineBackward")).toBe("code.cutLineBackward");
    expect(resolveActionId("Git.Pull")).toBe("vcs.pull");
    expect(resolveActionId("Git.Merge")).toBe("vcs.merge");
    expect(resolveActionId("Git.Rebase")).toBe("vcs.rebase");
    expect(resolveActionId("Git.Fetch")).toBe("vcs.fetch");
    expect(resolveActionId("Git.Stash")).toBe("vcs.stash");
    expect(resolveActionId("Git.Unstash")).toBe("vcs.unstash");
    expect(resolveActionId("Git.ResolveConflicts")).toBe("vcs.resolveConflicts");
    expect(resolveActionId("Git.CreateNewBranch")).toBe("vcs.newBranch");
    expect(resolveActionId("Git.Add")).toBe("vcs.addToVcs");
    expect(resolveActionId("ChangesView.Revert")).toBe("vcs.rollback");
    expect(resolveActionId("MoveEditorToOppositeTabGroup")).toBe("editor.moveToOppositeGroup");
    expect(resolveActionId("OpenEditorInOppositeTabGroup")).toBe("editor.openInOppositeGroup");
    expect(resolveActionId("ManageRecentProjects")).toBe("welcome.recentProjects");
    expect(resolveActionId("RefactoringMenu")).toBe("refactor.thisMenu");
    expect(resolveActionId("code.commentLine")).toBe("code.commentLine");
  });

  it("targets actions that exist", () => {
    const known = new Set([
      ...Object.values(PRESETS).flatMap((k) => Object.keys(k)),
      "console.clearAll",
      "editor.closeAllTabs",
      "code.cutLineBackward",
      "editor.disableStickyLinesForLanguage",
      "editor.moveToOppositeGroup",
      "editor.openInOppositeGroup",
      "editor.unsplit",
      "editor.splitDown",
      "welcome.recentProjects",
      "vcs.update",
      "vcs.pull",
      "vcs.merge",
      "vcs.rebase",
      "vcs.fetch",
      "vcs.stash",
      "vcs.unstash",
      "vcs.resolveConflicts",
      "vcs.copyBranchName",
      "navigate.selectInProjectView",
      "project.copyFileName",
      "project.copyRelativePath",
      "project.copySourceRootPath",
      "view.showBytecode",
      "bookmarks.bookmarkOpenTabs",
      "db.tableColorMappingOff",
      "db.tableColorMappingSequential",
      "db.tableColorMappingDiverging",
      "db.tableColorMappingEachColumn",
      "db.tableColorMappingWholeTable",
      "db.toggleColorBooleanColumns",
    ]);
    const missing = Object.entries(IDEA_ACTIONS).filter(([, id]) => !known.has(id));
    expect(missing).toEqual([]);
  });
});

describe("source", () => {
  it("applies the sourced file in place, sharing the leader", () => {
    const sources = new Map([["~/.vimrc", 'let mapleader = ","\nset textwidth=80\nset hlsearch\nnmap <leader>a b']]);
    const { commands, ignored } = parseVimrc("nmap x y\nsource ~/.vimrc\nnmap <leader>c d", sources);
    expect(commands).toEqual([
      { kind: "map", mode: "normal", noremap: false, lhs: "x", rhs: "y" },
      { kind: "set", name: "textwidth", value: "80" },
      { kind: "map", mode: "normal", noremap: false, lhs: ",a", rhs: "b" },
      { kind: "map", mode: "normal", noremap: false, lhs: ",c", rhs: "d" },
    ]);
    expect(ignored).toEqual([
      { file: "~/.vimrc", line: 3, text: "set hlsearch", reason: "option not supported: hlsearch" },
    ]);
  });

  it("reads a file named before a comment", async () => {
    const text = 'source ~/.vimrc " shared with Vim';
    const sources = await readSourcedFiles(text, async () => "set nu", "/home/me");
    expect([...sources.keys()]).toEqual(["~/.vimrc"]);
    expect(parseVimrc(text, sources)).toEqual({ commands: [{ kind: "set", name: "nu", value: true }], ignored: [] });
  });

  it("reports unreadable files and files that source themselves", () => {
    const sources = new Map([
      ["a", "source b"],
      ["b", "source a"],
      ["gone", null],
    ]);
    expect(parseVimrc("so gone\nsource a", sources).ignored).toEqual([
      { line: 1, text: "so gone", reason: "cannot read file" },
      { file: "b", line: 1, text: "source a", reason: "file sources itself" },
    ]);
  });

  it("reads nested files once, expanding ~ only at the start", async () => {
    const files: Record<string, string> = { "/home/me/.vimrc": "source /etc/extra\nsource ~/.vimrc", "/etc/extra": "" };
    const read = async (path: string) => {
      const text = files[path];
      if (text === undefined) throw new Error("missing");
      return text;
    };
    const sources = await readSourcedFiles("source ~/.vimrc\nsource ~other/x", read, "/home/me");
    expect([...sources]).toEqual([
      ["~/.vimrc", files["/home/me/.vimrc"]],
      ["~other/x", null],
      ["/etc/extra", ""],
    ]);
  });
});
