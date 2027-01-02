# Writing OpenIDEA plugins

OpenIDEA plugins are sandboxed **WebAssembly components** (wasmtime, component
model, WASI preview 2). A plugin can register commands (they become IDE actions
you can search for and bind to keys), read project files, edit the focused
editor, react to workbench events, run background tasks, show notifications
and status bar items, keep data in its own storage, read and fetch git
repositories, provide completion, quick fixes, navigation and gutter markers,
call web services and run approved programs, show tool windows and custom
editors, and contribute menus, shortcuts, settings, themes, file icon themes
and languages. Plugins that only contribute data (themes, icons, languages,
menus, settings) need no code at all.

> **Preview.** The plugin system ships as a preview. Released API versions only grow: a plugin built for
> `openidea:plugin@1.0` keeps loading in later 1.x IDEs. See _Evolving the
> plugin API_ below.

```
sdk/rust/openidea-plugin/     # the Rust SDK (host API, Plugin trait, mock host)
crates/ide-plugin/tests/fixtures/  # test plugins: hello, jobs, language-toy, misbehave, semantic-tokens, hover, commit, inlay-hints, decorations, syntax-decorations, …
crates/ide-host/src/bin/openidea-plugin/theme-template/  # the theme new themes start from
```

The plugin API is defined in [`wit/`](../wit/) (`openidea:plugin@1.28.0`, world
`plugin`).

## 1. Quick start

The `openidea-plugin` tool scaffolds, builds, checks and links plugins:

```sh
cargo install --locked --git https://github.com/l0ng-ai/openidea ide-host --bin openidea-plugin
# in a checkout of this repository: cargo install --path crates/ide-host --bin openidea-plugin

openidea-plugin new my-plugin                          # Rust command plugin (SDK)
openidea-plugin new my-theme --template theme          # also: icon-theme, language
cd my-plugin
cargo test                                             # logic, against the SDK's mock host
openidea-plugin build                                  # → dist/plugin.wasm, then `check`
openidea-plugin link                                   # load this folder in the IDE
```

Each release also attaches the tool for Linux x64
(`openidea-plugin-linux-x86_64.gz`). A plugin is a project of its own: keep it
in its own repository, and list it in the community marketplace when it is
ready (§8.1).

A Rust plugin made by `new` depends on the SDK of the tool's release, from
this repository's tag (`openidea-plugin = { git = "…", tag = "vX.Y.Z" }`);
change the tag to build against a later API. Inside a checkout of this
repository, or with `--sdk <path to sdk/rust/openidea-plugin>`, it depends on
that SDK by path instead.

`build` runs `cargo build --release --target wasm32-wasip2` (installing the
target through rustup if needed), copies the component to the manifest's
`wasm` path and runs `check`. `check` validates the package exactly as
_Install Plugin from Disk…_ would — manifest, every contribution, the SVG
sanitiser, the component — and that the component imports nothing but the
plugin API and WASI and links against the IDE's: every function it imports
exists with the same signature, and it exports the plugin world. It prints what the user will be asked to grant.

`link` adds the folder to `links.json` in the IDE's plugins directory
(`$OPENIDEA_PLUGINS_DIR`, default `<app-data>/ai.l0ng.openidea/plugins`). Linked
plugins are read from the folder itself, so the edit loop is `build` then
Settings › Plugins › _Reload_. `unlink` and `links` undo and list.

## 2. The package

A plugin is a directory with a `plugin.toml`:

```toml
id = "acme.word-tools"            # [a-z0-9][a-z0-9_-]*, optionally with dotted namespaces
name = "Word Tools"
version = "1.2.0"                 # semver
description = "Counts and transforms words."
authors = ["You <you@example.com>"]
homepage = "https://example.com"  # optional
license = "MIT"                   # optional
change-notes = "1.2.0 — …"        # shown under What's New
categories = ["tools"]            # marketplace categories, see below
icon = "icon.svg"                 # optional, see below
icon-dark = "icon_dark.svg"       # optional
engines.openidea = "^1.0"         # the plugin API this package needs
wasm = "dist/plugin.wasm"         # omit for data-only plugins
activation = ["on-language:markdown"]   # optional, see below

[capabilities]
required = ["project.read", "editor.write"]
optional = ["net:api.example.com"]

[[contributes.commands]]
id = "count"                      # [a-z0-9][a-z0-9._-]*
title = "Word Tools: Count Words"
category = "Word Tools"           # group in Search Everywhere / Keymap
when = "editorFocus"              # optional: same expressions as built-in actions
```

`categories` (up to 3) file the plugin in the marketplace: `languages`,
`themes`, `icon-themes`, `linters` (linters and formatters), `vcs`, `ai`,
`frameworks`, `tools`, `other`. Without them, a plugin contributing themes,
icon themes or languages is filed under those, any other under `other`.
Categories an IDE doesn't know, and any after the first three it knows, are
ignored (`check` warns about both).

`icon` is an SVG of the package shown in Settings › Plugins and the
marketplace; `icon-dark`, if given, replaces it with dark themes. Each is at
most 16 KiB and sanitised like file icons (no scripts, external references or
`foreignObject`); an invalid one fails the package. Without `icon`, the
plugin gets the generic plugin icon. `icon` is new in API 1.2: IDEs before it
refuse the manifest, so a package with one declares `engines.openidea = "^1.2"`
(`check` and installing refuse it otherwise).

`[[screenshots]]` (API 1.26) lists up to five pictures for the plugin page, each
with a `path` (PNG, JPEG or WebP, at most 1 MiB and 4096 pixels a side) and an
`alt` saying what it shows. They are optional, part of the signed package, and
shown before installing from copies the marketplace index publishes.

All paths are relative to the package directory and may not leave it. A
manifest is validated as a whole: if one contribution is invalid, nothing is
installed or loaded. Contribution types the IDE does not know (a newer API) are
skipped with a warning.

Manifests in the 0.1 format (`openidea-api = "0.1"`, `permissions = [...]`)
still load (their permissions become required capabilities; contributions
work), but 0.1 code no longer runs: rebuild it against the 1.0 SDK.

### Contribution points

| Point               | Declaration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Code needed   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `commands`          | `id`, `title`, `category?`, `when?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | to run them   |
| `themes`            | `path` (theme JSON), `editor-scheme?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | no            |
| `iconThemes`        | `id`, `label`, `path` (icon theme JSON, see §5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no            |
| `languages`         | `path` (`languages/<id>.toml` format, see §6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no            |
| `languageServers`   | a `[[language-servers]]` entry plus `languages` (1–64 ids it serves; API 1.24; §6.3) — a server for languages the plugin doesn't define, its `command` runs behind a `process:` grant, appended after the definition's own servers (same-name ones win)                                                                                                                                                                                                                                                                                                                                                                          | no            |
| `runDetectors`      | `id`, `name`, `files`, `command`, `args?`, `test?`, `framework?` (API 1.4; §6.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | no            |
| `runConfigurations` | `files`: marker files for the optional `run-configurations` export (API 1.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | yes           |
| `javaAgents`        | `path` (a jar in the package), `args?`, `vmOptions?`, `jdk?`, `executor?` — a Java agent for Java run configurations, behind `java.agent` (API 1.10; `vmOptions`/`jdk` in 1.14; `executor` in 1.18; _Java agents_)                                                                                                                                                                                                                                                                                                                                                                                                               | no            |
| `devices`           | `id`, `name`, `command`, `args?`, `appliesTo`, `runArgs?`, `env?`, `prepare?` — run devices (emulators, simulators, phones) offered in a title bar chooser for the run configurations `appliesTo` matches (API 1.21; _Run devices_)                                                                                                                                                                                                                                                                                                                                                                                              | no            |
| `skills`            | `path` (`skills/<name>/SKILL.md` in the package) — agent skill folder staged into coding-agent sessions (API 1.15)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | no            |
| `mcpTools`          | `name`, `description`, `inputSchema` (package JSON Schema path), `readOnly`, `destructive` (API 1.4; see _Plugin MCP tools_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | yes           |
| `snippets`          | `language`, `path` (named JSON snippets; API 1.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no            |
| `providers`         | `kinds`, `languages` (editor providers, see _Providers_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | yes           |
| `secrets`           | `name`, `label`, `description?` (see _Network_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | to use them   |
| `secretGroups`      | `name`, `label`, `description?` (API 1.26; see _Secret groups_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | to use them   |
| `menus`             | `menu` (`editor.context`, `projectView.context`, `editorTab.context`, `viewItem.context`, `tools`, `commit.message`; API 1.4: `editor.title`, `mainToolbar`, `problems.context`, `searchResults.context`; API 1.18: `services.context`, `services.toolbar`; API 1.19: `openIn`; API 1.21: `git.branches.popup`, `git.branch.context`, `customEditor.toolbar`; API 1.25: `renderedDoc.context`; API 1.26: `git.log.context`, `changes.context`, `git.log.changes.context`, `maven.context`, `maven.toolbar`, `gradle.context`, `gradle.toolbar`; API 1.28: `markdown.codeBlock`, `database.toolbar`), `view?`, `command`, `when?` | no            |
| `keymaps`           | `command`, `key`, `mac?` (`Ctrl+Alt+C`; a chord: `Meta+K Meta+C`); `key = "Escape"` with a required `when` (API 1.10) runs after the editor's own Escape handling                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no            |
| `statusBar`         | `id`, `text?`, `icon?`, `iconDark?` (API 1.21; at least `text` or `icon` is required), `tooltip?`, `command?`, `align?`, `priority?`, `when?` (API 1.26)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | no            |
| `settings`          | `schema` (JSON file) or `pages` (API 1.3), `title?` — see _Settings_                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | no            |
| `views`             | `id`, `title`, `icon?` (an icon name or a package SVG), `location` (`left`, `right`, `bottom`, `services`), `web?` (_Web views_), `frames?` (API 1.16), `group?`, `when?` (API 1.3)                                                                                                                                                                                                                                                                                                                                                                                                                                              | without `web` |
| `projectViewPanes`  | `id`, `title`, `weight?` (API 1.21, see [Project view panes](#project-view-panes))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | yes           |
| `customEditors`     | `id`, `title`, `patterns` (file names), `priority` (`default`, `option`), `layout?`, `web?`, `frames?`, `binary?` (API 1.16)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | without `web` |
| `editorPanels`      | `id`, `web`, `width` (pixels, 40–400), `when?`, `frames?` (API 1.16) — needs `editor.read` (API 1.9; _Editor panels_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | no            |
| `overlays`          | `id`, `web`, `width`, `height` (pixels, 40–800), `anchor?`, `when?`, `interactive?` — floats over the workbench, never takes the focus (API 1.18; _Overlays_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no            |
| `caretEffects`      | `id`, `web`, `when?` — draw carets in a transparent, sandboxed page per text editor (API 1.26, [Caret effects](#caret-effects))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no            |
| `progressBar`       | `id`, `web`, `width` (40–400 px), `height` (4–32 px), `when?`, `surfaces?` — skins the status-bar task progress indicator (API 1.23; [Progress bar skins](#progress-bar-skins))                                                                                                                                                                                                                                                                                                                                                                                                                                                  | no            |
| `runAnything`       | `prefix`, `title?` — Run Anything lines starting with `prefix`, answered by the `run-anything-provider` export (API 1.18; _Run Anything entries_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no            |
| `dialogs`           | `id`, `title`, `web`, `width` (320–1600), `height` (200–1200) — a modal, resizable dialog opened by `views::reveal(id)` (API 1.18; _Dialogs_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no            |
| `webTabs`           | `id`, `title`, `icon?`, `iconDark?`, `web`, `frames?`, `keepAlive?`, `restorable?`, `review?` — keyed web editor tabs opened via `views.open-web-tab` (API 1.23; _Web tabs_)                                                                                                                                                                                                                                                                                                                                                                                                                                                     | to open them  |
| `runConfigTypes`    | `id`, `label`, `web`, `layout?` (`embedded` / `full`), `height?`, `icon?`, `iconDark?`, `group?`, `command?`, `args?`, `prepareCommand?`, `matchConfigPrefix?`, `defaults?` — a custom Run/Debug Configurations form (`openidea.runConfig`; API 1.20; _Custom run configuration forms_)                                                                                                                                                                                                                                                                                                                                          | no            |
| `cloneSources`      | `id`, `label`, `icon?` (icon name or package SVG), `web` — an entry of the Clone Repository dialog whose page posts the chosen URL (API 1.21; _Clone sources_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | no            |
| `fileIcons`         | `id`, `patterns` (file names), `icon` (SVG), `iconDark?` — whatever icon theme is in use                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | no            |
| `fileTemplates`     | `id`, `name`, `extension`, `path`; API 1.3: `fileName`, `variables = [{ name, prompt }]` — New menu                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | no            |
| `projectGenerators` | `path` (`generators/<id>.toml` format; optional `icon = "<file>.svg"` and `[[remote-fields]]`) — Welcome / File › New Project (API 1.24)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | no            |
| `commitChecks`      | `id`, `title` — a before-commit check in Commit Options (see _Commits_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | yes           |
| `serverCommands`    | `server`, `command`, `run` — a language server's client command run by this plugin's command (API 1.9; see _Commands a server hands to the client_)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `mergeEditor`       | `command`, `when?` — a merge editor the user can choose in Settings › Version Control › Confirmation; resolving a conflict then runs `command` with the file (API 1.26; [Merge editors](#merge-editors-api-126))                                                                                                                                                                                                                                                                                                                                                                                                                 | yes           |
| `urlHandlers`       | `hosts`, `pathPrefixes?`, `command`, `when?` — routes clicks on matching `http:`/`https:` URLs to `command` with the clicked URL instead of launching the browser; returning `"unhandled"` falls back to the browser (API 1.26; [URL handlers](#url-handlers-api-126))                                                                                                                                                                                                                                                                                                                                                           | yes           |

A `viewItem.context` menu needs `view`, the id of one of the plugin's own
views. It adds the commands to the right-click menu of the items in that
view's `tree` or `list`, and each command gets the item's key as its argument.
`when` clauses can use `viewItem` (the key) and `viewItemKind` (the key up to
its first `:`, so `pod` for `pod:default/nginx`; the whole key when it has no
`:`). Only the menu's `when` sees them, not the command's own `when`; a command
whose `when` is false shows greyed out. Other menus refuse `view`, a web view
has no item menu, and no menu opens when no declaration matches the item.
A command run without an argument (its shortcut, Find Action) while one of the
plugin's views has the keyboard focus gets the selected item's key too, when
that item's `viewItem.context` menu offers the command: a shortcut acts on the
selected item like the menu entry. With nothing selected, the focus elsewhere or
the command not in the item's menu, it gets none. The menu is new in API 1.2, so a plugin using it declares
`engines.openidea = "^1.2"`. For example:

```toml
[[contributes.menus]]
menu = "viewItem.context"
view = "pods"
command = "kube.logs"
when = "viewItemKind == pod"
```

A `commit.message` menu puts the command, with the plugin's icon, in the
toolbar above the commit message of the Commit tool window and the Commit
dialog (see _Commits_). It is new in API 1.3 (`engines.openidea = "^1.3"`).

In a context menu (`editor.context`, `projectView.context`, `editorTab.context`,
`viewItem.context`), entries can name a `submenu`: the plugin's entries of that
menu with the same `submenu` are shown under it (`Arthas` ▸ _Watch_ / _Trace_),
in declaration order; a submenu with one visible entry shows it as a plain
entry, and entries without `submenu` stay where they are. The label goes
through the plugin's translations. It is new in API 1.3
(`engines.openidea = "^1.3"`):

```toml
[[contributes.menus]]
menu = "editor.context"
command = "arthas.watch"
submenu = "Arthas"
```

To expand a Tools command into a submenu, list its children in display order.
All commands must belong to the same plugin. Hosts without `toolsSubmenus`
support still run the parent command, which can open a command picker.

```toml
[[contributes.menus]]
menu = "tools"
command = "notes"

[[contributes.toolsSubmenus]]
command = "notes"
commands = ["new-note", "find-note"]
```

Declared contributions are live as soon as the plugin is enabled — commands
show in Find Action, menus and the status bar, shortcuts work, themes and icon
themes can be applied, settings pages are there — **before** any plugin code
is loaded. Menus, shortcuts and status bar items refer to the plugin's
declared commands. A plugin shortcut never takes a keystroke the IDE (or the
user) already uses; the user can rebind it in the keymap editor.

A `when` clause (on commands and menus) can test whether the open project
contains a file or folder: `when = "workspaceContains:.devcontainer/devcontainer.json"`.
The path is exact (no globs) and relative to the project root; in a workspace the
key is true when any of its projects contains the path. It updates when
files change. An IDE that doesn't know the key treats it as
false: the plugin still installs and the key reads as false there.
Plugins can set their own keys, `plugin.<id>.<key>`, with `host::set_context`:
a key set from a command or event applies to that window, one set outside any
applies to every window, and a window's value wins over the global one. Keys are
kept across a window reload and idle reclaim, and dropped when the plugin stops.

### File template names and variables (API 1.3)

With `engines.openidea = "^1.3"`, `fileName` creates an exact single filename
(including dotfiles) without a name prompt. `extension` may be omitted for these
files; it is never appended to `fileName`. Without `fileName`, naming behaves as before.
Declared variables are required text fields shown together in the new-file dialog;
cancelling creates nothing. Names must be unique ASCII identifiers and cannot
replace built-in variables (`NAME`, `PACKAGE`, `END`, etc.). Prompts can be translated
through the plugin's text catalog. Values are inserted literally with `$ENTITY$`
or `${ENTITY}` syntax.

```toml
engines.openidea = "^1.3"

[[contributes.fileTemplates]]
id = "ignore"
name = "Docker ignore"
fileName = ".dockerignore"
path = "templates/dockerignore.txt"
variables = [{ name = "OUTPUT", prompt = "Output folder" }]
```

Plugin templates infer `$PACKAGE$` with the built-in rules for their extension:
Java/Kotlin use source roots, Go uses sibling packages or the directory, and PHP
uses Composer PSR-4 mappings. No `packageStyle` manifest field is needed.

These declarations do not grant the plugin filesystem access: files are created
only when the user invokes a template, through the IDE's normal New File flow.
See `crates/ide-plugin/tests/fixtures/file-templates` for a minimal buildable
plugin covering dotfiles, multiple variables, and Java/Kotlin packages. Build
its component with `plugins/build.sh crates/ide-plugin/tests/fixtures/file-templates`.

### Background associations

`[[contributes.documentIndexers]]` declares file `extensions`, and since API 1.24 file
`filenames` (exact or with `*` / `?`, e.g. `BUILD`, `.bazelrc`), and requires the optional
`document-indexer` export. It publishes cross-file associations (definitions, references,
aliases and gutter markers) in background batches, not on the editing path. See
[Background document indexers](indexing.md).

API 1.3 also uses this graph for Find Usages and Rename on published definitions
and references, alongside language-server results. Name anchors must cover exactly
the name in UTF-16 columns; markers are excluded. Indexed renames always show a
preview and apply as one undoable workspace edit. No new WIT export or capability
is required: the existing `project.read` declaration and trusted-project checks
still apply. Use `engines.openidea = "^1.3"` when relying on this behavior. The
[indexer fixture](../crates/ide-plugin/tests/fixtures/indexer) exercises both flows.

### Depending on other plugins and extension points (API 1.5)

A plugin can need another plugin, and can offer its own extension points for
other plugins to contribute to. Both need `engines.openidea = "^1.5"`.

```toml
[[depends]]
id = "acme.base"          # a plugin id
version = "^1.0"          # optional semver requirement on its version
optional = false          # optional: true starts this plugin without it

[[extension-points]]
id = "acme.base.completions"          # must be "<this plugin's id>.<name>"
description = "Extra completion items"
required = ["label"]                  # fields a contribution must have
fields = { label = "string", detail = "string", weight = "integer" }

# In a plugin that lists acme.base in [[depends]]:
[[contributes."acme.base.completions"]]
label = "ew.customSqlSegment"
```

Field types are `string`, `boolean`, `integer`, `number` and `string-list`. A
contribution is checked when the plugin is installed or starts: a field the
point does not declare, a missing required field or a value of another type
refuses the package, with the plugin and point named. A plugin may only
contribute to points of plugins it lists in `[[depends]]` (and to its own).

**Order and reasons.** The IDE starts plugins after the plugins they need. A
plugin whose required plugin is not installed, is disabled, has a version the
requirement does not accept, cannot run itself, or is part of a dependency
cycle does not start: Settings › Plugins shows it as _Blocked_ with the reason
(`Requires acme.base ^1.0, but version 0.9.0 is installed`) and starts it when
that is resolved. Disabling or uninstalling a plugin blocks the plugins that
need it (the IDE asks before disabling); enabling it brings them back. Updating
or reloading a plugin checks its dependents' contributions again. An optional
dependency never blocks; when present it starts first. A plugin that lists a
plugin as optional and contributes to its points has those contributions
applied when that plugin is installed or enabled later, without a restart.

**Installing from the marketplace.** A plugin installs together with the
required plugins that are missing or too old, and with what those require, from
one install page that lists each plugin with its own permissions. If one of them
cannot be downloaded or installed, none is, and the versions in use before stay.
The plugin's own optional dependencies are offered unchecked. When a required
plugin is not in the marketplace, no version suits every plugin that needs it,
or plugins require each other, the IDE names them and installs nothing.
`openidea-plugin index` writes each package's `[[depends]]` to the index for
this; with an entry that lists none, the plugin installs alone. So does a plugin
installed from disk.

**Reading contributions.** The plugin that declares a point reads what others
contributed with `host::extension_contributions(point)` (see _API 1.5_), and
hears `EventKind::ExtensionsChanged` when that changes. A contribution is data:
a plugin that only contributes needs no code, just a `plugin.toml`. The
[ext-owner fixture](../crates/ide-plugin/tests/fixtures/ext-owner) shows the
declaring side: it declares a point and reads what others contributed.
Contributions of a plugin that is stopped or blocked are withdrawn with it.
Only the declaring plugin can read a point. Contributions arrive in the order their plugins started; unlike
IntelliJ's `order="first|last|before X"` there is no ordering attribute, and the
declaring plugin is told that a point changed, not which contribution.

### Exposing an API to other plugins (API 1.27)

A plugin with code can expose APIs, and another plugin can call them. Both sides declare
them (`^1.26`; making and answering calls needs `^1.27`):

```toml
# acme.orm
[[exports]]
id = "acme.orm.entities"               # must be "<this plugin's id>.<name>"
version = "1.0"                        # the API's own version
description = "Entities of the project and their attributes"
methods = ["list", "describe"]
uses = ["project.read"]                # capabilities it needs to answer a call
risk = "medium"                        # optional: low, medium or high

# In a plugin that calls it:
[[depends]]
id = "acme.orm"
optional = true
apis = { "acme.orm.entities" = "^1.0" }  # API id = semver requirement on its version
```

`uses` may only list capabilities the plugin itself has. The API's risk is the highest
risk among them; `risk` can raise it, and a value below it is refused. A plugin may
only list APIs under the `[[depends]]` entry of the plugin that exposes them.

The plugin that exposes the API implements `ApiProvider`; `openidea-plugin check` refuses
`[[exports]]` without it. Params and answers are JSON:

```rust
impl ApiProvider for Orm {
    fn call_api(
        &mut self,
        project: &Project,
        caller: &str,          // the id of the plugin calling
        api: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error> {
        match (api, method) {
            ("acme.orm.entities", "list") => Ok(self.entities_json(project)?),
            _ => Err(Error::NotFound(format!("{api} {method}"))),
        }
    }
}

register_plugin!(Orm, api);
```

The other plugin calls it for a project:

```rust
let entities = project.call_plugin_api("acme.orm.entities", "list", None)?;
```

- **Permission.** Each called API is a permission of the calling plugin, `plugin:<API id>`,
  required or optional like the dependency. It is not written in `[capabilities]`: `apis` is
  enough, and `[capabilities.reasons]` can explain it. The user sees the API's risk and its
  `description`. They are asked again when an update raises the API's risk or adds to its
  `uses`. For an optional plugin that is not installed yet, they are asked once it is.
- **What the answer may do.** While it answers, the exposing plugin has only the
  capabilities in `uses` that the user granted it; anything else is `Error::Denied`, also through
  a process or connection it opened earlier. This covers the call itself, not work the plugin
  puts off to a later event. To answer with the help of a third plugin's API, list
  `plugin:<API id>` in `uses`; the API is then high-risk.
- **Errors.** `Error::Denied` when the API is not listed under `apis`, not granted, or the
  project is not trusted. `Error::NotFound` when the plugin is missing, disabled or
  stopped, or has no such API, version or method: an optional dependency is handled there.
  An error returned by `call_api` reaches the caller as it is; a crash is `Error::Failed`
  and only stops the plugin that crashed.
- **Limits.** Params up to 1 MiB, answers up to 4 MiB. The call counts in the caller's time
  budget and is cancelled with it. Two plugins that depend on each other, optionally or not,
  can't call each other.

In tests, `MockHost::set_plugin_api(api, method, answer)` answers calls and
`MockHost::plugin_api_calls()` lists those made. The
[plugin-apis fixture](../crates/ide-plugin/tests/fixtures/plugin-apis) shows both sides.

**Checks between plugins.** `openidea-plugin index` sees every package, so it also checks
that they fit together. It looks at the newest version of each plugin, with the newest
version its `[[depends]]` accept, and writes no index when

- plugins require each other, directly or through others;
- a plugin calls an API that the version it would get doesn't expose, or exposes in a
  version `apis` doesn't accept. Raise the major version of a plugin that drops an API.

It only warns when a new major version drops an API that an earlier listed version exposes,
when no listed version of a dependency is accepted, and when plugins that call an API depend
on each other through an optional dependency. A dependency that isn't in the index is not
reported.

### Activation

Code is instantiated lazily: when one of the plugin's commands runs, or when
an event in `activation` fires:

| Event                 | Fires when                                             |
| --------------------- | ------------------------------------------------------ |
| `on-command:<id>`     | the command runs (implied for every command)           |
| `on-language:<id>`    | a file of that language is opened (`*`: any)           |
| `on-file:<glob>`      | a project file matching the glob is opened (`**`)      |
| `on-view:<id>`        | one of the plugin's views is shown                     |
| `on-schedule:<secs>`  | every `secs` seconds (at least 60): `Event::Scheduled` |
| `on-event:<kind>`     | a workbench event of that kind (see _Events_)          |
| `on-startup-finished` | shortly after the workbench is ready (use sparingly)   |

Until then the plugin is listed as _Inactive_ and costs nothing at start-up.
An instance unused for 5 minutes is reclaimed (its `deactivate` runs) and the
plugin is _Inactive_ again until its next event; `on-schedule` activates it
when due but does not keep it alive. Keep nothing in memory you can't rebuild
in `activate`.

### Capabilities

Code can only do what its capabilities allow, and the user approves them when
installing (or when a new version asks for more). Low-risk capabilities are
listed; high-risk ones are called out as equivalent to running code on the
machine. Users can revoke optional capabilities in Settings › Plugins.

| Capability               | Risk   | Unlocks today                                                                                                                                                                                                                          |
| ------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ide.commands`           | high   | Run any IDE action or other plugins' commands as if you chose them, including running programs, committing and pushing. API 1.4; declared own commands are exempt.                                                                     |
| `plugin:<API id>`        | varies | `Project::call_plugin_api` — one API of another plugin (API 1.27). Declared by `apis` in `[[depends]]`, never in `[capabilities]`; see _Exposing an API to other plugins_.                                                             |
| `database.sources`       | medium | API 1.4: manage only the plugin's own project database sources, write their secure credentials and request connection; trusted projects only.                                                                                          |
| `project.read`           | low    | `Project::root`, `read_file`, `read_files`, `read_bytes`, `find_files`, `symbols`, `search_text`, `host::projects`, `publish_diagnostics`, `problems`, editor opening and decorations                                                  |
| `project.write`          | high   | `Project::write_file` — creates and replaces text files inside the open projects, the settings and build scripts a trusted project runs included                                                                                       |
| `fs.read:<path>`         | high   | `host::fs::read_file`, `read_bytes`, `read_range`, `stat`, `read_dir` — files outside the projects, under the grant's directory                                                                                                        |
| `fs.read:setting:<key>`  | high   | API 1.27: `host::fs` reads outside the projects, under the folder of the plugin's `string` setting `<key>`, approved when the user applies the value in Settings                                                                       |
| `fs.write:<path>`        | high   | `host::fs::write_file`, `write_bytes` — files under that path; doesn't imply reading                                                                                                                                                   |
| `editor.read`            | low    | `TextEditor::document`, `selections`, `host::open_editors`                                                                                                                                                                             |
| `editor.write`           | medium | `TextEditor::apply_edits`                                                                                                                                                                                                              |
| `vcs.read`               | low    | `Project::vcs_status`, `vcs_remotes`, `vcs_log`, `vcs_blame`, `vcs_diff` (new reads require trust), `host::pending_commit`, before-commit checks                                                                                       |
| `vcs.write`              | medium | `Project::vcs_fetch`, `vcs_mark_resolved` (trusted projects only), `host::set_commit_message`                                                                                                                                          |
| `build.read`             | low    | API 1.10 (`build_dependencies`), API 1.21 (`sdks`, `artifacts`), API 1.23 (`maven_projects`, `maven_dependencies`): Maven / Gradle dependency graph, installed SDKs/toolchains, and Project Structure artifacts; trusted projects only |
| `project.structure`      | high   | API 1.24 (`Project::set_structure`), API 1.26 (`Project::set_script_libraries`): contribute folders, libraries, module JDKs and dependencies, and `.d.ts` / `.js` libraries, under the user's own; trusted projects only               |
| `build.run`              | high   | API 1.23 (`reload_maven`, `run_maven`): reload Maven projects and run, debug, or save Maven goal configurations through the IDE's Maven runner; trusted projects only                                                                  |
| `storage`                | low    | `host::storage` (64 MiB per plugin, counting UTF-8 bytes of keys and values)                                                                                                                                                           |
| `events`                 | low    | file opened/saved, editor focused, repository changed events                                                                                                                                                                           |
| `events.input`           | medium | `action-performed`, `input-mode-changed` and `input-method-changed` (API 1.25) events                                                                                                                                                  |
| `process:<program>`      | high   | `host::program_state`, `host::approve_program`, `Project::run_process`, language servers, debug adapters, runs                                                                                                                         |
| `lsp:<server>`           | high   | API 1.9: `Project::language_server_request` / `language_server_notify` to that running language server (its name in the language definition); trusted projects only                                                                    |
| `java.agent`             | high   | API 1.10: the `[[contributes.javaAgents]]` jar runs inside the Java applications you start; derived from that declaration, never listed                                                                                                |
| `net:<host>`             | medium | `host::fetch` over HTTPS (also loopback HTTP); `*.example.com` matches subdomains                                                                                                                                                      |
| `net:ask`                | medium | Ask the user at the first request to an HTTPS (or loopback) host that is not declared; one answer per host, revocable; API 1.5                                                                                                         |
| `net.http:<host>`        | medium | Unencrypted HTTP to that host; API 1.4, same wildcard rules as `net:`                                                                                                                                                                  |
| `net:setting:<key>`      | medium | API 1.18: the hosts of the plugin's `string` setting `<key>` (API 1.28: or `array`) over HTTPS (also loopback HTTP), approved when the user applies the value in Settings                                                              |
| `net.http:setting:<key>` | medium | API 1.18: the same setting's hosts over unencrypted HTTP, approved the same way                                                                                                                                                        |
| `ipc:<path>`             | high   | Local Unix sockets or Windows named pipes on the project machine; API 1.4                                                                                                                                                              |
| `secrets`                | medium | `{{secret:<name>}}` in request headers, `host::secret_is_set`, `secret_set`, `secret_delete`                                                                                                                                           |
| `clipboard`              | medium | `host::copy_to_clipboard` and the clipboard API in the plugin's web views                                                                                                                                                              |
| `clipboard.read`         | medium | API 1.11: `host::read_clipboard`, the clipboard's text and image, only in commands and view actions the user ran                                                                                                                       |
| `agents`                 | medium | API 1.18: `host::fork_agent_session`, fork a recorded native agent session into a new task in the project; API 1.21: `host::start_agent_task`, create an unsent task the user reviews and sends; trusted projects only                 |
| `agents.limits`          | low    | API 1.24: `host::agent_usage_limits` and `agent-limits-changed` events, read the latest usage-limit windows reported by configured agents                                                                                              |
| `code.semantics`         | low    | API 1.21: `Project::lsp_definition`, `lsp_type_definition`, `lsp_implementations`, `lsp_references`, `lsp_hover_info`, `lsp_document_symbols`; trusted projects only                                                                   |
| `run.output`             | medium | API 1.21: `run-output` events with the stdout and stderr of runs and debug sessions; trusted projects only                                                                                                                             |
| `run.metrics`            | low    | API 1.28: process ids, names, resident memory, CPU use and thread counts for runs and debug sessions (including attached processes) in trusted projects                                                                                |

`process:` capabilities are also derived from what the contributions start: a
language's `language-servers` and `debugger` commands and a run detector's
`command`. A `[[contributes.javaAgents]]` declaration derives `java.agent` the
same way (see _Java agents_). Those are optional — refusing one keeps the rest of the plugin
working. On grant the program is resolved to an absolute path and its content
hash is recorded; it is checked again right before every start, and a replaced
file is refused until the user approves it again. In a remote project the
server resolves and pins the program on its own machine (see _Remote
projects_).

`fs.read:<path>` grants reading outside the open projects: a directory (its
files, at any depth) or one file. The path is resolved to its real location
before it is compared, so a symlink pointing out of the granted directory is
refused, and a sibling whose name merely starts with the granted one (`/opt/see`
vs `/opt/seeyon`) is not covered. Granting a whole file system (`/`, `C:\`) is
refused when the manifest is read: declare the directories you need. Reads are
capped — text over the limit fails rather than truncating, and files that are
not text have to be read as bytes.

`fs.write:<path>` grants replacing files outside the projects under that path,
creating them when they are not there. A write is separate from a read and does
not imply one. Writes are atomic (a temporary file is renamed over the old one),
keep the file's encoding and BOM (a new file is UTF-8), are capped at 16 MiB,
and are refused while the editor holds unsaved changes for the same file. The
path is resolved as a read's is, so a link inside a granted directory cannot be
used to write outside it. `project.write` does the same inside the open
projects, creating missing directories. It never writes git's own files:
nothing inside a `.git` folder, nor the `.git` file of a linked worktree or
submodule, whichever name or link leads there. Both are new in API 1.3
(`engines.openidea = "^1.3"`).

`host::fs::plugin_dir()` (API 1.3) returns a private directory belonging only to
this plugin, separate from its installed code and key-value storage. Reading and
writing inside it needs no `fs.*` or `project.read` grant, including during
activation or provider calls without an open project. The host creates the
directory owner-only (0700 on Unix, an owner-only inheritable ACL on Windows),
and files written there are owner-only from creation (0600 on Unix). Paths are
checked after symlink resolution: another plugin's directory, adjacent paths,
and links escaping this directory receive no implicit grant. Explicit `fs.*`
grants retain their normal behavior.

Use it for generated editor content or caches larger than `storage`. Files and
the directory survive idle reclaim, plugin reloads, updates, and app restarts;
uninstall removes them. There is no TTL or stop-time deletion. A returned path
works with `host::open_location` and as an argument to an approved process;
normal UI, trust, and process approval rules still apply. Editor saves preserve
the private file's permissions. Filesystem writes keep the usual size limits,
encoding behavior, and protection of unsaved editor changes.

Logging, notifications, status bar items, tasks and run-time contributions
are always available. Calling a gated function without its capability returns
`Error::Denied("<capability>")` — the plugin keeps running and can degrade
(Git Toolbox still shows the branch without `vcs.write`).

## 3. Writing code (Rust SDK)

### API 1.28

A `hover` provider can [show a picture of the project](#hover) below its text:
override `HoverProvider::hover_image` and register `hover_image`.

A `definition` provider can name the ⌘-hover source range (API 1.28). Override
`Providers::definition_origin` and register `definition_origin`. When `origin`
is set, the underline and ⌘-click hit area use that range, and moving the
pointer inside it does not ask the plugin again. Omit the export to keep the
editor's word tokenization. Find Usages and Rename are unchanged.

```rust
fn definition_origin(&mut self, doc: &Document, at: Position) -> DefinitionOrigin {
    DefinitionOrigin { targets: self.definition(doc, at), origin: class_range(doc, at) }
}
register_plugin!(MyPlugin, providers, definition_origin);
```

Plugins can add [settings actions](#settings-actions-api-128) to a single schema
and place buttons beside individual fields on any settings page.

Use `engines.openidea = "^1.28"` for `host::fs::begin_write`. A write session
can copy unchanged byte ranges from the source and append replacement bytes
without sending the whole file through the plugin.

Plugins can implement [MCP tool visibility](../docs/en/plugins/guides/mcp.mdx) with
`McpToolVisibility` and register `mcp, mcp_visibility`. The host refreshes the cached
list on settings changes. Call `host::mcp_tools_changed()` for other runtime changes.

The `markdown.codeBlock` menu (API 1.28) adds action buttons to fenced code blocks
rendered in Markdown Live Preview and Preview Only. The `when` clause sees
`markdownCodeBlockLang` (lowercased primary info-string token), `markdownCodeBlockReadOnly`
and `markdownViewMode` (`"live"` or `"preview"`). The command's argument is JSON text:
`{"path", "language", "info", "text", "startLine", "endLine", "contentRange", "linePrefix", "readOnly", "viewMode"}`.
`startLine` and `endLine` are 0-based inclusive fence lines, and
`contentRange` (`{"start": {"line", "character"}, "end": {"line", "character"}}`) spans from column 0 of
the first body line to column 0 of the closing fence line. Start every line written there
with `linePrefix`, the indentation and `>` markers of the list or quote around the block
(`""` at the top level; `text` doesn't include it), and pass the result to
`editor.apply_edits`. All four are `null` when the block's lines aren't certain. With
`primary = true`, double-clicking the rendered block (in Preview Only, an unzoomed Mermaid
diagram) runs the command; **Edit source** stays available. The menu needs
`editor.read`, as its command gets the block's text.

Set `dismissOnOutsideClick = true` on `[[contributes.dialogs]]` (API 1.28) to let a modal
dialog close when the user clicks outside it in the IDE window without closing when the
application loses focus (unlike `popup = true`). Cannot be combined with `modeless = true`.

`host::language_for_path(path)` (`editor.language-for-path`, API 1.28) resolves the language id
the IDE would assign to a path by file name and extension only: `site.yml` → `yaml`,
`app.service` → `ini`, `Cargo.lock` → `toml`, and plugin-contributed languages are included.
Names match as they do for the editor. It includes the user's File Types associations, never reads the
file or touches the filesystem, and returns `None` for plain text and unknown paths. It needs
no capability and works from providers, commands, activation and background/timer calls. See
_Embedded languages_ for using it to choose an injection's language.

With the `run.metrics` grant, a plugin can [follow resource use](#run-metrics)
in the Run and Debug tool windows.

### API 1.27

**Editor syntax context (API 1.27, `events`).** Subscribe to `editor-context-changed` to observe the focused file's primary insertion point entering code, a comment, a string, an unknown/unparsed region, or a different document language. The SDK delivers `Event::Other { kind, data }`; JSON example: `{"path":"src/main.rs","context":"comment","language":"rust","documentVersion":4}`. The path is relative to the invoking project, and the revision is the visible editor model's change counter, not a saved-file or server version. Do not compare revisions across document opens. A Markdown fence or other embedded language does not change the document language. No text, key, caret position or selection is included. No permissions for executing programs, changing input sources or observing keyboard input are required.

The first editor observer and each new focus lifetime receive an initial snapshot. A subscriber joining an already observed editor receives future transitions; subscribing is not a state query. Same-context movements/edits are silent. Delivery is asynchronous and best-effort: a busy plugin receives the latest pending state, and leaving the editor drops obsolete pending snapshots. This is not a before-input hook and does not block or guarantee delivery before the next keystroke.

### API 1.26

API 1.26.0 is frozen in the 0.1.63 nightly. Use `engines.openidea = "^1.26"` and the
matching SDK. Plugins for 1.25 and earlier keep working.

**Gated status bar items.** `when` on a `[[contributes.statusBar]]` entry hides the
declared item while the clause is false (same expressions as `views.when`, including
`workspaceContains:`), re-evaluated as files and context keys change. Items the code sets
with `set_status_item` are unaffected.

**Secret groups.** `[[contributes.secretGroups]]` (`name`, `label`, `description?`) lets a plugin store
secrets it creates at runtime: `host::secret_set("<group>/<id>", value)`, used in requests as
`{{secret:<group>/<id>}}`. A plugin stores at most 256 secrets, group entries included.

**Incremental problems.** With `events`, subscribe to `problems-changed-paths` (or declare
`on-event:problems-changed-paths`) to receive `Event::ProblemsChangedPaths` with JSON
`{paths, full}`. `paths` are up to 256 deduplicated absolute files whose problems changed
in the invoking window's project; read only those with `host::problems(Some(path))` instead
of re-reading the whole snapshot. `full` is true when the host cannot name the files — a
burst above the bound, a path outside the project, a change without an invoking window, or
an older frontend that only sends `problems-changed` — and the plugin should call
`problems(None)`. The payload-less `problems-changed` remains available: the host advertises
both kinds for a path subscriber, turns a legacy event into a `full` paths event, and turns
a paths payload into a legacy event for legacy subscribers. Queued problems notifications
coalesce (one bounded paths union plus at most one legacy event), and path subscribers are
not dropped by the event queue cap.

[`[[contributes.caretEffects]]`](#caret-effects) lets a package web page draw
the visible carets in each text editor using `openidea.caret.render`.

**File language in binary editors.** `openidea.document.resolveLanguage()` in the page of a
`binary = true` custom editor returns the id of the language the text editor would use for the
open file (`xml`, `plaintext`…): the user's file types and overrides, then the name, then the
start of the first line. Only the head of the file is read. Earlier versions lack the
function, so check for it when the plugin also supports them.

**Typography overrides.** `host::set_font_decorations` (`decorations.set-fonts`,
`project.read`) and `host::set_font_labels` (`decorations.set-label-fonts`, `project.read`)
publish the same editor decorations and inline labels with a `font` override:
`family` (`editor`, `monospace`, `ui`), `size_percent` (50–200, percentages of the editor
font size), `weight` (`normal`, `medium`, `semibold`, `bold`) and `style` (`normal`,
`italic`). Unset dimensions keep the decoration's normal styling; an empty override is
dropped, and a size outside 50–200 rejects the whole call. An item may leave `style` empty
when it carries colors or a font. Set ids, limits and `clear_decorations` are shared with
the other editor decoration functions. See _Decorations_.

Use `host::begin_detached_task("build", "Build")?` (`tasks.begin-detached`)
in a window command to show progress across calls. Store the `Task` in the
plugin, call `report` from a timer or event handler, and drop the handle when
the job finishes. The task stays in its original window. It prevents idle
reclaim, including cleanup of the plugin's child processes, without extending
the time or CPU budget of any call.

Cancel sets `is_cancelled()` and sends the plugin an `Event::Other` with kind
`task-cancelled` and the id as a JSON string. Stop the job and drop the handle.
Cancellation releases the idle pin immediately. Closing the window or stopping
the plugin ends the task. No capability is needed. Up to four detached tasks
may be open per plugin, with distinct ids of 1–128 bytes.

[`host::pick_search`](#searching-beyond-a-fixed-list-api-126) keeps one native
picker open while the plugin looks up additional pages of candidates.

`WebSocket::send_text` (`net.websocket.send-text`) sends an RFC 6455 text frame,
for servers that reject binary frames; `send` still sends binary frames.

`host::appearance()` (`ui.appearance`) returns `Appearance::Light` or
`Appearance::Dark`: the active theme's appearance, the same value HTML views get
in `data-theme`. No capability; a plugin declaring an older API gets `Light`.

[`Project::set_script_libraries`](#script-libraries-api-126) gives JavaScript and
TypeScript code declarations from outside the project.

Before starting a blocking operation, `host::call_budget()` gives a snapshot
of the time left in the current call. `answer_ms` already accounts for time
spent in the queue. It is `None` when the caller waits for completion. A soft
deadline can expire while the plugin is still running. `interrupt_ms` includes
any time added by prompts or task reports, up to the caller's hard deadline.
Both values round down to whole milliseconds and stop at zero.

For example, before an IPC read, reserve time to return the result and skip
the read if the wait would be zero:

```rust
let budget = host::call_budget();
let answer = budget.answer_ms.unwrap_or(budget.interrupt_ms);
let wait_ms = answer.min(budget.interrupt_ms).saturating_sub(2);
```

Use `MockHost::set_call_budget(answer_ms, interrupt_ms)` to test this decision
without sleeping.

A [web tab can embed a native change review](#native-review-in-a-web-tab)
with `review = true`. Existing tabs and tool windows keep their current behavior.

`[[contributes.mergeEditor]]` offers the plugin's merge editor in Settings ›
Version Control › Confirmation › Merge editor. Once the user picks it there,
Resolve Conflicts (the Conflicts dialog's Merge…, the editor's conflict banner)
runs its command with the conflicted file instead of opening the built-in merge
editor. `Project::vcs_mark_resolved` (`vcs.mark-resolved`, `vcs.write`) marks
the file resolved when the user is done. See [Merge editors](#merge-editors-api-126).

`[contributes.settings]` accepts `group = "plugins" | "languages" | "tools"` to
place a plugin's settings node under **Settings › Plugins** (default),
**Settings › Languages & Frameworks**, or **Settings › Tools** (see
[Settings](#settings)).

The `git.log.context` menu adds commands (with `when` clauses and `submenu`
grouping) to the Git commit context menu in Git Log and File History. Under
`vcs.read`, `Invocation::git_action_commits()` (`invocation.git-action-commits`)
returns the selected commits (`repository`, full lowercase `hash`, and
`subject`) in display order (newest first), and `Invocation::git_action_context()`
returns their deduplicated repository roots with `branch: None`. See
[Git branch menus and revision comparisons](#git-branch-menus-and-revision-comparisons).

The `changes.context` and `git.log.changes.context` menus (API 1.26) add
commands (with `when` clauses, `submenu` grouping and the resource `when` keys)
to changed-file context menus: `changes.context` in the Commit tool window,
Commit dialog and Local Changes, and `git.log.changes.context` on the
changed-files list in Git Log and File History. The command receives the
absolute paths of the files under the clicked node (a directory expands to its
files, a multi-selection unions the selected nodes, duplicates are removed and
deleted files are omitted) as `ctx.selected_paths()`, with the first path as
its argument. No capability is needed.

The `maven.context`, `maven.toolbar`, `gradle.context` and `gradle.toolbar` menus
(API 1.26) add commands to the Maven and Gradle tool windows. The command's argument is
JSON text with the selected nodes:
`{"nodes": [{"tool", "kind", "name", "projectDir", "projectFile", "projectPath"}]}`.
`kind` is `project`, `phase`, `plugin`, `goal`, `dependency`, `task`, `taskGroup` or one of
the folders `lifecycle`, `plugins`, `dependencies` and `tasks`; `projectDir` and
`projectFile` (`pom.xml` or the build script, `null` without one) are absolute, and
`projectPath` is the Gradle path (`:app`), `null` for Maven. The `when` clause sees
`buildNodeKind`, `buildNodeName`, `buildProjectPath` and `buildSelectionCount`. A context
menu entry shows only when its `when` holds for every selected node. A toolbar entry also
shows with nothing selected (`nodes` is empty and the keys are `""` and `0`), and sees `""`
for a key the selected nodes differ in. Profiles and run configurations have no project:
they add nothing to `nodes`, and a selection with one shows no context menu entry. No
capability is needed.

The `database.toolbar` menu (API 1.28) adds a button to the toolbar of the Database tool
window, before **View Options**. The command's argument is JSON text with the selected
nodes, `{"sources": [], "schemas": [], "tables": [], "columns": []}`, each in the format of
its `database.*.context` menu; `when` sees the keys of those menus and must hold for every
selected node. With nothing selected, or a folder or another object in the selection, the
lists are empty and `databaseSelectionCount` is `0`. No capability is needed.

### API 1.25

API 1.25.0 shipped with OpenIDEA 0.1.62. New in 1.25:

Add a `rendered-doc` provider to supply alternate HTML for documentation comments
rendered in the editor (Render Documentation Comments) — for example, a translation
shown in place, toggled from the `renderedDoc.context` right-click menu. The menu's
`when` clauses see `editorRenderedDoc` and `editorRenderedDocTranslated`; commands
there receive the clicked comment as a JSON argument (`path`, `language`, `style`,
`start`, `end`, `text`, `html`, `translated`). After changing an answer, call
`Project::refresh_rendered_docs(path)` (`editor.refresh-rendered-docs`) to ask the
editors to render again. See _Rendered documentation_.

With `events.input`, subscribe to `input-method-changed` (or declare
`on-event:input-method-changed`) to follow the OS keyboard layout and IME state on
Windows. The event is JSON `{language, hkl, imeOpen}`: `language` is `CN` while a
Chinese layout's IME is open and `EN` otherwise, `hkl` is the active layout's
8-digit hex HKL value, and `imeOpen` says whether the IME is open. It fires when the
layout or IME changes, including switches made with the IDE's `inputMethod.*`
actions and Windows shortcuts, and once with the current state when a plugin
subscribes. Other platforms never fire it, and a plugin does not need to be
focusing a document to receive it.

For a fresh read without waiting for an event, call `host::current_input_method()` (API 1.26,
`events.input`) from a command or an `editor-focused` handler. A foreground desktop
window on macOS or Windows may return an opaque native source ID, an optional language tag, and an optional
IME-open flag. Do not interpret a macOS input-source ID as a Windows HKL or treat an
unknown flag as closed. The language is a property of the source, not of the text being typed. No window at startup, a background window, or a host without
a reader (such as a remote project's server) returns `None`; missing consent is an error. Reading does not change the input source.

`host::set_inline_labels` (`decorations.set-labels`, `project.read`) draws short labels at
positions over the text without moving it, for jump labels such as EasyMotion's. See
_Decorations_.

`host::open_review_diff_at` (`views.open-review-diff-at`) opens an immutable reviewable diff
scrolled to a zero-based line of a side (clamped to that side's last line), combining inline
discussions with the positioning of `views.open-file-diff-at`. See _Reviewable diffs_.

### API 1.24

API 1.24.0 shipped with OpenIDEA 0.1.61. New in 1.24:

`[[contributes.projectGenerators]]` adds New Project generators in the format of the
built-in `generators/<id>.toml`, with an optional package SVG `icon` and
`[[remote-fields]]` (choices from an HTTPS JSON endpoint, with offline `fallback`
options). A program a generator runs derives a `process:<program>` capability and a
remote field's host a `net:<host>` capability.

`[[contributes.languageServers]]` (§6.3) gives a language the plugin doesn't
define a server: one `[[language-servers]]` entry plus `languages`, the ids it
serves. The entry's `command` derives a `process:<command>` capability.

Declare `modeless = true` on a `[[contributes.dialogs]]` entry to keep the
workbench interactive while the dialog is open, and to reveal it from a
background event: the desktop opens it in the last focused window whose project
has the plugin enabled, waiting for a window when none is open yet.

With `agents.limits`, call `host::agent_usage_limits(provider)` to read the last
usage windows reported by that agent. Each window has a name, a percentage used
and an optional reset time. Subscribe to `agent-limits-changed` to read them
again when the cache changes or clears. The event carries only the provider ID.

A line marker provider can call `Project::refresh_line_markers` when a background
index is ready. Pass a relative file path or `None` for the whole project. An inlay
hint provider has `Project::refresh_inlay_hints` for the same purpose (API 1.27).

Call `host::set_web_tab_badge(tab_id, key, tone, text, tooltip)`
(`views.set-web-tab-badge`) to display a compact count or short label pill
(`1`–`99+`, up to 4 characters) or status dot on a keyed web editor tab.

Call `host::refresh_run_configurations(project)` (`run.refresh-configurations`,
requiring `[[contributes.runConfigurations]]` and no extra capability) to ask the
IDE to asynchronously re-list this plugin's dynamic run configurations after a
background sync or out-of-band state update without needing `ide.commands`.

- **Document indexers by file name.** `[[contributes.documentIndexers]]` takes
  `filenames` next to `extensions`: exact names or `*` / `?` patterns, matched as a
  language's `filenames` (`["BUILD", "WORKSPACE", ".bazelrc", "*.bzl.template"]`). A file is
  indexed when its extension or its name matches; extensionless build files and dotfiles
  can now be indexed, and Go to Declaration, Find Usages and Rename through the graph
  reach them. Entries are names, not paths (no `/`); at most 32. Either list may be empty,
  not both.

Use the [change-review provider](#read-only-change-reviews) to display a native
file tree, diff preview and read-only snapshots. For inline discussions, see
[reviewable diffs](#reviewable-diffs).

- **Native input-method actions (`ide.commands`).** A plugin with the `ide.commands`
  capability can call these **hidden stable actions** through
  `host::execute_command(id, arg)` to switch the local operating system's input language
  (Windows and macOS):

  | Action id                     | `arg`               | Effect                                              |
  | ----------------------------- | ------------------- | --------------------------------------------------- |
  | `inputMethod.switchToEnglish` | `EN=<hkl>,CN=<hkl>` | Switch to an English layout.                        |
  | `inputMethod.switchToChinese` | `EN=<hkl>,CN=<hkl>` | Switch to a Chinese layout or open the Chinese IME. |
  | `inputMethod.toggle`          | `EN=<hkl>,CN=<hkl>` | Toggle between English and Chinese.                 |

  On macOS, omit `arg`. The focused IDE selects the first enabled, selectable keyboard
  source whose primary language matches the target, keeping an already matching source.
  Toggle selects English from Chinese and Chinese otherwise. Win32 layout hints are ignored.
  Selection does not control a third-party IME's internal mode or guarantee how it
  processes a keystroke already in flight.

  On Windows, `EN` and `CN` are optional Win32 HKL handles in hex (for example `EN=0409,CN=08040804`).
  An omitted value is discovered from the installed layouts; `CN` can be omitted when
  no Chinese layout is installed. The switch is performed in the desktop process on
  the UI thread, including from a remote project window, because the OS input state
  is local to that desktop. These actions have no default shortcut and are hidden
  from Find Action. On Linux the underlying commands return `unavailable`;
  a plugin should treat that as "switching not supported here" and keep any
  reminder or status display it already shows.

  An IDE action that is registered but currently disabled returns `Error::Failed`
  (`Action unavailable: <id>`) to the plugin; an unknown action id stays not-found.

- **Project Structure from a plugin (`project.structure`).** A build-tool plugin (Bazel,
  Buck, Pants) gives the IDE the project model it knows with
  `Project::set_structure(&ProjectStructure)` (`project-structure.set`): source, test and
  resource roots, excluded folders, libraries with their source jars, and a module's JDK,
  language level and dependencies (`StructureDependency`: `kind` `module` or `library`, a
  `target` module path or library name, `scope`, `exported`). The host keeps it in memory, never in `.openidea/settings.toml`, merges it
  under the user's own Project Structure (a folder the user marked keeps the user's mark, an
  unmarked folder stays unmarked, a user library or module of the same name wins) and applies
  it without a reopen: roots and the index, External Libraries and the language servers
  follow. The windows show contributed folders as detected from `plugin:<id>`. Calling it
  again replaces the contribution, an empty one clears it, and disabling or uninstalling the
  plugin removes it. A folder outside the project, a duplicate library, an unknown scope, a
  dependency on a library the contribution doesn't define, or a JDK `Project::sdks(Some("jdk"))` doesn't list is `Error::Invalid`. High risk; trusted
  projects only.

### API 1.23

API 1.23.0 shipped with OpenIDEA 0.1.60. New in 1.23:

- **Byte ranges in large files.** `host::fs::read_range(path, offset, max)` returns up to
  16 MiB and the file size using the same grants as `read_bytes`. To follow a growing log,
  resume at `range.offset + range.data.len() as u64` on the next call.

- **Secrets in HTTP request bodies.** Use `{{secret:<name>}}` in UTF-8 bodies
  for OAuth token exchange and refresh. See [Network and secrets](#network-and-secrets).

- **Message dialogs (`ui.message`).** `host::message(NotificationLevel::Info, title, body)`
  shows an info, warning or error dialog with one OK button. OK or Escape completes
  successfully; cancelling the request or closing its window returns an error. It uses
  the same window and budget rules as `confirm`, and needs no capability. Use `message`
  for information in a dialog, `confirm` for an OK / Cancel decision, and `notify` for a
  non-blocking balloon.

- **Progress bar skins** (`[[contributes.progressBar]]`): draw the status-bar task
  progress indicator with a package web page. See [Progress bar skins](#progress-bar-skins).

- **Maven build models & runners (`build.read` / `build.run`).** `Project::maven_projects`
  returns resolved modules, parent/aggregator relationships, declared plugins/mojos, and
  sync state; `Project::maven_dependencies(pom)` returns the module dependency tree with
  classifiers, types, optional flags, conflict winners, and local JAR sizes. Under the
  high-risk `build.run` capability, `host::reload_maven` and `host::run_maven(&MavenRunRequest)`
  trigger Maven reimport, run/debug goals, or save Maven goal configurations through the
  IDE's Maven runner, and plugins can subscribe to `"build-synced"` (`EventKind::BuildSynced`)
  to refresh after sync.
- **Keyed web editor tabs (`[[contributes.webTabs]]`).** A plugin can declare
  reusable package web pages under `[[contributes.webTabs]]` (`id`, `title`,
  optional `icon`/`iconDark`, `web`, optional `frames`, `keepAlive`, `restorable`)
  and open any number of keyed editor tabs via `host::open_web_tab(&WebTab)`
  (`views.open-web-tab`) with focus control, split placement (`active`,
  `split-left`, `split-right`, `split-bottom`, and adjacent-group `beside-left`,
  `beside-right`, `beside-bottom`), optional JSON `params`, and trailing status
  dots (`TabBadge`). `host::update_web_tab` updates live tabs (including from
  background timers/WebSockets), `host::set_web_tab_badge` (API 1.24) renders a
  compact count/label pill (`1`–`99+` or up to 4 characters) or status dot on
  the tab strip, `host::close_web_tab` closes a tab by key, and
  `host::post_tab_message` routes messages to one specific tab instance. Inside
  the tab page (`?openidea=web-tab`), `openidea.tab` exposes `get()`,
  `onChange(fn)`, and `close()`, while `ViewEvent::{tab_message, tab_visibility,
  tab_closed}` deliver per-tab events back to `Views::handle`. See _Web tabs_.
- **Fixed-port OAuth loopback (`auth.begin-loopback-port`).**
  `host::begin_loopback_port(path, port)` binds an explicit unprivileged loopback
  port (`1024..=65535`) on `127.0.0.1` and (best-effort) `[::1]` and returns
  `http://localhost:<port>/<path>`, for OAuth providers whose registered
  localhost redirect URI requires a fixed port. Passing `port = 0` chooses an
  ephemeral port on `127.0.0.1` like `begin_loopback`. On callback arrival,
  OpenIDEA serves an HTML completion page and brings the invoking window back
  to focus.

### API 1.22

API 1.22.0 shipped with OpenIDEA 0.1.59. Use `engines.openidea = "^1.22"` and the
matching SDK. Plugins for 1.21 and earlier keep working. New in 1.22:

- **Hidden commands.** `hidden = true` on a `[[contributes.commands]]` entry keeps
  the command out of Search Everywhere, the Keymap, the Keymap Reference and the
  toolbar picker. It stays runnable from everything that names it: gutter, hover
  and code-lens actions, console links, notification actions, status bar items,
  `[[contributes.menus]]`, `[[contributes.keymaps]]`, `prepareCommand` and
  `host::execute_command`. Use it for plumbing commands that need an argument.
- **`host::pick_at(title, path, line, items)`** (`ui.pick-at`) is `pick` shown
  as the IDE's native list popup at 0-based `line` of `path` when that file's
  editor is visible in the calling window; elsewhere it falls back to the centred
  `pick`. It takes the same `PickItem { key, label, description? }` list and
  returns the chosen `key` (or `None` when dismissed), which the plugin handles
  itself — no command declaration is needed. Same rules as `pick`: no capability,
  the wait is outside the call's budget, and it fails with `invalid` outside a
  window. An out-of-range line falls back to the centred `pick`.

### API 1.21

API 1.21.0 shipped with OpenIDEA 0.1.58. Use `engines.openidea = "^1.21"` and the
matching SDK. Plugins for 1.20 and earlier keep working. New in 1.21:

- **Clone sources (`[[contributes.cloneSources]]`).** An entry in the Clone
  Repository dialog's source list: `id`, `label`, `icon?` (an icon name or a
  package SVG) and a required `web` page, served and messaged like a web view
  under the key `cloneSources/<id>`. The page lists the service's repositories
  and posts `{ "op": "clone-url", "url": … }` when one is picked; the dialog
  fills its URL field and switches to its normal form, so git runs only when the
  user confirms. See _Clone sources_.
- **File-level context `when` keys for `projectView.context`,
  `editorTab.context`, and `openIn`.** Expressions in those menus receive
  `resourcePath`, `resourceFilename`, `resourceExtname`, `resourceDir`,
  `resourceIsDir`, and `resourceSelectionCount`.
- **Cross-language rename (`rename-provider`).** Declare `"rename"` in
  `[[contributes.providers]]` and implement `RenameProvider`
  (`register_plugin!(MyPlugin, rename)`) to participate in `prepare-rename` and
  cross-file `rename` edits (confined to writable project roots).
- **Read-only code semantics (`code.semantics`).** In trusted projects,
  `Project::lsp_definition`, `lsp_type_definition`, `lsp_implementations`,
  `lsp_references` (capped by `limit`), `lsp_hover_info` and
  `lsp_document_symbols` ask the running language servers, also for read-only
  library classes: jdtls names them by a `jdt://` URI, java-analyzer by a file in
  its cache. Pass that path back as it is. Other results outside the project's
  roots are dropped.
- **Console links and run output.** `host::set_console_links` makes regex
  matches in Run and Debug console output clickable; a click runs one of the
  plugin's declared commands. With the `run.output` capability, plugins
  subscribed to `run-output` receive the program's output in trusted projects.
  See _Console links and run output_.
- **Lazy completion item resolution (`completion-resolve-provider`).** Register
  `CompletionResolveProvider` (`register_plugin!(MyPlugin, completion_resolve)`)
  so `completion` returns items with an opaque `data` token and `resolve`
  fills `detail`, `documentation`, or `additional_edits` lazily when focused;
  the label and what the item inserts stay as listed, as with LSP
  `completionItem/resolve`. More than 100 edits from `resolve` are ignored:
  the item keeps its listed ones.
- **Database menus and opening.** Plugins can add items to the context menus
  of data sources (`database.source.context`), schemas and databases
  (`database.schema.context`) and columns (`database.column.context`), next to
  `database.table.context`; each item receives the selected nodes.
  `Project::database_open_console(source_id, sql, schema)` (`database.schema`)
  opens the IDE's Query Console with `sql` filled in, not run, and
  `Project::database_open_table_data(&table)` (`database.query`) opens a
  table's data grid; both only from a command the user invoked.
- **Hover-card actions (`decorations.set-actionable`).**
  `host::set_actionable_decorations` draws the same items as
  `set_styled_decorations` with up to 4 `actions` on each Markdown hover card.
  An action runs one of the plugin's declared commands as if from Find Action
  (the same budget and grants, no new capability) and closes the card.
  Requires `project.read`. See [Editor decorations](#editor-and-project-snapshots-api-14).
- **Starting agent tasks (`agents.start-task`).**
  `host::start_agent_task` creates a new task in the invoking window's project
  and returns its id, unsent: it opens in the Agents window with the prompt
  prefilled, focused, for the user to review and send. An optional `fork`
  continues a recorded native session exactly like `fork_agent_session`.
  Requires the `agents` capability and a trusted project. See _Forking agent sessions_.

### API 1.19

API 1.19.0 shipped with OpenIDEA 0.1.56. Use `engines.openidea = "^1.19"` and the
matching SDK. Plugins for 1.18 and earlier keep working. New in 1.19:

- **`[capabilities.reasons]`.** One sentence per declared capability on why the
  plugin asks for it, shown below the IDE's own description in the permission
  dialog and in Settings › Plugins (never instead of it); 1–500 characters,
  translated through `locales/<tag>.json`.
- `host::open_settings(page)` (`settings.open`) opens Settings at the plugin's node
  (`None`) or one of its `[[contributes.settings.pages]]`, and
  `host::open_permissions()` (`settings.open-permissions`) at its permissions in
  Settings › Plugins: a notice's "Change in Settings" or "Grant access" button.
  From a command or event only.

### API 1.18

API 1.18.0 shipped with OpenIDEA 0.1.54. Use `engines.openidea = "^1.18"` and the
matching SDK. Plugins for 1.17 and earlier keep working. New in 1.18:

- **Overlays (`[[contributes.overlays]]`).** A web page of the package floats over
  the workbench at one of nine anchors while its `when` holds, without ever taking
  the keyboard focus — a mascot, a reaction, a timer. The page moves and resizes
  itself with `openidea.overlay`. No code or capability needed. See [Overlays](#overlays).
- **Dialogs (`[[contributes.dialogs]]`).** A web page of the package in a modal,
  resizable IDE dialog with a title bar, opened by the plugin's code with
  `views::reveal(id)`; closing it sends the view a `closed` event
  (`ViewEvent::closed()`), and the page can close it with `openidea.dialog.close()`.
  See [Dialogs](#dialogs).
- `host::subscribe_paths_with_options(kind, &SubscriptionOptions)` (`events.subscribe-paths-with-options`)
  adds optional `debounce_ms` coalescing for `files-changed` events on the host side (up to 5 s) and
  cooperatively cancels in-flight event-handler work via `cancel_soft()` when a newer delta arrives.
- `Project::generation()` (`workspace.project.generation`) returns a monotonically increasing project state
  generation; `FilesChanged` carries `project` and `generation`, and registering run targets or run
  configurations from a superseded generation is rejected with `Error::Stale`.
- `EventKind::ProjectClosed` (`project-closed`) notifies subscribed plugins when a project closes,
  after queued project events are dropped and project run targets and configurations are withdrawn.
- **Files outside the project.** `host::watch_paths(&paths)` (`events.watch-paths`) watches files
  and directories outside the window's project that an `fs.read` grant covers, delivered as
  `Event::WatchedFilesChanged` (`watched-files-changed`). See
  [Watching paths outside the project](#watching-paths-outside-the-project).
- **Run output transport (`pipes` or `pty`).** Non-test plugin run
  configurations can request pseudo-terminal emulation (`OutputMode::Pty`,
  matching **Emulate terminal in output console**) instead of separate stdout
  and stderr pipes (`OutputMode::Pipes`, the default). Static
  `[[contributes.runDetectors]]` accept `outputMode = "pty"` (or `"pipes"`),
  dynamic configurations can export `execution-configurations`
  (`ExecutionConfigurations`, registration `execution_configurations`), and
  launches can pass a per-invocation override via
  `host::start_run_with_options` (`run.start-with-options`). User-saved
  overrides win over per-invocation overrides, which win over plugin defaults.
- **Completion in a configuration's Arguments field.** The optional
  `run-configuration-completion` export (`RunConfigurationCompletion`, registration
  `run_configuration_completion`) completes the Arguments field of the plugin's own
  run configurations in **Run | Edit Configurations…**: each item replaces one UTF-16
  range, so the other arguments stay as typed. See
  [Completing configuration arguments](#completing-configuration-arguments).
  PTY is rejected for `test` configurations, `debug` launches requesting `Pty`,
  remote run targets, and redirected `stdin` files. See
  [Output transport: pipes or PTY](#output-transport-pipes-or-pty-api-118).
- **Run Anything (`[[contributes.runAnything]]`, `run-anything-provider`).** Lines
  starting with the plugin's prefix (`task build`) are suggested and run by its
  code; a claimed line never falls back to the shell. See
  [Run Anything entries](#run-anything-entries-api-118).
- **Terminals in a project directory.** `host::open_terminal_session_in` starts a
  keyed terminal in a directory of the project rather than its root.
- **The window's project.** `host::invoking_project()` (`workspace.invoking-project`)
  is the project of the window a call serves, also in `gutter-actions` and
  `hover-actions` calls, which tells overlapping projects apart. Gutter and hover
  action buttons go inert after an edit until the provider answers for the new text.

### API 1.17

API 1.17.0 shipped with OpenIDEA 0.1.53. Use `engines.openidea = "^1.17"` and the
matching SDK. Plugins for 1.16 and earlier keep working. New in 1.17:

- [Editor decorations](#editor-and-project-snapshots-api-14):
  `host::set_styled_decorations` (`decorations.set-styled`) draws the same items as
  `set_markdown_decorations` with their own `colors`: a `#rrggbb` or `#rrggbbaa`
  foreground and background, for colors the theme palette does not have (a TODO
  highlighter's user-chosen colors). An item with colors may leave `style` empty;
  with a palette style the colors paint over it. Any other color string is rejected
  with `Error::Invalid`. Set ids, limits and `clear_decorations` are shared with
  `set_decorations`.

### API 1.16

API 1.16.0 shipped with OpenIDEA 0.1.52. Use `engines.openidea = "^1.16"` and the
matching SDK. Plugins for 1.15 and earlier keep working. New in 1.16:

- `Project::vcs_repository_at(path)` returns the mapped worktree owning an existing project file
  or directory, its repository-relative path, branch, commit, upstream, ahead count and sanitized
  remotes, or `None` outside Git. The innermost root wins, including for the worktree directory
  itself. It requires `vcs.read` and trust. `Project::vcs_roots()` lists the possible roots
  without choosing one on the user's behalf.

- `host::pick_file(title, &dialog)` lets an interactive command or view event choose an existing file
  or a save destination. The path belongs to the host running the project, including in remote windows.
  See [File selection](#file-selection-api-116).

- [Editor decorations](#editor-and-project-snapshots-api-14):
  `host::set_markdown_decorations` (`decorations.set-markdown`, API 1.16) draws
  the same line-end labels as `set_decorations`, and renders each item's
  `markdown_hover` as a hover card. Set ids, limits and `clear_decorations` are
  shared with `set_decorations`.

- A tab-layout web custom editor can declare `binary = true` to open a file without loading it
  into a text document. Its page can call `document.size()` and `document.readRange(offset, length)`
  to read up to 1 MiB at a time. Messages to the plugin carry the open file as their editor context.

- **Incomplete completion lists.** The optional `completion-list-provider`
  export (world `plugin-completion-list`, SDK
  `Providers::completion_list`, registration
  `register_plugin!(Plugin, providers, completion_list)`) returns completion
  items with an `incomplete` flag. A plugin exporting it is called instead of
  `providers.completion` for its `completion` kind. While the user types on in
  the same word, the host asks only the plugins that marked their list
  incomplete again, with the new text, and keeps the language server's list
  (when it was complete) and the other plugins' items. Plugins without the
  export keep one request, then filtering.
- **Several ghost text variants (API 1.26).** The optional
  `inline-suggestions-provider` export (world `plugin-inline-suggestions`, SDK
  `Providers::inline_completions`, registration
  `register_plugin!(Plugin, providers, inline_completions)`) returns a list of
  suggestions, best first, cycled with Show Next/Previous Inline Proposal
  (`⌥]` / `⌥[`). A plugin exporting it is called instead of
  `providers.inline-completion` for its `inline-completion` kind; the host keeps
  its first 8. Inline completion lists the language servers' variants first,
  then every plugin's, without repeats. Plugins are asked alongside the servers;
  once the servers have variants, plugins still running 500 ms later are
  cancelled.
- [Web views](#web-views) can embed other sites: `frames = ["https://…"]` on a
  view, custom editor or editor panel lists the origins, each covered by a
  `net:<host>` capability; the page's `frame-src` holds the ones the user
  granted.

### API 1.15

API 1.15.0 is in development on `main`. Use `engines.openidea = "^1.15"` and the
matching SDK. Plugins for 1.14 and earlier keep working. New in 1.15:

- [Events](#events): `caret-moved` (API 1.15) delivers `{path, line, col,
  settled}` with 0-based UTF-16 positions when the caret moves in the focused
  editor, so line-scoped labels follow it. `settled` is true for the final
  position once the caret rests: defer costly work (loading data behind a
  hover) until then. Subscribe at run time or declare `on-event:caret-moved`;
  requires `events`.
- **Agent skills (`[[contributes.skills]]`).** Declarative `path =
  "skills/<name>/SKILL.md"` entries expose bundled `SKILL.md` folders (up to
  2 MiB per skill, no symlinks leaving the package) under the **Plugins** group
  in Settings › Agents › Skills and the Composer picker, staged into agent
  sessions while the plugin is enabled; workspace and user skills take
  precedence on a name clash, and invalid entries report a plugin load warning
  rather than failing the plugin.
- [Forking agent sessions](#forking-agent-sessions-api-115):
  `host::fork_agent_session` (`agents.fork-session`) continues a recorded native
  agent session (`claude`, `codex`, or `copilot`) as a new task in the invoking window's
  project, returning the task id. Requires the `agents` capability; the host
  validates the session and builds the fork invocation itself.

### API 1.14

API 1.14.0 is in development on `main`. Use `engines.openidea = "^1.14"` and the
matching SDK. Plugins for 1.13 and earlier keep working. New in 1.14:

- **Hover-revealed line actions.** The optional `hover-actions` export
  (world `plugin-hover-actions`, SDK `HoverActions`, registration
  `register_plugin!(Plugin, hover_actions)`) contributes clickable actions at
  the left edge of an editor line. Declare `kinds = ["hover-actions"]` under
  `[[contributes.providers]]`. The host reveals an action while the pointer is
  in the first four character columns of the editing area for any line in its
  `start-line`/`end-line` range, anchors it to `line`, and never covers the
  code text. The released `language-features` interfaces stay unchanged.

Example:

```rust
#[derive(Default)]
struct MyPlugin;
impl openidea_plugin::HoverActions for MyPlugin {
    fn hover_actions(&mut self, doc: &openidea_plugin::language_features::Document)
        -> Vec<openidea_plugin::HoverAction>
    {
        vec![openidea_plugin::HoverAction {
            line: 0,
            start_line: 0,
            end_line: 10,
            icon: Some("run".into()),
            label: "Call this method".into(),
            tooltip: Some("Call this method".into()),
            command: "call".into(),
            argument: None,
        }]
    }
}
openidea_plugin::register_plugin!(MyPlugin, hover_actions);
```

- **Status bar item menus.** `host::set_status_item_menu(id, item, &menu)` and
  `set_window_status_item_menu` (`ui.set-status-item-menu` /
  `set-window-status-item-menu`) attach a menu to a status bar item: clicking the item
  opens it anchored to the item instead of running `command`. Entries are actions (label,
  optional description, one of the plugin's commands and its argument), separators and
  headers, at most 64.

- **JVM options on Java agents.** `[[contributes.javaAgents]]` accepts optional
  `vmOptions` (flags inserted before `-javaagent:`) and `jdk = "jetbrains"` so
  JetBrains Runtime–only flags are skipped on other JDKs. Same `java.agent`
  grant. See _Java agents_.

### API 1.13

API 1.13.0 is in development on `main`. Use `engines.openidea = "^1.13"` and the
matching SDK. Plugins for 1.12 and earlier keep working. New in 1.13:

- **Custom Search Everywhere categories.** `[[contributes.searchCategories]]`
  adds a tab to the double-Shift dialog, and the optional `search-provider`
  export (`search::SearchProvider`) answers its cancellable queries with project
  locations or the plugin's own commands. The tabs stay out of All. See
  _Custom Search Everywhere categories_.

### API 1.12

API 1.12.0 is in development on `main`. Use `engines.openidea = "^1.12"` and the
matching SDK. Plugins for 1.11 and earlier keep working. New in 1.12:

- **Console highlight rules.** `host::set_console_rules(&[ConsoleRule])` (WIT
  `ui.set-console-rules`) gives the Run and Debug consoles a list of regular
  expressions with a palette colour, background and text styles, for the whole
  line or only the matched text. The IDE applies them; the plugin never sees
  the output. No capability. See _Console highlight rules_.

### API 1.11

API 1.11.0 is in development on `main`. Use `engines.openidea = "^1.11"` and the
matching SDK. Released 1.10 plugins keep working. New in 1.11:

- **Reading the clipboard.** `host::read_clipboard()` (`ui.read-clipboard`)
  returns the clipboard's text and image (PNG bytes), behind the new
  medium-risk `clipboard.read` capability, separate from the write-only
  `clipboard`. It works only in a command the user ran or a view action from a
  window; event handlers and other unattended calls get `denied`. See _Reading
  the clipboard_.

### API 1.10

API 1.10.0 shipped with OpenIDEA 0.1.47. Use `engines.openidea = "^1.10"` and the
matching SDK. Released 1.9 plugins keep working. New in 1.10:

- `host::open_file_diff(&FileDiff { .. }, file_name)` (`views.open-file-diff`) is
  `open_diff` for a file that doesn't exist on one side: a `None` side (`left` of
  an added file, `right` of a deleted one) makes the diff viewer show the other
  side alone, as for the IDE's own added and deleted files, instead of next to an
  empty text. Both `None` is `Invalid`. Web views send `null` for that side in
  `{ op: "open-diff", ... }`.
- **`[[contributes.javaAgents]]`** loads a Java agent from the package into the
  JVM of Application, Spring Boot and JAR Application configurations, behind the
  high-risk `java.agent` capability. See _Java agents_.
- **The build dependency graph.** `Project::build_dependencies(module)` (WIT
  `build.dependencies`) returns the Maven / Gradle graph the Dependency Analyzer
  has, as a flat list with conflict and omission status, behind the low-risk
  `build.read` capability. No build tool runs. See _Build dependency graph_.
- **Escape in the editor.** `[[contributes.keymaps]]` takes `key = "Escape"` with a
  required `when`: the command runs on a plain Escape in a focused editor once the
  IDE's own Escape handling (popups, completion, rename, selection, extra carets,
  Vim) found nothing to do.
- **The marker bar's problems in editor panels.** An editor panel's page reads
  the problems its group's marker bar shows with `openidea.editor.problems()`
  and hears them change through `onProblems`. See _Editor panels_.
- **Semantic highlighting in editor panels.** `openidea.editor.highlights()`
  returns the colours the editor shows, semantic highlighting from the language
  server layered over the syntax colours, and `onHighlights` reports the lines
  whose colours change when semantic tokens arrive. See _Editor panels_.
- **Folds and soft wrap in editor panels.** An editor panel's page reads which
  lines are folded with `openidea.editor.folded()`, how many rows each line takes
  with soft wrap on with `wrapped(fromLine, toLine)`, and hears both change
  through `onLayout`. See _Editor panels_.
- **The caret and selections in editor panels.** An editor panel's page reads
  the caret and every selection of its group's editor with
  `openidea.editor.selections()` and hears them move through `onSelections`. See
  _Editor panels_.
- **VCS changes in editor panels.** An editor panel's page reads the added,
  modified and deleted lines its group's change-marker lane shows with
  `openidea.editor.changes()` and hears them change through `onChanges`. Frames
  get the lane's colours as `--openidea-change-added`, `--openidea-change-modified`
  and `--openidea-change-deleted`. See _Editor panels_.
- **The tab size in editor panels.** `openidea.editor.get()` includes the
  `tabSize` the editor expands tabs with for the group's file, and `onTarget`
  reports it again when it changes. See _Editor panels_.

### API 1.9

API 1.9.0 shipped with OpenIDEA 0.1.46. Use `engines.openidea = "^1.9"` and the
matching SDK. Released 1.8 plugins keep working. New in 1.9:

- The `launch-configurations` export (`LaunchConfigurations`, registration
  `launch_configurations`, world `plugin-launch-configurations`): run
  configurations with an `env` added to the run's environment and a `debugger`,
  either `Debugger::Launch { language }` (the program starts under that
  language's debugger) or `Debugger::AttachChild { kind, command_contains }`
  (Debug runs the configuration and attaches to a process the run starts). See
  _Environment and debugger_ under _Runs, terminal sessions and test results_.

- **`[[contributes.serverCommands]]`** routes a command a language server leaves
  to the client (a code lens's, a code action's) to the plugin's own command.
- **Requests to a language server.** `Project::language_server_request` and
  `language_server_notify` send a running server its own methods, behind the
  high-risk `lsp:<server>` capability. See _Requests to a language server_.
- **`[[contributes.editorPanels]]`** puts a web page at the right edge of every
  editor group, following its text editor through `openidea.editor` (a minimap,
  say). See _Editor panels_.

### API 1.8

API 1.8.0 shipped with OpenIDEA 0.1.45. Use `engines.openidea = "^1.8"` and the
matching SDK. Released 1.7 plugins keep working. New in 1.8:

- `problems-changed` (activation `on-event:problems-changed`, event
  `Event::ProblemsChanged`): the host records every `Diagnostics` event it
  emits — language servers, builds, spelling and plugin providers — per file
  and producer, and `diagnostics.problems` reads that snapshot, so a plugin's
  annotations follow the file instead of the window that published them.
  `set_decorations` accepts files outside the open project for the same reason,
  and the `typo` / `weak` styles are no longer dropped.
- `decorations.set-file-icon` / `set-file-icons` (`host::set_file_icon`,
  `set_file_icons`): give a file or plain folder one of the plugin's
  `[[contributes.fileIcons]]` icons by path, for icons that depend on where a
  file is or what it holds (a Helm chart folder, a Kustomize overlay). Such
  icons may omit `patterns`. Requires `project.read`.

### API 1.7

API 1.7.0 shipped with OpenIDEA 0.1.44. Use `engines.openidea = "^1.7"` and the
matching SDK. Released 1.6 plugins keep working. New in 1.7:

- `host::open_diff(&ContentDiff { .. }, file_name)` (`views.open-diff`) opens
  two texts in the invoking window's diff viewer, for example a merge request's
  file before and after; `file_name` picks the syntax highlighting. Web views
  send `{ op: "open-diff", left, right, leftLabel?, rightLabel?, title?, fileName? }`.
  Commands and events only; each side at most 1 MiB (8 MiB on current hosts).

### API 1.5

API 1.5.0 shipped with OpenIDEA 0.1.41. Use
`engines.openidea = "^1.5"` and the matching SDK. Released 1.4 plugins keep
working. New in 1.5:

- [Notifications for a project](#notifications-with-commands):
  `Project::notify` shows a notification in a window of that project only,
  also from scheduled or background work.
- [Permissions](#capabilities): `net:ask` lets a plugin connect to HTTPS hosts
  one at a time, asking at first use instead of listing every host
  (see _[Network and secrets](#network-and-secrets)_).
- [Reading bytes](#reading-a-files-bytes): `Project::read_bytes` reads a file
  inside the project as its exact bytes (PDF, images, archives), with the same
  rules as `read_file`, and `document.bytes()` gives a web custom editor the
  bytes of the file it was opened on, without plugin-side code.
- [`[[depends]]` and `[[extension-points]]`](#depending-on-other-plugins-and-extension-points-api-15)
  in `plugin.toml`.
- `host::extension_contributions(point)` → `Vec<Contribution>`
  (`extensions.contributions`): what other plugins contributed to a point this
  plugin declares, in the order they started. Each `Contribution` has the
  contributing `plugin` id and its `data` as JSON; `parse::<T>()` decodes it.
  `Error::Denied` for another plugin's point, `Error::NotFound` while no running
  plugin declares it. Needs no capability.
- `EventKind::ExtensionsChanged` (`extensions-changed`, `Event::Other`): JSON
  array of this plugin's points whose contributions changed. Subscribe with
  `host::subscribe` or `activation = ["on-event:extensions-changed"]`; only the
  declaring plugin receives it. In native tests,
  `MockHost::set_extension_contributions(point, [(plugin, json)])` provides them.

### API 1.4

API 1.4.0 shipped with OpenIDEA 0.1.40. Use
`engines.openidea = "^1.4"` and the matching SDK. Released 1.3 plugins keep
working. New in 1.4:

- [Permissions](#capabilities): `net.http:<host>` for unencrypted HTTP,
  `ipc:<path>` for project-host sockets/pipes, `ide.commands` for IDE/other
  plugin commands, and `database.sources` for owned database connections.
- [Network and secrets](#network-and-secrets): scheme-aware HTTP grants,
  socket resources, write-only secret set/delete and desktop OAuth loopback
  redirect resources. Settings › Plugins can select/reapprove a process
  executable globally or per project.
- [The API](#the-api): window status overrides, `command-runner.execute`,
  per-plugin Output channels (`append`, `clear`, `reveal`).
- [Editor and project snapshots](#editor-and-project-snapshots-api-14): open
  editors, open/select/reveal, editor and tree decorations, text search,
  Problems snapshots, VCS log/blame/diff.
- [Events](#events): file-closed, settings-changed, input-mode-changed and
  `vim.mode`; owned run-exited, terminal-exited and content-tab-action events.
- [Runs, terminals and tests](#runs-terminal-sessions-and-test-results-api-14):
  `run.start`, keyed terminal sessions/write, `run-configurations` and
  `test-results` exports, wasm content tabs and replies.
- [Run targets](#plugin-provided-run-targets-api-14): approved plugin wrappers,
  project/PHP/Node defaults, path/cwd mapping and per-command overrides.
- [Language features](#additional-language-features-api-14): formatting,
  signature help, highlights, links, code lenses, selection ranges, folds,
  colors/presentations, symbols, implementation, type definition and gutter
  actions; [injections](#embedded-languages-api-14) route providers and language servers to
  embedded virtual documents.
- [Snippets](#snippets-api-14) and [menus](#additional-menu-locations-api-14):
  numbered placeholders and editor title, main toolbar, Problems and search
  result context contributions, with optional command icons.
- [Database sources](#database-sources-api-14): non-secret owned settings,
  write-only credentials, connection/introspection and uninstall cleanup.
- [MCP tools](#plugin-mcp-tools-api-14): manifest schemas, optional
  `mcp-provider` export, trust/confirmation rules and `mcp.stdio-command`.

`openidea-plugin new` writes this for you. `Cargo.toml`:

```toml
[package]
name = "openidea-plugin-word-tools"
version = "0.1.0"
edition = "2024"

[workspace]                       # keep it out of any parent workspace

[lib]
crate-type = ["cdylib", "rlib"]

[dependencies]
openidea-plugin = { git = "https://github.com/l0ng-ai/openidea", tag = "vX.Y.Z" }   # or { path = "…/sdk/rust/openidea-plugin" }

[profile.release]
opt-level = "s"
lto = true
strip = true
panic = "abort"
```

`src/lib.rs`:

```rust
use openidea_plugin::{Error, Invocation, NotificationLevel, Plugin, host, register_plugin};

#[derive(Default)]
struct WordTools;

impl Plugin for WordTools {
    fn run_command(&mut self, id: &str, ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        let editor = ctx.editor().ok_or("no file is open")?;
        match id {
            "count" => {
                let words = editor.document()?.text.split_whitespace().count();
                host::notify(NotificationLevel::Info, "Word count", &format!("{words} words"));
                Ok(None)
            }
            // Every selection (a cursor: empty) in one undoable change.
            "shout" => {
                editor.transform_selections(|s| s.to_uppercase())?;
                Ok(None)
            }
            _ => Err(Error::NotFound(format!("command {id}"))),
        }
    }
}

register_plugin!(WordTools);
```

On `wasm32-wasip2` the SDK calls the IDE; on your machine it calls the SDK's
mock host, so the logic is unit-tested with `cargo test`:

```rust
#[test]
fn counts_and_shouts() {
    let host = openidea_plugin::mock::MockHost::install();
    host.open_editor("/project/a.md", "markdown", "one two three", &[(0, 4, 0, 7)]);
    WordTools.run_command("count", &host.invocation(), None).unwrap();
    assert_eq!(host.notifications()[0].body, "3 words");
    WordTools.run_command("shout", &host.invocation(), None).unwrap();
    assert_eq!(host.editor_text(), "one TWO three");
}
```

The mock enforces capabilities like the IDE (`MockHost::install().with_capabilities(&[...])`),
keeps a versioned editor document (`type_in_editor` makes edits stale), and
records notifications, status items, storage, subscriptions, tasks, fetches,
commands, languages, themes and log lines.

Any language with component-model tooling works (`componentize-py`,
`jco componentize`, TinyGo): the only contract is the `plugin` world in
[`wit/`](../wit/) (`plugin-syntax` adds the syntax provider). Build it yourself,
then run `openidea-plugin check`.

### The API

| Rust SDK                                                                                                       | WIT                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Plugin::run_command(id, ctx, arg)`                                                                            | export `commands.run`                        | `ctx` is the window: `ctx.project()`, `ctx.editor()`. An error shows _"<title> failed: …"_; the plugin keeps running. `"msg".into()` is `Error::Failed`; `Cancelled` and `Denied` don't count as the plugin failing.                                                                                                                                                                                                                        |
| `Plugin::handle_events(events, ctx)`                                                                           | export `event-handler.handle`                | Batches of subscribed events, oldest first, per window.                                                                                                                                                                                                                                                                                                                                                                                     |
| `Plugin::activate` / `deactivate`                                                                              | export `lifecycle`                           | Per instance: after a crash or idle reclaim a new one is activated.                                                                                                                                                                                                                                                                                                                                                                         |
| `TextEditor::document()` → `{version, text}`                                                                   | `editor.text-editor.document`                | `selections()` are those when the command ran (0-based lines, UTF-16 columns).                                                                                                                                                                                                                                                                                                                                                              |
| `Project::document`, `apply_document_edits`                                                                    | `editor.{document,apply-edits}-at`           | API 1.6: versioned access to an explicitly named open project document from background events. Requires `project.read` and `editor.read`/`editor.write`; stale edits change nothing.                                                                                                                                                                                                                                                        |
| `WebSocket::{connect,send,send_text,drain,close}`                                                              | `net.websocket-*`                            | API 1.6: project-bound, bounded host-owned WSS transport with secret-filled headers, close state and event-driven wakeups. `send` sends binary frames; `send_text` (API 1.26) sends text frames.                                                                                                                                                                                                                                            |
| `Project::{upsert_data_source,remove_data_source,data_sources,set_data_source_credential,connect_data_source}` | `database`                                   | API 1.4: owned project sources; requires `database.sources` and trust. See _Database sources_.                                                                                                                                                                                                                                                                                                                                              |
| `host::mcp_stdio_command()`                                                                                    | `mcp.stdio-command`                          | API 1.4: invoking project bridge argv, `None` while off. No URL/token.                                                                                                                                                                                                                                                                                                                                                                      |
| `McpProvider::call(tool, arguments, ctx)`                                                                      | export `mcp-provider.call`                   | API 1.4: declared tools under plugin grants and command budget. See _Plugin MCP tools_.                                                                                                                                                                                                                                                                                                                                                     |
| `host::open_editors()`                                                                                         | `editor.open-editors`                        | API 1.4: invoking window's path/language/dirty/active snapshots; requires `editor.read`. Commands/events of a window only.                                                                                                                                                                                                                                                                                                                  |
| `host::open_editor(path, selection)`                                                                           | `editor.open`                                | API 1.4: open/select a project file (`project.read`), plugin-dir file, or install-directory file (read-only); same path rules as `views.open-location`. Commands/events of a window only.                                                                                                                                                                                                                                                   |
| `host::language_for_path(path)`                                                                                | `editor.language-for-path`                   | API 1.28: language id for an arbitrary path by file name and extension only, or `None` for plain text and unknown paths. Includes user file type associations and languages from enabled plugins; never reads the file, touches the filesystem or requires trust. Available from any call, including providers, activation and timers. No capability.                                                                                       |
| `Project::refresh_line_markers(path)`                                                                          | `editor.refresh-line-markers`                | API 1.24: ask again for line markers in a trusted project, for a project-relative file or all declared languages (`None`). No extra capability.                                                                                                                                                                                                                                                                                             |
| `Project::refresh_rendered_docs(path)`                                                                         | `editor.refresh-rendered-docs`               | API 1.25: ask again for rendered documentation in a trusted project, for a project-relative file or all open editors of the declared languages (`None`). No extra capability; requires a `rendered-doc` provider declaration.                                                                                                                                                                                                               |
| `Project::refresh_inlay_hints(path)`                                                                           | `editor.refresh-inlay-hints`                 | API 1.27: ask again for inlay hints in a trusted project, for a project-relative file or all open editors of the declared languages (`None`). No extra capability; requires an `inlay-hints` provider declaration.                                                                                                                                                                                                                          |
| `TextEditor::set_selections(ranges)`, `reveal(range)`                                                          | `editor.text-editor`                         | API 1.4: selections or scrolling in this window's already open editor; no capability. Commands/events only, UTF-16 coordinates.                                                                                                                                                                                                                                                                                                             |
| `host::set_decorations`, `clear_decorations`                                                                   | `decorations.{set,clear}`                    | API 1.4: project-scoped editor annotations cleared on plugin stop. Requires `project.read`.                                                                                                                                                                                                                                                                                                                                                 |
| `host::set_markdown_decorations`                                                                               | `decorations.set-markdown`                   | API 1.16: the same sets with `markdown_hover` cards; shares set ids and limits with `set_decorations`. Requires `project.read`.                                                                                                                                                                                                                                                                                                             |
| `host::set_styled_decorations`                                                                                 | `decorations.set-styled`                     | API 1.17: those items with their own `#rrggbb` / `#rrggbbaa` `colors`; `style` may be empty when colors are set; shares set ids and limits with `set_decorations`. Requires `project.read`.                                                                                                                                                                                                                                                 |
| `host::set_actionable_decorations`                                                                             | `decorations.set-actionable`                 | API 1.21: those items with up to 4 hover-card `actions` per item; each runs one of the plugin's declared commands as if from Find Action and closes the card. Shares set ids and limits with `set_decorations`. Requires `project.read`.                                                                                                                                                                                                    |
| `host::set_inline_labels`                                                                                      | `decorations.set-labels`                     | API 1.25: short labels (1–8 characters) drawn at a position over the text without moving it, such as jump labels; optional `colors`. Shares set ids and limits with `set_decorations`. Requires `project.read`.                                                                                                                                                                                                                             |
| `host::set_font_decorations`                                                                                   | `decorations.set-fonts`                      | API 1.26: editor decorations with a `font` override (`family`, `size_percent` 50–200, `weight`, `style`); unset dimensions keep normal styling, empty overrides are dropped, and an out-of-range size fails the call. Shares set ids and limits with `set_decorations`. Requires `project.read`.                                                                                                                                            |
| `host::set_font_labels`                                                                                        | `decorations.set-label-fonts`                | API 1.26: inline labels with a `font` override for the label text; the characters under it are unchanged. Shares set ids and limits with `set_decorations`. Requires `project.read`.                                                                                                                                                                                                                                                        |
| `host::set_file_decoration`, `clear_file_decorations`                                                          | `decorations.{set-file,clear-file}`          | API 1.4: project-tree badges/styles. Requires `project.read`.                                                                                                                                                                                                                                                                                                                                                                               |
| `host::set_editor_notice`                                                                                      | `decorations.set-editor-notice`              | API 1.27: file banners with up to three command links. Requires `project.read`.                                                                                                                                                                                                                                                                                                                                                             |
| `host::clear_editor_notice`                                                                                    | `decorations.clear-editor-notice`            | API 1.27: withdraw a notice from one or all files. Requires `project.read`.                                                                                                                                                                                                                                                                                                                                                                 |
| `host::set_file_note`                                                                                          | `decorations.set-file-note`                  | API 1.7: a note after the name in the project tree (one line, at most 200 characters). Requires `project.read`.                                                                                                                                                                                                                                                                                                                             |
| `host::set_file_icon`, `set_file_icons`                                                                        | `decorations.{set-file-icon,set-file-icons}` | API 1.8: assign one of the plugin's declared `[[contributes.fileIcons]]` icons to a file or plain folder by path (individually or up to 10,000 entries per set). Requires `project.read`.                                                                                                                                                                                                                                                   |
| `Project::search_text(query, limit)`                                                                           | `workspace.project.search-text`              | API 1.4: cancellable Find in Files with unsaved documents and project excludes, at most 10,000 matches. Requires `project.read`.                                                                                                                                                                                                                                                                                                            |
| `host::problems(path)`                                                                                         | `diagnostics.problems`                       | API 1.4: project Problems reports grouped by file/source, optional file filter. Requires `project.read` and an invoking window. Empty for remote projects.                                                                                                                                                                                                                                                                                  |
| `Project::vcs_log(path, limit)`                                                                                | `vcs.log`                                    | API 1.4: newest first, at most 1000 commits, optional file history. Requires `vcs.read` and trust.                                                                                                                                                                                                                                                                                                                                          |
| `Project::vcs_blame(path)`                                                                                     | `vcs.blame`                                  | API 1.4: attribution including unsaved editor text. Requires `vcs.read` and trust.                                                                                                                                                                                                                                                                                                                                                          |
| `Project::build_dependencies(module)`                                                                          | `build.dependencies`                         | API 1.10: the Maven / Gradle dependency graph the IDE resolved, flat, each module a root; nothing is resolved for the call. Requires `build.read` and trust.                                                                                                                                                                                                                                                                                |
| `Project::sdks(kind)`                                                                                          | `build.sdks`                                 | API 1.21: installed interpreters, JDKs, and toolchains visible to the IDE (optional `kind` filter, `active = true` for the project selection). Requires `build.read` and trust.                                                                                                                                                                                                                                                             |
| `Project::set_structure(structure)`                                                                            | `project-structure.set`                      | API 1.24: replaces the Project Structure the plugin contributes (roots, excluded folders, libraries, module JDKs) and applies it without a reopen; never written to the settings file. Requires `project.structure` and trust.                                                                                                                                                                                                              |
| `Project::set_script_libraries(libraries)`                                                                     | `project-structure.set-script-libraries`     | API 1.26: replaces the `.d.ts` / `.js` files, `lib` and global scope the plugin gives JavaScript and TypeScript code without a `tsconfig.json` / `jsconfig.json`; see [Script libraries](#script-libraries-api-126). Requires `project.structure` and trust.                                                                                                                                                                                |
| `Project::artifacts()`                                                                                         | `build.artifacts`                            | API 1.21: deployable Maven/Gradle WAR artifacts from the build model and Project Structure › Artifacts entries (`id`, `origin`, `tool`). Requires `build.read` and trust.                                                                                                                                                                                                                                                                   |
| `Project::vcs_diff(path, against)`                                                                             | `vcs.diff`                                   | API 1.4: disk working tree against HEAD/revision, optionally one file. None outside Git; fails above 4 MiB. Requires `vcs.read` and trust.                                                                                                                                                                                                                                                                                                  |
| `TextEditor::apply_edits(version, edits)`                                                                      | `editor.text-editor.apply-edits`             | One undoable change, only if the document is still at `version` — else `Error::Stale` and nothing changes. `transform_selections` retries once.                                                                                                                                                                                                                                                                                             |
| `Project::root()`, `read_file(path)`                                                                           | `workspace.project`                          | Absolute or project-relative; `..`/symlinks escaping the root are rejected; UTF-8 only, ≤ 16 MiB; unsaved editor contents win; a missing path is `Error::NotFound`.                                                                                                                                                                                                                                                                         |
| `Project::read_files(paths)`                                                                                   | `workspace.project.read-files`               | API 1.27: reads up to 512 paths in order, each as `read_file`; a missing, unreadable, refused or over-16-MiB path is `None`; more than 512 paths or 16 MiB of text total is `Error::Invalid` (split the batch). Requires `project.read`.                                                                                                                                                                                                    |
| `Project::read_bytes(path)`                                                                                    | `workspace.project.read-bytes`               | API 1.5: the exact bytes of a file inside the project (binary content is the point), at most 16 MiB, the file on disk. Same paths and `Error::NotFound` as `read_file`.                                                                                                                                                                                                                                                                     |
| `Project::exists(path)`, `stat(path)`                                                                          | `workspace.project`                          | `exists` covers files and directories, hidden and ignored included, without reading content; `stat` gives kind, size and modified time (`Error::NotFound` for a missing path).                                                                                                                                                                                                                                                              |
| `host::projects()`                                                                                             | `workspace.projects`                         | Every open project (for scheduled work without a window).                                                                                                                                                                                                                                                                                                                                                                                   |
| `Project::vcs_status()`, `vcs_remotes()`, `vcs_fetch()`                                                        | `vcs`                                        | `vcs_remotes` returns `(name, url)` pairs; fetch runs git, so only in trusted projects (call it inside a task).                                                                                                                                                                                                                                                                                                                             |
| `Project::vcs_mark_resolved(path)`                                                                             | `vcs.mark-resolved`                          | API 1.26: marks a conflicted file of the project resolved with its content on disk, as the built-in merge editor's Apply does, and refreshes the window. Requires `vcs.write` and trust; see _Merge editors_.                                                                                                                                                                                                                               |
| `host::pending_commit()`, `host::set_commit_message(revision, text)`                                           | `commit`                                     | The commit being prepared in the calling window and its message; see _Commits_.                                                                                                                                                                                                                                                                                                                                                             |
| `host::subscribe(kind)`                                                                                        | `events.subscribe`                           | For the session, across idle reclaim (an event activates the plugin). Or declare `on-event:<kind>`.                                                                                                                                                                                                                                                                                                                                         |
| `host::call_budget()` → `CallBudget`                                                                           | `call-budget.remaining`                      | API 1.26. Whole milliseconds left for the answer and for execution. Reading the clock never extends a deadline. No capability required.                                                                                                                                                                                                                                                                                                     |
| `host::begin_task(title, cancellable)` → `Task`                                                                | `tasks.begin`                                | Shown with the background tasks; `report`, `is_cancelled`; the call may run 60 s instead of 5 s while it is open; dropping it ends it.                                                                                                                                                                                                                                                                                                      |
| `host::begin_detached_task(id, title)` → `Result<Task, Error>`                                                 | `tasks.begin-detached`                       | API 1.26. Cancellable progress across calls in the original window.                                                                                                                                                                                                                                                                                                                                                                         |
| `host::storage::{get, set, delete, keys}`                                                                      | `storage`                                    | Survives restarts; the instance's memory does not. Deleted on uninstall.                                                                                                                                                                                                                                                                                                                                                                    |
| `host::set_status_item(id, item)`, `remove_status_item`                                                        | `ui`                                         | `text`, `tooltip`, `command` (one of yours, run on click); at most 8; kept while the plugin is idle.                                                                                                                                                                                                                                                                                                                                        |
| `host::set_window_status_item(id, item)`, `remove_window_status_item(id)`                                      | `ui.{set,remove}-window-status-item`         | API 1.4: window-only override; removed on window close or plugin stop; removing falls back to the global item. Click runs its command in that window.                                                                                                                                                                                                                                                                                       |
| `host::set_status_item_menu(id, item, menu)`, `set_window_status_item_menu`                                    | `ui.set-{,window-}status-item-menu`          | API 1.14: the item with a menu that a click opens instead of running its command; actions run declared commands with their argument.                                                                                                                                                                                                                                                                                                        |
| `host::execute_command(id, arg)` → `Option<String>`                                                            | `command-runner.execute`                     | API 1.4: requires high-risk `ide.commands` for IDE actions and other plugins; this plugin's own commands are exempt. Stable IDE action or `plugin.<plugin-id>.<command-id>` in the invoking window. IDE actions return none; plugin commands return their result. Unknown ids are not-found; at most 8 nested calls, no re-entry into a waiting instance.                                                                                   |
| `host::ipc_connect(name)` → `Connection`                                                                       | `ipc.connect`                                | API 1.4: `write(bytes)`, `read(max_bytes, timeout_ms)`, `close()`; requires `ipc:<path>`, at most 8 connections, closed on drop or plugin stop. Runs on the project server in remote projects.                                                                                                                                                                                                                                              |
| `host::secret_set(name, value)`, `secret_delete(name)`                                                         | `secrets.{set,delete}`                       | API 1.4: requires `secrets` and a declared name. Never returns the value.                                                                                                                                                                                                                                                                                                                                                                   |
| `host::begin_loopback(path)` → `Loopback`                                                                      | `auth.begin-loopback`                        | API 1.4: `redirect_uri()`, `wait(timeout_ms)` → raw query or none on timeout. Desktop-only, even for remote projects; no capability. At most 2 listeners; one-shot, closed on timeout, drop or stop. Waiting excludes the call budget.                                                                                                                                                                                                      |
| `host::output_append(channel, text)`, `output_clear`, `output_reveal`                                          | `output.{append,clear,reveal}`               | API 1.4: read-only Output tabs; 32 named channels per plugin, each a 1 MiB UTF-8 ring buffer. Reveal requires the invoking window.                                                                                                                                                                                                                                                                                                          |
| `host::set_context(key, value)`, `remove_context`                                                              | `ui.{set,remove}-context`                    | Sets `plugin.<id>.<key>` for `when` clauses in the window the call came from (`true`, `3.5`, `"text"`; `ContextValue`). Key 1–64 of `A-Za-z0-9_-`, 100 per plugin; gone when the plugin stops.                                                                                                                                                                                                                                              |
| `host::set_console_rules(rules)`                                                                               | `ui.set-console-rules`                       | API 1.12: replaces the plugin's highlight rules for Run and Debug console output (regex, palette colours, styles, whole line or match); no capability. See _Console highlight rules_.                                                                                                                                                                                                                                                       |
| `host::notify(level, title, body)`                                                                             | `ui.show-notification`                       | Balloon in the window the command or events came from (every window otherwise).                                                                                                                                                                                                                                                                                                                                                             |
| `Project::notify(level, title, body, actions)`                                                                 | `ui.notify-project`                          | API 1.5: balloon only in a window of that project (the most recently focused one), with or without an invoking window; see _Notifications with commands_.                                                                                                                                                                                                                                                                                   |
| `host::copy_to_clipboard(text)`                                                                                | `ui.copy-to-clipboard`                       | Copies `text` to the system clipboard. Needs `clipboard`.                                                                                                                                                                                                                                                                                                                                                                                   |
| `host::read_clipboard()` → `ClipboardContent`                                                                  | `ui.read-clipboard`                          | API 1.11: the clipboard's `text` and `image` (PNG bytes), `None` for what it doesn't hold. Needs `clipboard.read`; only in a command the user ran or a view action, else `denied`. See _Reading the clipboard_.                                                                                                                                                                                                                             |
| `host::open_url(url)`                                                                                          | `ui.open-url`                                | Opens an `http://` or `https://` URL in the user's default browser.                                                                                                                                                                                                                                                                                                                                                                         |
| `host::pick(title, items)`, `pick_many`                                                                        | `ui.pick`, `ui.pick-many`                    | Picks key(s) from `PickItem`s, or `None` when dismissed. From a command/event or code-action resolution in its editor window (else `invalid`); waiting is excluded from the budget.                                                                                                                                                                                                                                                         |
| `host::pick_search(title, initial, multiple, search)`                                                          | `ui.pick-search`, `ui.pick-reply`            | API 1.26. Search and page through remote choices in a window command or event. Returns all chosen keys, or `None` on dismissal.                                                                                                                                                                                                                                                                                                             |
| `host::input(prompt, value)`                                                                                   | `ui.input`                                   | A one-line text box pre-filled with `value`; `None` when dismissed. Same rules as `pick`.                                                                                                                                                                                                                                                                                                                                                   |
| `host::input_multiline(prompt, value)`                                                                         | `ui.input-multiline`                         | A multi-line text box pre-filled with `value`; `None` when dismissed; Cmd/Ctrl+Enter confirms. Only from a command or event of a window.                                                                                                                                                                                                                                                                                                    |
| `host::read_key()` → `Option<String>`                                                                          | `ui.read-key`                                | API 1.28: waits for the next key pressed in the calling window's focused editor and returns its DOM `KeyboardEvent.key` (`"a"`, `"Escape"`, `"ArrowUp"`, …), or `None` when the editor loses focus or the prompt closes. The editor does not handle the key; auto-repeat, IME composition and bare modifiers are ignored. Requires `events.input`; same window rules as `pick`, and waiting is outside the budget.                          |
| `host::confirm(title, body)`                                                                                   | `ui.confirm`                                 | OK / Cancel; `true` on OK. Same rules as `pick`.                                                                                                                                                                                                                                                                                                                                                                                            |
| `host::message(kind, title, body)`                                                                             | `ui.message`                                 | API 1.23: info, warning or error dialog with one OK button. OK / Escape succeeds; request or window cancellation returns an error. Same window and budget rules as `confirm`.                                                                                                                                                                                                                                                               |
| `host::locale()`                                                                                               | `ui.locale`                                  | The IDE's UI language as a BCP 47 tag (`en`, `fr`, `zh-CN`); no capability. See _Translations_.                                                                                                                                                                                                                                                                                                                                             |
| `host::appearance()`                                                                                           | `ui.appearance`                              | API 1.26: `Light` or `Dark`, the active theme's appearance as HTML views get it in `data-theme` (High Contrast is `Dark`); follows theme and OS changes; no capability.                                                                                                                                                                                                                                                                     |
| `host::log(level, msg)`                                                                                        | `log`                                        | IDE log, tagged with the plugin id. `eprintln!` output is logged too and shown when the plugin crashes.                                                                                                                                                                                                                                                                                                                                     |
| `Project::find_files(glob, limit)`                                                                             | `workspace.project.find-files`               | Project-relative glob (`**/*Mapper.xml`); honours `.gitignore`; at most `limit` paths. Stops before the call deadline and returns an error instead of trapping when cancelled or timed out.                                                                                                                                                                                                                                                 |
| `Project::symbols(query, limit)`                                                                               | `workspace.symbols`                          | New in 1.3; `project.read`. Fuzzy in-memory search (no LSP): name, camelCase kind, container and UTF-16 location. Queries ≤ 256 UTF-8 bytes; limits capped at 1000. Snapshot notes below.                                                                                                                                                                                                                                                   |
| `host::publish_diagnostics(path, items)`                                                                       | `diagnostics.publish`                        | Replaces this plugin's problems for the file (editor squiggles and the Problems view); an empty list clears them.                                                                                                                                                                                                                                                                                                                           |
| `host::fetch(request)` → `{status, headers, body}`                                                             | `net.fetch`                                  | See _Network_.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `host::start_fetch(request, timer)` → `PendingResponse`                                                        | `net.start`                                  | API 1.26: `id()`, `poll()`, `cancel()`; the plugin keeps serving calls while the request is in flight. See _Network_.                                                                                                                                                                                                                                                                                                                       |
| `host::fetch_with_options(request, options)`                                                                   | `net.fetch-with-options`                     | API 1.28: `HttpOptions::follow_redirects(false)` returns a `3xx` instead of following it; also `fetch_stream_with_options` and `start_fetch_with_options`. See _Network_.                                                                                                                                                                                                                                                                   |
| `host::program_state(program, project)` → `ProgramState`                                                       | `process.program-state`                      | API 1.26. Check the effective `process:` approval without starting anything or prompting.                                                                                                                                                                                                                                                                                                                                                   |
| `host::approve_program(program)` → `ProgramState`                                                              | `process.approve-program`                    | API 1.26. Ask the user to approve a newly installed executable for an already granted permission.                                                                                                                                                                                                                                                                                                                                           |
| `Project::run_process(program, args, stdin)` → `{code, stdout, stderr}`                                        | `process.run`                                | Only the pinned program of a `process:` grant; runs in the project root of a trusted project; up to 16 MiB of stdout (fails if exceeded); killed when the call is cancelled or times out.                                                                                                                                                                                                                                                   |
| `host::run_command(cmd, project, stdin)` → `{code, stdout, stderr}`                                            | `process.run-command`                        | API 1.3: same limits as `run_process`, with append-only environment variables; needs the pinned `process:<program>` grant.                                                                                                                                                                                                                                                                                                                  |
| `host::start(cmd, project)` → `Child`                                                                          | `process.start`                              | API 1.3: `poll(max_bytes)`, `write(text)`, `close_stdin()`, `wait(timeout_ms)`, `kill()`; at most 8 handles; dropping one kills its process.                                                                                                                                                                                                                                                                                                |
| `host::refresh_view(view)`                                                                                     | `views.refresh`                              | The view (or custom editors) render again; call it when the content changed.                                                                                                                                                                                                                                                                                                                                                                |
| `host::reveal_view(view)`                                                                                      | `views.reveal`                               | Brings one of your declared `[[contributes.views]]` to the front in the calling window.                                                                                                                                                                                                                                                                                                                                                     |
| `host::reveal_view_at(view, path, range)`                                                                      | `views.reveal-at`                            | API 1.28: opens a declared `popup = true` dialog anchored to `range` in `path` when that file's editor is visible in the invoking window (or moves it there if already open), falling back to the centred popup otherwise. Interactive window calls only.                                                                                                                                                                                   |
| `host::set_view_badge(view, badge)`                                                                            | `views.set-badge`                            | API 1.21: sets (`Some`) or clears (`None`, `""`, `"0"`) the stripe badge of one of your declared `[[contributes.views]]` in the invoking window; no capability required. At most 4 characters (longer values fail with `Invalid`); numeric strings above 99 render as `"99+"`. Cleared on disable, reload, or uninstall, and follows _Show tool window badges_.                                                                             |
| `host::post_view_message(view, text)`                                                                          | `views.post-message`                         | To the script of the view's `html` body.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `host::open_terminal(title, program, args)`                                                                    | `views.open-terminal`                        | A terminal tab in the invoking window running the approved `process:<program>` in the project root: output that keeps coming, interactive sessions.                                                                                                                                                                                                                                                                                         |
| `host::register_run_target(project, target)`                                                                   | `run-targets.register`                       | API 1.4: project-scoped, read-only argv wrapper; requires its process grant, executable pin and project trust; remote projects run on the server.                                                                                                                                                                                                                                                                                           |
| `host::unregister_run_target(project, id)`                                                                     | `run-targets.unregister`                     | Withdraw this plugin's target; remembered prompt answers remain.                                                                                                                                                                                                                                                                                                                                                                            |
| `host::start_run(config, args, debug)`                                                                         | `run.start`                                  | API 1.4: start an owned configuration in this window's Run tool window; returns an id, followed by `run-started` (API 1.21) and `run-exited`. Approved `process:` program; commands/events only.                                                                                                                                                                                                                                            |
| `host::start_run_with_options(config, args, options)`                                                          | `run.start-with-options`                     | API 1.18: start an owned configuration with `RunStartOptions` (`debug` and optional per-launch `output_mode`); user-saved override wins over `options.output_mode`, which wins over plugin default.                                                                                                                                                                                                                                         |
| `host::stop_run(id)`                                                                                           | `run.stop`                                   | API 1.21: stop an active run started from one of this plugin's own configurations (by operation id or run id).                                                                                                                                                                                                                                                                                                                              |
| `host::upsert_run_configuration(draft)`                                                                        | `run.upsert-configuration`                   | API 1.21: create or update a saved configuration of one of this plugin's own `[[contributes.runConfigTypes]]` in the invoking window; returns the saved configuration id.                                                                                                                                                                                                                                                                   |
| `host::open_edit_configurations(config_id)`                                                                    | `run.open-edit-configurations`               | API 1.21: open the Run/Debug Configurations dialog in the invoking window, optionally selecting `config_id`.                                                                                                                                                                                                                                                                                                                                |
| `host::refresh_run_configurations(project)`                                                                    | `run.refresh-configurations`                 | API 1.24: ask the IDE to asynchronously re-list this plugin's dynamic run configurations (`Some(&project)` for a specific trusted project, `None` for the invoking window's trusted project or all matching open trusted projects without a window). Requires `[[contributes.runConfigurations]]` (returns `Invalid` otherwise) and no extra capability; rapid repeated calls are coalesced.                                                |
| `host::open_terminal_session(key, title, cmd)`                                                                 | `views.open-terminal-session`                | API 1.4: keyed, pinned terminal in this window, append-only env; returns its operation id and later `terminal-exited`.                                                                                                                                                                                                                                                                                                                      |
| `host::open_terminal_session_in(key, title, cmd, cwd)`                                                         | `views.open-terminal-session-in`             | API 1.18: the same, started in `cwd`, a directory of the project relative to its root.                                                                                                                                                                                                                                                                                                                                                      |
| `host::write_terminal(key, text)`                                                                              | `views.write-terminal`                       | API 1.4: write only to this plugin's still-running terminal in this window; trusted project, commands/events only.                                                                                                                                                                                                                                                                                                                          |
| `host::open_content_tab(tab)`                                                                                  | `views.open-content-tab`                     | API 1.4: the shared content editor protocol, without a web view; actions arrive as `content-tab-action`.                                                                                                                                                                                                                                                                                                                                    |
| `host::reply_content_tab(request_id, reply)`                                                                   | `views.reply-content-tab`                    | API 1.4: reply to an owned action in the originating window. No capability; commands/events only.                                                                                                                                                                                                                                                                                                                                           |
| `host::open_diff(diff, file_name)`                                                                             | `views.open-diff`                            | API 1.7: two texts in the invoking window's diff viewer; `file_name` (at most 256 characters) picks the highlighting. Commands/events only; each side at most 8 MiB (earlier hosts: 1 MiB), a larger side fails with `Invalid("diff too large: …")`.                                                                                                                                                                                        |
| `host::open_file_diff(diff, file_name)`                                                                        | `views.open-file-diff`                       | API 1.10: `open_diff` where a side may be `None` (the file doesn't exist there: added or deleted); the viewer shows the other side alone. Both `None` fails with `Invalid`.                                                                                                                                                                                                                                                                 |
| `host::open_file_diff_at(diff, file_name, line, side)`                                                         | `views.open-file-diff-at`                    | API 1.24: `open_file_diff` scrolled to zero-based `line` of `side` (`ReviewSide::Left` / `Right`); a line past the end shows that side's last line.                                                                                                                                                                                                                                                                                         |
| `RunConfigurations::configurations(root)`                                                                      | export `run-configurations.configurations`   | API 1.4: optional `plugin-run-configurations` world; SDK registration `run_configurations`. Full project list, refreshed on configuration listing.                                                                                                                                                                                                                                                                                          |
| `LaunchConfigurations::launch_configurations(root)`                                                            | export `launch-configurations`               | API 1.9: optional `plugin-launch-configurations` world; SDK registration `launch_configurations`. The same list with `env` and `debugger`; preferred over `run-configurations`.                                                                                                                                                                                                                                                             |
| `ExecutionConfigurations::execution_configurations(root)`                                                      | export `execution-configurations`            | API 1.18: optional `plugin-execution-configurations` world; SDK registration `execution_configurations`. Adds a default `output_mode` (`Pipes` or `Pty`); preferred over `launch-configurations` and `run-configurations`.                                                                                                                                                                                                                  |
| `RunConfigurationCompletion::complete(project, config, field, text, caret)`                                    | export `run-configuration-completion`        | API 1.18: optional `plugin-run-configuration-completion` world; SDK registration `run_configuration_completion`. Completes the Arguments field (`field = "arguments"`) of the plugin's own configurations; items replace a UTF-16 range; 200 items, 300 ms.                                                                                                                                                                                 |
| `TestResults::parse(config, chunk)`                                                                            | export `test-results.parse`                  | API 1.4: optional `plugin-test-results` world; SDK registration `test_results`. Bounded output batches for `framework = "plugin"`; failures use built-in parsers.                                                                                                                                                                                                                                                                           |
| `TestResults::select_tests(config, tests)`                                                                     | export `test-results.select-tests`           | API 1.4: full replacement argv for test-tree name paths, or `None` when unsupported (the SDK default). Enables rerunning failed tests and running tree selections.                                                                                                                                                                                                                                                                          |
| `host::open_location(path, line, column)`                                                                      | `views.open-location`                        | Opens a file inside the project in an editor of the invoking window, the caret at `line`/`column` (0-based, UTF-16): a view's links to code. Needs `project.read`.                                                                                                                                                                                                                                                                          |
| `host::setting(key)`, `setting_bool`, `setting_string`, `setting_number`                                       | `settings.get`                               | The user's value (project over global) or the schema's default.                                                                                                                                                                                                                                                                                                                                                                             |
| `host::open_settings(page)`, `open_permissions()`                                                              | `settings.open`, `settings.open-permissions` | API 1.19: Settings at the plugin's node (`None`) or one of its pages; at its permissions in Settings › Plugins. Commands and events only.                                                                                                                                                                                                                                                                                                   |
| `host::fork_agent_session(agent, session_id, cwd)` → `String`                                                  | `agents.fork-session`                        | API 1.18: fork a recorded native agent session (`claude`, `codex`, or `copilot`) into a new task in the invoking window's project, returning the new task id. Requires the `agents` capability and project trust; the session must belong to the project and have been recorded in `cwd`. The host builds the fork invocation; Claude forks under a host-chosen id, while Codex and Copilot assign their own. See _Forking agent sessions_. |
| `host::start_agent_task(task)` → `String`                                                                      | `agents.start-task`                          | API 1.21: create a new task in the invoking window's project, returning its id. The task is unsent: it opens in the Agents window with the provider selected and the prompt prefilled, focused, for the user to review and send. `task.fork` continues a recorded session exactly like `fork-session`. Requires the `agents` capability and project trust. See _Forking agent sessions_.                                                    |
| `host::agent_usage_limits(provider)` → `Vec<AgentUsageLimit>`                                                  | `agents.usage-limits`                        | API 1.24: read the latest usage-limit windows reported by `provider` in a session for the configured account (without polling upstream endpoints). Returns an empty list when none were reported or after sign-out / account change. Subscribe to `agent-limits-changed` (JSON `{provider}`) to be notified of updates. Requires `agents.limits`.                                                                                           |

`Project::symbols` reads the current in-memory index: results may be partial
while indexing, and locations can lag unsaved edits. Normal saves and filesystem
changes update the index in the background. Results are confined to the project's
root, with normal exclusions; external content roots and updates through escaping
symlinks are excluded. Search honours the current call's cancellation and deadline.
Empty queries and zero limits return no symbols; a closed project returns
`Error::NotFound`.

Type resolution and member queries remain deferred to the asynchronous API 2.0
model. Providers can select their project with `host::project_of(&doc.path)` and
call `symbols` synchronously; `crates/ide-plugin/tests/fixtures/symbols` demonstrates
a definition provider. `MockHost::set_symbols(root, symbols)` replaces a test
snapshot; its mock uses case-insensitive substring matching rather than fuzzy ranking.

Both process APIs only add environment variables. A key already in the prepared child
environment (including the login-shell `PATH`) fails with an error naming the key;
variables are never replaced or removed. Names compare case-insensitively on Windows.
At most 64 entries are allowed: nonempty names up to 256 bytes without `=` or NUL,
and values up to 4 KiB without NUL. The approved file still decides what runs.

Unpolled child output keeps the last 1 MiB per stream; each read is capped at 1 MiB
and preserves complete characters. Disabling, unloading, reclaiming or stopping a
plugin ends its children, as does closing the window that started them.

`run-command` receives an optional string argument: `executeAction("plugin.<plugin id>.<command id>", "arg")`
from another feature. `ctx.selected_paths()` lists the files and folders a Project view, editor tab, `changes.context` or `git.log.changes.context` menu ran the command on (the argument is the first of them). A shortcut for a `projectView.context` resource command also receives the selected paths while the Project view has focus. Without a supplied selection, the list is empty. No capability is needed. For Git menus (`git.branches.popup`, `git.branch.context`, and API 1.26 `git.log.context`), `ctx.git_action_context()` returns the captured repository roots and optional branch under `vcs.read`, and `ctx.git_action_commits()` (`invocation.git-action-commits`, API 1.26) returns the selected commits (`repository`, full lowercase `hash`, `subject`) in display order (newest first).

### Searching beyond a fixed list (API 1.26)

Use `host::pick_search` in a window command or event when only the plugin can
look up more candidates. For a fixed list, keep using `pick` or `pick_many`.

```rust
let chosen = host::pick_search("Reviewers", &recent, true, |text, cursor| {
    let page = directory.search(text, cursor)?;
    Ok(PickPage {
        items: page.people.iter().map(|p| PickItem::new(&p.id, &p.name)).collect(),
        next: page.next_cursor,
    })
})?;
if let Some(keys) = chosen {
    set_reviewers(keys)?;
}
```

The initial list contains candidates, not preselected answers. The host
filters loaded items immediately and requests a page after a pause in typing
a non-empty query. Return stable keys across queries (up to 5,000 distinct
keys per session). A continuation is passed back on **Load more**. Errors
are shown for retry, so use user-facing messages without secrets. In a
multi-select picker, Enter toggles the active row and Ctrl/Cmd+Enter confirms
all checked keys, even hidden ones. Escape returns `None`.

The SDK drives `ui.pick-search` and `ui.pick-reply` on the same plugin call.
Only time waiting for the user is excluded from its budget. Lookups use the
plugin's existing permissions. Superseding a query cancels its HTTP request
and discards late results. In SDK tests, queue lookups with `queue_pick_query`
before `answer_next_prompt`. See the `pick-at` fixture's `pick-search` command.

### Reading a file's bytes

`read_file` decodes: a PDF, an image or an archive is not valid UTF-8 and fails,
and what a web custom editor sees through `document.get()` is text only. API 1.5
adds the two ways to the bytes:

- `Project::read_bytes(path)` (needs `project.read`) returns the exact bytes of
  a file inside the project, at most 16 MiB like `fs::read_bytes`. The paths and
  errors follow `read_file` (absolute or project-relative, paths leaving the
  root are refused, a missing path is `Error::NotFound`); the file is read from
  disk, so unsaved editor contents don't apply.
- `document.bytes()` in a web custom editor's `window.openidea` resolves with
  the bytes of the file the editor was opened on (at most 64 MiB, like
  `openFile()`), so the page can render it without the plugin reading the file
  for it. Read-only: a binary document has no text to edit.

```rust
let bytes = project.read_bytes(&doc.path)?;  // the PDF's exact bytes
```

For a large or growing file, `host::fs::read_range(path, offset, max)`
(`fs.read-range`, API 1.23) reads up to 16 MiB per call from disk using the
same grants as `fs::read_bytes`. Each result includes the byte offset, the
bytes read and the size of the opened file before reading. At or past EOF,
the result has no bytes and its offset equals that size.

For a large replacement (API 1.28), capture `host::fs::source_version_of(source)`
before scanning and recheck its revision before showing the preview. Start
`host::fs::begin_write(source, &version.revision, target)` only after confirmation.
The source needs read access and the target needs write access. Pass the source
path again to replace it or a path from `pick_file` for Save As. The session's
`copy_range(offset, length)` copies original bytes on the host and `append(bytes)`
adds up to 16 MiB at a time. `host::fs::commit(session)` publishes exactly that
sequence. On `Error::Stale`, rescan before retrying. See the
[private-dir fixture](../crates/ide-plugin/tests/fixtures/private-dir/src/lib.rs).

### Requests to a language server (API 1.9)

A plugin can ask a language server the IDE already runs for the server's own
data: `rust-analyzer/expandMacro`, a framework server's route list. Declare
`lsp:<server>` (high risk: the server reads and changes the project's files on
the plugin's behalf), where `<server>` is the `name` of the
`[[language-servers]]` entry in the language definition:

```toml
engines.openidea = "^1.9"

[capabilities]
required = ["lsp:phoxite"]
```

```rust
let project = inv.project().ok_or("no project")?;
let routes = project.language_server_request("phoxite", "phoxite/laravel/routes", Some("{}"))?; // JSON
project.language_server_notify("phoxite", "phoxite/refresh", None)?;
```

| SDK                                                        | WIT                                    | Notes                                        |
| ---------------------------------------------------------- | -------------------------------------- | -------------------------------------------- |
| `Project::language_server_request(server, method, params)` | `language-servers.request(project, …)` | The result as JSON; `params` is JSON or none |
| `Project::language_server_notify(server, method, params)`  | `language-servers.notify(project, …)`  | No answer is awaited                         |

- Only the server's own methods pass. `initialize`, `initialized`, `shutdown`,
  `exit`, anything starting with `$/` and any method whose first segment is an
  LSP namespace (`textDocument`, `workspace`, `window`, `notebookDocument`,
  `callHierarchy`, `typeHierarchy`, `completionItem`, `codeAction`, `codeLens`,
  `documentLink`, `inlayHint`, `workspaceSymbol`, `client`, `telemetry`) are
  `invalid`: a plugin can't touch document sync, the features the IDE asks for
  itself or the server's lifecycle.
- The call never starts a server: one that is not running for the project is
  `not-found`. The server's own error is `failed` with its message.
- The request ends with the invocation's cancellation and time budget. A method
  is at most 256 bytes, params at most 1 MiB.
- The project must be trusted; otherwise the call is `denied`.

#### Commands a server hands to the client

A server's code lens, code action or inlay hint can carry a command the server
does not execute itself (it is not in its `executeCommandProvider`): the client
is meant to. A plugin claims such a command in its manifest, and the IDE runs
the plugin's own command instead of failing with "no language server provides
command":

```toml
[[contributes.commands]]
id = "model-view"
title = "Show the Eloquent Model"

[[contributes.serverCommands]]
server = "phoxite"            # the server whose results carry the command
command = "laravel.modelView" # the command name in the server's result
run = "model-view"            # this plugin's command
```

- `run` gets the command's `arguments` array as JSON in `arg`, in the window and
  editor where the lens or action was activated.
- The manifest must declare `lsp:<server>`, and the claim counts only while the
  plugin holds that grant.
- A command listed in the server's `executeCommandProvider` still goes to the
  server.
- When two installed plugins claim the same `server` and `command`, the first
  one loaded keeps it and the conflict is logged.

In tests, `MockHost::set_language_server_response(server, method, json)` makes
a server run and answer, and `language_server_requests()` /
`language_server_notifications()` list what the plugin sent.

### Build dependency graph (API 1.10)

A plugin can read the Maven / Gradle dependency graph the IDE already resolved
for its Dependency Analyzer: resolved versions, conflicts, omitted duplicates
and managed versions, and so "why is this artifact here". Declare `build.read`
(low risk):

```toml
engines.openidea = "^1.10"

[capabilities]
required = ["build.read"]
```

```rust
let project = inv.project().ok_or("no project")?;
let graph = project.build_dependencies(Some("com.example:app"))?; // or None: every module
for (i, node) in graph.iter().enumerate() {
    if node.status == DependencyStatus::OmittedForConflict {
        // Walk `parent` up to the module to see who asked for the losing version.
        let path: Vec<_> = std::iter::successors(Some(i), |&i| graph[i].parent.map(|p| p as usize))
            .map(|i| format!("{}:{}", graph[i].group, graph[i].artifact))
            .collect();
        host::log(LogLevel::Info, &path.join(" <- "));
    }
}
```

| SDK                                   | WIT                                         | Notes                                                                                                                      |
| ------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `Project::build_dependencies(module)` | `build.dependencies(project, module)`       | A flat `list<dependency-node>`, modules first                                                                              |
| `Project::sdks(kind)`                 | `build.sdks(project, kind)`                 | API 1.21: `list<sdk-info>` installed SDKs/toolchains, optional `kind` filter                                               |
| `Project::set_structure(structure)`   | `project-structure.set(project, structure)` | API 1.24: replaces the plugin's Project Structure contribution; empty clears it                                            |
| `Project::set_script_libraries(libs)` | `project-structure.set-script-libraries`    | API 1.26: replaces the script libraries for JavaScript and TypeScript code; empty clears them                              |
| `Project::artifacts()`                | `build.artifacts(project)`                  | API 1.21: `list<artifact-info>` build-model WAR modules and Project Structure › Artifacts entries (`id`, `origin`, `tool`) |

- WIT records can't nest, so the graph is a flat list. Each module is a root
  (`parent` none, empty `scope`) — a Maven module by its `groupId:artifactId`, a
  Gradle project by its path (`:app`, `group` empty) — followed by its tree;
  `parent` is the index of the occurrence that brings a node in.
- `module` is a Maven module's `groupId:artifactId` or a Gradle project's path
  (`:` for the root project); `None` returns every module of the project's
  builds. An unknown module is `not-found`.
- `status`: `resolved`; `omitted-for-conflict` (`version` is the version that
  won, `requested-version` the one this occurrence asked for);
  `omitted-for-duplicate` (listed with its dependencies elsewhere: Maven's
  duplicates and cycles, Gradle's `(*)`); `version-managed` (Maven
  `<dependencyManagement>`, a Gradle platform or constraint supplies the
  version; `requested-version` is the declared one, if any). `scope` is the
  Maven scope or the Gradle configuration.
- Nothing is resolved for the call. Maven trees are those of the last Reload in
  the Maven tool window (with the occurrences Maven omitted); before one, or
  after a POM changed, only the declared dependencies. Gradle trees are the
  configurations the Dependency Analyzer has read for that project, kept until a
  build file changes; before that the module has only its own node.
- At most 100,000 nodes per call (else `failed`: ask for one module). The
  project must be trusted; otherwise the call is `denied`.

In tests, `MockHost::set_build_dependencies(nodes)` sets the graph that
`build_dependencies(None)` returns; a module narrows it as the IDE does.

### Reading the clipboard (API 1.11)

A command can work on what the user just copied: turn a `curl` command from the
browser's DevTools into request code, or upload a screenshot and insert its
link. Declare `clipboard.read` (medium risk; `clipboard` only writes):

```toml
engines.openidea = "^1.11"

[capabilities]
required = ["clipboard.read"]
```

```rust
let clip = host::read_clipboard()?;
if let Some(png) = clip.image {
    // upload `png`, then insert the link
} else if let Some(text) = clip.text {
    // convert `text`
}
```

- `text` is the plain text; `image` an image (a screenshot) as PNG bytes. Both
  `None` when the clipboard holds neither (`ClipboardContent::is_empty`). Text
  or an image over 16 MiB fails the call.
- Only calls the user started read it: a command (from the palette, a menu, a
  shortcut, a notification button, a code lens) and a view's actions (buttons,
  tree and table clicks, fields). Event handlers (content tab buttons
  included, which arrive as events), scheduled and background work, provider
  calls, web view messages and a command another plugin ran through
  `command-runner` get `denied`, so a plugin can't read the clipboard behind
  the user's back.
- The clipboard is that of the user's computer. In a remote project the plugin
  runs on the server, so the IDE asks the user first; refusing is `denied`.
- Web views keep reading `navigator.clipboard` with `clipboard`.

In tests, `MockHost::set_clipboard(text, image)` sets what is read, and
`MockHost::set_unattended(true)` makes the calls fail as an event handler's do.

### Console highlight rules (API 1.12)

A plugin can colour lines of Run and Debug console output, as Grep Console does
in IDEA: the rule list, its editor, import and export live in the plugin, and
the IDE applies the rules when it shows the output. The plugin never reads the
console, so the call needs no capability. Rules apply in every window, to the
program's stdout and stderr, not to the lines the IDE prints itself.

```rust
host::set_console_rules(&[
    ConsoleRule::new(r"\[AUDIT\]").foreground("bright-yellow").style("bold").whole_line(),
    ConsoleRule::new(r"JOB-\d+").foreground("cyan").style("underline"),
    ConsoleRule::new(r"^\[service-b\]").ignore_case().foreground("magenta").whole_line(),
])?;
```

| SDK                                                 | WIT                           | Notes                                          |
| --------------------------------------------------- | ----------------------------- | ---------------------------------------------- |
| `host::set_console_rules(rules)`                    | `ui.set-console-rules(rules)` | Replaces the plugin's list; `&[]` removes it   |
| `ConsoleRule::new(pattern)` and its builder methods | `record console-rule`         | `enabled`, match-only and case-sensitive first |

- **Order.** The first enabled whole-line rule that matches a line styles it,
  and the colour of its log level (_Settings › Build, Execution, Deployment ›
  Console_) no longer applies; a line no rule matches keeps its level colour.
  Every enabled match-only rule styles its matches on top, an earlier rule
  winning where matches overlap. Rules of several plugins apply in plugin id
  order. A disabled rule keeps its place in the list.
- **Style.** `foreground` and `background` are console palette names: `black`,
  `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white` and their
  `bright-` forms, shown in the colour scheme's Console Colors. `styles` are
  `bold`, `italic`, `underline`, `strikethrough` and `dim`. Unknown names are
  ignored, so a plugin can use names a newer IDE adds. Where a rule sets a
  colour or style, it replaces the one the program printed (ANSI); find matches
  stay on top.
- **Patterns.** At most 100 rules of at most 512 bytes each. A pattern uses the
  syntax Rust's `regex` and JavaScript share, as file icon patterns do (_File
  icon themes_): no inline flags (use `ignore_case`), named groups, lookaround,
  backreferences, `\A`, `\z`, `\p{…}` or POSIX classes. The windows match with
  JavaScript, whose engine backtracks, so the host refuses a pattern that could
  take long on a long line: a repeated group (`(a+)+`, `(\w|\w\w)*`) or two
  repetitions that can match the same text (`.*a.*b`, `\w+\w+!`). A repetition
  the next part can't start inside is fine (`\d+\.\d+`, `.*ERROR.*`, `[^(]*\(`).
  A pattern starting with `^` tries one start instead of every position, so it
  may have one more such repetition (`^.*a.*b`). Rules see the first 2000
  characters of a line.
- An invalid rule fails the call with `invalid` (naming the rule's index) and
  keeps the previous list. The rules go away when the plugin stops, not when it
  is reclaimed while idle.

In tests, `MockHost::console_rules()` returns the last list set. The mock checks
the count and pattern length only, not the complexity.

### Console links and run output (API 1.21)

**Links.** `host::set_console_links(&[ConsoleLinkRule])` (WIT
`ui.set-console-links`) turns matches of each rule into a link in Run and Debug
console output, the way IDEA's console filters do. Clicking one runs the rule's
`command`, which must be one the plugin declares under
`[[contributes.commands]]`, with the JSON argument
`{ "text": <the match>, "line": <the whole line>, "argument": <the rule's argument or null> }`.

```rust
host::set_console_links(&[
    ConsoleLinkRule::new(r"sqlId=\w+", "show-sql").tooltip("Show the SQL").style("underline"),
])?;
```

Patterns, colours and styles follow the highlight rules above (at most 100
rules, the shared regex syntax, palette colour names). A built-in link (a file
path or URL) wins where a plugin match overlaps it. Like highlight rules, links
need no capability and go away when the plugin stops; `&[]` removes them.

**Output.** A plugin granted the `run.output` capability that subscribes to
`EventKind::RunOutput` receives `run-output` events (JSON
`{ runId, configId, stream, text }`) for runs and debug sessions started in
trusted projects. For a run, `runId` is `run-<n>`, `configId` its
configuration and `stream` `stdout`, `stderr` or `system`; for a debug session,
`runId` is `debug-<n>`, `configId` is null and `stream` is the debug adapter's
output category (`stdout`, `stderr`, `console`, …). Each chunk is
cut to 16 KiB. Runs started before any plugin subscribed are not followed, and a
run whose plugin never subscribes costs nothing.

### Run metrics

Request `run.metrics` and subscribe with
`host::subscribe(EventKind::RunMetrics)?` or
`activation = ["on-event:run-metrics"]`. The host samples programs started in
a trusted project while at least one plugin subscribes. The program can
belong to the IDE or another plugin. No process access is required.

Decode the `data` of each `Event::Other` with kind `"run-metrics"` as a
`RunMetricsEvent`. A sample with a child process looks like this.

```json
{
  "event": "sample",
  "id": "run-7",
  "kind": "run",
  "atMs": 1766331000000,
  "truncated": false,
  "processes": [
    {
      "pid": 4100,
      "parentPid": 4000,
      "name": "cargo",
      "residentBytes": 21000000,
      "cpuPercent": null,
      "threads": 4
    },
    {
      "pid": 4180,
      "parentPid": 4100,
      "name": "metrics",
      "residentBytes": 3100000,
      "cpuPercent": 37.5,
      "threads": 5
    }
  ]
}
```

Group events by their opaque `id`. Concurrent runs have different ids and a
restart gets a new one. Each event carries `kind` (`run` or `debug`) and
`atMs` (milliseconds since the Unix epoch). Even a late subscriber gets
`started` before its first `sample`. The host sends `ended` when the run or
debug session ends, even if some children are still running. Revoking the
grant stops delivery immediately.

The host tracks up to 32 runs and debug sessions combined per window and
samples at most once per second. Only `sample` carries `processes` and
`truncated`. Your plugin chooses which rows to chart or add together.

**Reading a sample.** The first row is the process the IDE started, or
the local debuggee. After a Go build hands off to the program, that
program becomes the root. Descendants follow in breadth-first order, by
ascending pid at each depth. Other owned processes follow by ascending
pid. If the root is missing from the snapshot, the array is empty.
After Stop, rows keep coming while the root process shuts down. Once it
exits, samples are empty until the rest of the run or debug session exits.

The host sends at most 64 rows. It sets `truncated` when more processes
belong to the run or Windows returned a partial job list. A sum of those
rows may miss work.

- `pid` and `parentPid` are OS process ids. The parent id can be `null`.
  The OS can reuse a pid after exit. One CPU reading can then be wrong.
- `name` is the executable's file name without a trailing ` (deleted)`.
  If the host cannot read it, it uses the process listing's name, which
  Linux can shorten to 15 bytes. If neither is available, `name` is
  `null`. On Windows, keep the `.exe` extension and compare names without
  regard to case. The event includes no paths, arguments or environment.
- `residentBytes` measures resident memory in bytes. `threads` counts OS
  threads. `cpuPercent` measures CPU time between readings as a percentage
  of one core, so it can exceed 100. It is `null` on the first reading of
  each process and after a pause. Any unavailable counter is `null`.
  Zero is a measured value.

Later minor versions may add fields to a sample or row and introduce
new event values. Ignore unknown fields and events. Row order, the
root-first rule and the meaning of `null` stay the same.

**Which processes appear.** Runs must be local to the project host, which
is the server in a remote project. The host skips runs on separate Docker,
WSL or SSH targets. For Gradle, expect the client. Work started by a
separate daemon can run outside the tree.

- Linux and macOS include descendants and, when the root leads its own
  process group, other members of that group. A process that leaves the
  group and loses its parent link can escape the sample.
- Windows includes members of the run's job. A debug session includes
  only the debuggee and its descendants in the session's job. Processes
  started through WMI or an external COM server can escape the job, as
  can children started before the host assigns the parent to the job.
  Without a job, including elevated runs and debug sessions, only the
  root or debuggee appears.
- Processes running as another user can still appear. Linux often lets
  the host read their counters even when it hides the executable path.
  macOS or Windows may restrict access to those counters.

**Debug.** The adapter must report a local process ID. Children of a local
launch qualify too, unless an ancestor is remote. For a child that specifies
`processId` or a direct attach, the reported ID must match the requested
one. If the root session is an attach, its children report nothing.

The host samples eligible child sessions that report their own process,
and whether Node child sessions report one depends on the adapter.
A child session's processes can also appear in its parent session's
samples, so sum the rows of one series, not of every series.

See the [sample plugin](../crates/ide-plugin/tests/fixtures/run-metrics).

### Forking agent sessions (API 1.18)

`host::fork_agent_session(agent, session_id, cwd)` (`agents.fork-session`) continues a
recorded native agent session as a new task in the invoking window's project, returning
the task id. `agent` is a native provider (`claude`, `codex`, or `copilot`); `session_id` is the
recorded session's canonical UUID; `cwd` must be the directory the session was recorded
in. The host validates all three against its own session discovery (the same list Import
Sessions shows) and builds the agent's fork invocation itself, naming the fork's session id
for Claude while Codex and Copilot assign their own - a plugin never supplies CLI arguments. The new task
starts ready; its first turn continues the recording as the agent's own fork, leaving the
original session unchanged.

Requires the `agents` capability (granted like other capabilities, listed separately with
its purpose) and a trusted project. Without the grant the call returns `error::denied`.
An unknown session, a malformed id, a session another task already holds, or a `cwd` that
does not match the recording is an invalid or not-found error, not a fork.

API 1.21 adds `host::start_agent_task(&NewTask)` (`agents.start-task`): a new task in the
invoking window's project, returning its id. The host does not send the prompt. The task is
created unsent and opens in the Agents window with the provider selected and the prompt in
its message field, focused, for the user to review and send. `NewTask` carries `provider`,
`prompt` and an optional `fork` (`RecordedSession { session_id, cwd }`); with `fork`, the
recorded session is validated and continued exactly as `fork_agent_session` does, the host
building the invocation itself. The same `agents` capability and a trusted project are
required; without the grant the call returns `error::denied`.

### Database table menus and schema inspection (API 1.20)

With `engines.openidea = "^1.20"`, contribute a command to
`database.table.context` to receive a JSON string `{ "tables": [...] }`.
Each selected table has `sourceId`, nullable `catalog`, `schema`, `table`, `kind`
and `driver`; no connection settings or credentials are passed. Conditions can
use `databaseDriver`, `databaseObjectKind`, `databaseSchema`, `databaseTable`
and `databaseSelectionCount`; each selected table must match.

Declare the separate medium-risk `database.schema` capability and call
`Project::database_table_schema(&DatabaseTableRef)` (`database.describe-table`).
It reads columns, indexes, foreign keys and comments from an already connected
source in a trusted project, including user-created sources. It returns no row
data or credentials and cannot execute SQL or connect sources. Source ownership
management continues to require `database.sources` independently. Requests are
cancellable, bounded by the I/O timeout and limited to 4096 entries per collection.
See the [database guide](../docs/en/plugins/guides/database.mdx) for a complete manifest
and Rust example; generating files additionally requires `project.write`.

API 1.21 extends `database` with schema discovery under `database.schema`:

- `Project::connected_data_sources()` (`database.connected-sources`): non-secret identity of currently connected project sources in the invoking window.
- `Project::database_schemas(source_id)` (`database.list-schemas`): schemas of an already-connected source.
- `Project::database_tables(source_id, schema)` (`database.list-tables`): table/view summaries (`name`, `kind`, `comment`) of an already-connected schema.

API 1.21 also adds SQL statement execution under the separate high-risk `database.query` capability in trusted projects:

- `Project::database_execute_query(source_id, sql, max_rows)` (`database.execute-query`): runs SQL on an already-connected source (clamping `max_rows` to `1..=1000`, cell text to `8192` UTF-16 units, honoring `read_only` sources, cancellation, and I/O timeout). Neither schema discovery nor query execution ever connects a disconnected source or returns credentials.

### Syntax decorations (API 1.20)

With `engines.openidea = "^1.20"`, a plugin can paint foreground marks from the
editor's own syntax tree. Declare `syntax-decorations` and register
`register_plugin!(MyPlugin, syntax_decorations)`. The host asks; the plugin does
not parse. See [Syntax decorations](#syntax-decorations).

### Database sources (API 1.4)

Declare `database.sources` (medium risk). All five calls require it and a
trusted, open project; it grants no access to user-created or another plugin's
sources. The `database` interface imports `workspace.project` and `types.error`:

| Rust SDK                                            | WIT                                              | Result                                                   |
| --------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------- |
| `Project::upsert_data_source(&PluginDataSource)`    | `database.upsert-source(project, source)`        | Create/replace an owned source                           |
| `Project::remove_data_source(id)`                   | `database.remove-source(project, id)`            | Remove an owned source and its credentials               |
| `Project::data_sources()`                           | `database.sources(project)`                      | Only this plugin's private ids                           |
| `Project::set_data_source_credential(id, password)` | `database.set-credential(project, id, password)` | Write directly to the Database secure store              |
| `Project::connect_data_source(id)`                  | `database.connect(project, id)`                  | Ask this project's window to connect/introspect normally |

`database.data-source` (`PluginDataSource`) has `id`, `name`, `driver`, optional
`host`, `port` (`u16`), `database`, `user`, `url`, and `options` (string pairs).
Driver ids are `sqlite`, `postgres`, `mysql` (MariaDB too), `sqlServer`,
`clickhouse`, `oracle`. For SQLite, `database` is the file path (absolute or
relative to the project), or use a `sqlite:` URL. Other options are the
Database Advanced tab's non-secret driver properties. A URL selects URL-only
connection settings; its driver must agree. URLs containing passwords or
credential query parameters, and password/token/secret options, are rejected.
Never put credentials in any settings field: use `set-credential` instead.
There is no credential read function, including for credentials just written.

```rust
let project = ctx.project().ok_or("Open a project first")?;
project.upsert_data_source(&openidea_plugin::PluginDataSource {
    id: "local".into(), name: "Local service".into(), driver: "postgres".into(),
    host: Some("127.0.0.1".into()), port: Some(5432),
    database: Some("app".into()), user: Some("app".into()),
    ..Default::default()
})?;
// If needed: project.set_data_source_credential("local", password)?;
project.connect_data_source("local")?;
```

Ids are plugin-private, 1–128 bytes; the host allocates the actual connection
id. At most 64 sources per plugin/project; names at most 256 bytes, 128 option
pairs, each value/optional connection field at most 16 KiB. Credential input is
at most 64 KiB. Unknown/unowned ids return `not-found` without revealing whether
another owner's source exists. The host checks stored ownership even when a
user source happens to use the generated id format.

Owned sources persist in `.openidea/data-sources.toml` with `pluginOwner` and
`pluginSourceId`; updates preserve unrelated entries, comments and formatting.
Plugin edits require the normal `[[data-source]]` table format; inline table arrays
are rejected. No password is written there. The Database tree refreshes on source changes
and labels owned sources with their plugin id. Owned sources stay project-scoped;
duplicating one creates a user-owned copy. Disabling retains them;
uninstall removes them and their credentials, including in closed projects
remembered by the host. A remote disable also retains its sources; a later
uninstall is applied when that server synchronizes with the desktop.

`connect` is valid only from a command/event of that project's window and
uses the usual Database connection, password prompts and introspection. Waiting
for this window is excluded from the plugin call budget (like `ui.pick`), with
a 180-second window-response timeout and cooperative cancellation.
Source persistence and credential storage run where the Database subsystem
runs: on the project server for remote projects. A host without that subsystem
returns `invalid("Database subsystem is unavailable on this host")`.

### Plugin MCP tools (API 1.4)

Tools extend the IDE's built-in MCP server. Declare a self-contained JSON Schema
file in the package (local `$ref` fragments are supported; network/filesystem
references are refused):

```toml
[[contributes.mcpTools]]
name = "find_notes"
description = "Find notes in this project"
inputSchema = "find-notes.schema.json"
readOnly = true
destructive = false
```

Names match `[a-z0-9_]{1,40}`. The registered name is
`<plugin-id with every non [a-z0-9_] character replaced by _>__<name>`; the
complete name must fit 64 bytes or installation/check fails. Descriptions
(1–4096 bytes) identify the originating plugin in the server listing. Schema
files are at most 256 KiB, validated at install and `openidea-plugin check`,
and must describe an object. Inputs are checked against that schema at call
time (at most 1 MiB of JSON); text results are at most 4 MiB. If two live
plugins normalize to the same tool name, both ambiguous tools are withheld.

Implement the new optional `mcp-provider.call(tool, arguments, ctx)` export
(`tool` is the local name, `arguments` JSON text, `ctx` a borrowed invocation).
The result is text, or JSON encoded as text if the tool wants structure.
`plugin-mcp` includes the base plugin world; export-only `mcp-tools` composes
with it. In Rust:

```rust
impl openidea_plugin::McpProvider for MyPlugin {
    fn call(&mut self, tool: &str, arguments: &str, ctx: &Invocation)
        -> Result<String, Error>
    {
        // Validate/interpret this tool's arguments, then call ordinary host APIs.
        Ok(format!("{tool}: {arguments}"))
    }
}
register_plugin!(MyPlugin, mcp);
```

Enabled tools are listed on each request, so disabling/uninstalling withdraws
them immediately. They execute in the owning plugin's actor with its own
grants, fuel and command wall-clock budget; an MCP client grants no additional
permissions. `readOnly = false` tools are hidden and uncallable in Restricted
Mode. Every `destructive = true` call asks the project's window for confirmation
through the same UI as built-in run tools; rejection, cancellation or a missing
window fails closed. A tool has the project's invocation context, but is not a
user command/event: APIs explicitly reserved to commands/events remain invalid.
The exception (API 1.26): a tool with `destructive = true` and `readOnly = false` may run
the plugin's own `pluginExecutor.<plugin id>.run` / `.debug` through `command-runner.execute`
in an open project window, with `ide.commands`.
The built-in server currently serves local projects; remote project tool calls
retain its documented “not supported for remote projects yet” response.

The new host interface `mcp` has `stdio-command() -> option<list<string>>`
(`host::mcp_stdio_command()`). It returns only bridge argv for the invoking
project, such as `["/path/openidea", "--mcp-stdio", "--project", "/project"]`;
never the HTTP URL or bearer token. It returns `none` while the server is off,
without a project window, or on a remote host without its own running server.
It needs no additional capability.

### Editor and project snapshots (API 1.4)

Editor lists come from the invoking window's existing workbench reports; language
and dirty state come from the open documents. Selection and reveal operations
require an editor belonging to that window, even when another window has the same
project. Ranges use zero-based lines and UTF-16 columns. Selection changes accept
1–1000 ranges and do not change document text. Opening a file acknowledges a UI
request; the usual editor handles the actual open.

`Project::search_text` takes `TextQuery { pattern, regex, case_sensitive,
whole_word, include, exclude }`. Globs follow Find in Files' masks. It uses the
same search engine and unsaved-document overlay as the built-in MCP tools, with
the project's exclusions; only files inside this project's root are returned.
Results contain `{ location, line }` and `limit_hit`; limits are capped at 10,000,
zero returns no matches. Line previews are capped at 4096 UTF-8 bytes and the
result budget is 4 MiB (`limit_hit` also covers that cap). Closed-file text is
read with the editor's encoding defaults, at most 16 MiB per file; a matched file
that cannot be materialized also sets `limit_hit`. Cancellation or the
call deadline interrupts the search. `host::problems` reuses the Problems view's
reports, including LSP and plugin diagnostics; a remote project currently returns
an empty list because it does not forward Problems reports.

Decorations are plain text, with fixed styles mapped to theme tokens:
`highlight`, `search`, `added`, `modified`, `removed`, `warning`, `error`, `info`,
`underline`, `strikethrough`, `muted`. Unknown styles are ignored. Editor items
have `{ range, style, hover, after }`; tree items have `{ badge, style, tooltip }`,
where a badge has at most two Unicode characters. A tree item can instead be a note
(`set-file-note`, API 1.7): muted text after the file or folder name, one line of at
most 200 characters, with an optional tooltip; or a dynamic icon (`set-file-icon` /
`set-file-icons`, API 1.8): one of the plugin's own `[[contributes.fileIcons]]` ids
(`patterns` may be omitted under `engines.openidea = "^1.8"`), applied to a file or
plain folder by exact path; each replaces that set's item for the path.
Paths must resolve inside an open project; absolute paths select that project, relative paths use the invoking
project. Sets are isolated by plugin and project and shared by all windows of
that project. Setting replaces a set's items for one file; clearing removes that
set in all projects. Each plugin has at most 50 editor sets and 50 tree sets,
10,000 editor items per file across its sets, and 4 MiB total metadata. Disabling,
unloading or crashing the plugin withdraws them; idle reclamation preserves them.

API 1.27 adds file notices above text editors. Declare `engines.openidea = "^1.27"`
and request `project.read`. For example, for a declared `sync` command:

```rust
use openidea_plugin::{CardAction, EditorNotice, host};

host::set_editor_notice(path, "scope", &EditorNotice {
    level: "warning".into(),
    text: "This file is outside the sync scope".into(),
    icon: None,
    actions: vec![CardAction {
        label: "Resync file".into(),
        command: "sync".into(),
        argument: Some(path.into()),
        icon: None,
        tooltip: None,
    }],
})?;
```

Notices follow the file across splits, windows and reopens. They appear below
built-in banners in plugin and notice id order. Use one nonempty line of up to
256 characters, a level of `info` (the fallback), `warning` or `error` and an
optional icon name or declared marker SVG path. Up to three actions run the
plugin's own commands with their arguments in the clicking window, with the
same grants as Find Action. Invalid updates leave the previous notice intact.

The same id replaces the notice for that file. Dismissing it hides it there
until the next set. Use `host::clear_editor_notice(Some(path), "scope")` for
one file or `host::clear_editor_notice(None, "scope")` for all files. Notice
ids are independent of editor and tree sets. Each plugin may use 16 ids and
three notices per file within the shared 4 MiB decoration budget.

API 1.16 adds `set_markdown_decorations`: the same items, limits and set ids, with
`markdown_hover` rendered as a hover card (the editor's Markdown hover, including
code highlighting and safe links) while the pointer rests on the range or its
`after` label. `hover` remains the plain-text fallback. API 1.17 adds
`set_styled_decorations`: those items plus `colors` (`foreground` / `background`,
each `#rrggbb` or `#rrggbbaa`). Palette styles follow the theme, and the `warning`,
`error` and `typo` marks also follow the color scheme's Error / Warning / Typo Bold and
Italic attributes like diagnostics; their line-end `after` labels keep the surrounding
text's weight and slant. Use colors only when the user chose them (or the plugin's own
data defines them), since they do not adapt to light and dark themes. The line-end
`after` label takes the foreground only. A plugin that pushes
labels when a file is opened or focused should subscribe to
`file-opened`/`editor-focused` and call `clear_decorations` when its data no
longer applies; the host already bounds what a set can carry.

API 1.21 adds `set_actionable_decorations`: those items plus `actions`, up to 4 buttons on
the Markdown hover card. Each action names one of the plugin's declared commands and runs it
exactly as if the user ran it from Find Action — the same budget and already-granted
capabilities, no new capability — then closes the card; an action whose document, project or
plugin snapshot changed since the card was placed (or last republished) does not run, and an
undeclared command fails the call. A `label` is 1–64 bytes without control characters, a
`tooltip` at most 256 bytes, an `argument` at most 4 KiB; `icon` is a registered icon name or
a declared manifest SVG path. Set ids, limits and `clear_decorations` are shared with
`set_decorations`. With `^1.26` an item takes up to 8 actions: the card shows up to 4 as
buttons and, with more, the first 3 and a **More Actions** button whose menu lists the rest
in order. More than 4 actions under an older `engines.openidea` fail the call.

API 1.25 adds `set_inline_labels`: short labels drawn at a `position` over the text, for
jump labels such as EasyMotion's. A label covers the characters under it instead of pushing
them aside, so hundreds of them leave the layout and the caret where they were. Each `text`
is one line of 1–8 characters; `colors` work as for `set_styled_decorations`, and without
them the label takes the accent. Set ids, limits and `clear_decorations` are shared with the
other editor decorations. A plugin cannot read single keystrokes, so the example
(`crates/ide-plugin/tests/fixtures/easymotion`) asks for the label with `host::input`.

API 1.26 adds `set_font_decorations` and `set_font_labels`: the same editor items and
inline labels plus a `font` (`DecorationFont { family, size_percent, weight, style }`).
`family` is `editor` (the editor font), `monospace` or `ui`; `size_percent` is 50–200;
`weight` is `normal`, `medium`, `semibold` or `bold`; `style` is `normal` or `italic`.
Unset dimensions keep the decoration's normal styling, an empty override is dropped, and a
size outside 50–200 rejects the call and stores nothing. An editor item may leave `style`
empty when it has colors or a font. For marks and `after` labels the override applies to the
annotation text; for inline labels it applies to the `::before` label only. The
`after` label still receives only the foreground color, while typography applies to both
the mark and the label. Set ids, limits and `clear_decorations` are shared with the other
editor decorations.

The example fixture (`crates/ide-plugin/tests/fixtures/decorations`) shows partial overrides
and a label with typography.

The new Git reads run on the project machine, require a trusted open project and
`vcs.read`, and disable repository-configured helpers, textconv and external diff
programs. `vcs_log` returns commit ids, author/email, Unix seconds, subject/body
and parents. `vcs_blame` uses the IDE annotate backend: unsaved changed/inserted
lines are uncommitted; `line` is zero-based and dates are Unix seconds.
`vcs_diff` uses disk text (including staged and unstaged changes) against HEAD or
`against`, and stops with an error if output exceeds 4 MiB. Without a repository,
log/blame return empty lists and diff returns `None`.

### Events

For semantic transitions in the focused editor, see [editor syntax context in API 1.27](#api-127).

| Kind                     | Capability     | Delivered                                                                                                                                                  |
| ------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document-changed`       | `events`       | API 1.6: a committed local edit as versioned UTF-16 replacements; `subscribe-paths` only, also needs `project.read` and `editor.read`                      |
| `websocket-ready`        | `events`       | API 1.6: a bounded host-owned WebSocket has frames or a final close state to drain                                                                         |
| `file-opened`            | `events`       | a file opens in an editor                                                                                                                                  |
| `file-closed`            | `events`       | API 1.4, `Event::Other`: JSON path string                                                                                                                  |
| `settings-changed`       | `events`       | API 1.4, `Event::Other`: JSON array of this plugin's changed setting keys (effective values)                                                               |
| `extensions-changed`     | —              | API 1.5, `Event::Other`: JSON array of this plugin's extension points whose contributions changed                                                          |
| `input-mode-changed`     | `events.input` | API 1.4, `Event::Other`: JSON `{path, mode, sub}` on focused Vim mode changes; `ctx.editor()` includes the document and current selections                 |
| `input-method-changed`   | `events.input` | API 1.25, `Event::Other`: JSON `{language, hkl, imeOpen}` when the OS keyboard layout or IME state changes on Windows, and once when subscribing           |
| `problems-changed`       | `events`       | problems changed; re-read all problems with `host::problems(None)`                                                                                         |
| `problems-changed-paths` | `events`       | API 1.26, `Event::ProblemsChangedPaths`: JSON `{paths, full}`; up to 256 deduplicated in-project paths, or `full: true` to re-read all problems            |
| `window-focused`         | `events`       | API 1.26, `Event::Other`: this window took the focus, opened or shows another project; once when subscribing. Sent once while the same window keeps it     |
| `files-changed`          | `events`       | debounced created, modified and removed paths in open projects (API 1.3)                                                                                   |
| `file-saved`             | `events`       | after the file is written                                                                                                                                  |
| `editor-focused`         | `events`       | the focused editor changes (path, or none)                                                                                                                 |
| `vcs-changed`            | `events`       | a repository's state changed (commit, checkout, fetch…; its root)                                                                                          |
| `action-performed`       | `events.input` | an IDE action ran: id, title, source (keyboard, menu, toolbar…), shortcut                                                                                  |
| `project-closed`         | `events`       | API 1.18: a project was closed or detached; JSON root path string (`Event::ProjectClosed`)                                                                 |
| `watched-files-changed`  | `events`       | API 1.18: paths watched with `host::watch_paths` changed; JSON like `files-changed` with absolute paths (`Event::WatchedFilesChanged`)                     |
| `project-tree-expanded`  | `events`       | API 1.21: Project view folders expanded, as a JSON array of absolute paths (`Event::Other`); once with the folders already open when the plugin subscribes |
| `run-metrics`            | `run.metrics`  | API 1.28: `Event::Other` with [run metrics](#run-metrics) for one run or local debug session                                                               |
| `scheduled`              | —              | the `on-schedule` period elapsed                                                                                                                           |

Vim `input-mode-changed` and OS `input-method-changed` flush the frontend queue
and wake the event pump. Their subscribers bypass the idle delay. A subsequent
mode change does not cancel the previous mode handler. While a delivery is
outstanding for a plugin and window, later transitions wait in the bounded event
queue. At capacity the latest mode is retained. Delivery is asynchronous, so a key
may still arrive before a handler finishes.

Most events are batched. A running plugin gets them within a fraction of a second,
an idle one collects them for 2 s before it is woken, so frequent events
(Key Promoter's actions) don't keep it alive. `files-changed` is already debounced
by the project's watcher (100 ms quiet period, at most 1 s during a continuous
burst), so it bypasses the idle delay. Queued filesystem batches coalesce paths;
a later batch does not cancel an earlier one. Closed project sessions discard
pending filesystem events. Excluded and git-ignored paths follow the normal
project watcher rules; scratch files and language-server dependency watches do
not produce this event.

The released WIT event remains unchanged: `event::other` carries kind
`files-changed` and JSON `{ "created": [...], "modified": [...], "removed": [...] }`.
The Rust SDK exposes `Event::FilesChanged(FilesChanged)` and
`EventKind::FilesChanged`. Paths have the same absolute form as `file-saved`.
Subscribe with `host::subscribe(EventKind::FilesChanged)` or
`activation = ["on-event:files-changed"]`. Plugins using this event must declare
`engines.openidea = "^1.3"`.

API 1.26 adds `problems-changed-paths` (`Event::ProblemsChangedPaths`, activation
`on-event:problems-changed-paths`). Its JSON is `{paths, full}`: `paths` names up to 256
deduplicated files inside the invoking window's project whose problems changed, so a plugin
can call `host::problems(Some(path))` for just those files; `full: true` means the host
cannot name them (a burst above 256, an unresolvable or outside path, a post without a
window, or a legacy frontend event) and the plugin should read everything with
`problems(None)`. The host advertises `problems-changed` alongside it so older frontends
keep sending the payload-less event; a path subscriber receives a legacy-only event as
`{paths: [], full: true}`, and a legacy subscriber receives `problems-changed` when a paths
payload arrives. Repeated notifications coalesce in the queue to one bounded paths union and
at most one legacy event, and are exempt from the queue overflow cap. Requires `events` and
`engines.openidea = "^1.26"`.

Kinds are names (`subscribe` takes a string), so later IDEs add kinds without
a new API: an IDE refuses a kind it doesn't know with `invalid`, and a kind
newer than the plugin's SDK arrives as `Event::Other { kind, data }` (JSON).
The SDK's event enums are `#[non_exhaustive]`; match them with a `_` arm.

API 1.3 adds `host::subscribe_paths("file-opened", &["config/*.yaml"])`
(`events.subscribe-paths`). The host matches project-relative globs before
queueing an event or waking an idle plugin. `file-saved`, `document-changed`
and `files-changed` work the same way. A `document-changed` path is relative to
its own project, which the event names in `project` (the root's absolute path):
two open projects can hold the same relative path, so key per-document state by
both. IDEs before this field omit it. For `files-changed`, each category is filtered and an empty batch
is omitted; replacing or pausing a filter also affects batches already queued.
API 1.18 adds `project` (the project root path) and `generation` (the monotonic project workspace generation)
to `FilesChanged`.

API 1.18 adds `host::subscribe_paths_with_options(kind, &SubscriptionOptions)` (`events.subscribe-paths-with-options`)
with an optional `debounce_ms` setting. When configured, incoming filesystem events for `files-changed` are debounced on the
host side across rapid edits, coalescing deltas and avoiding redundant plugin invocations (with a maximum delay cap of 5 s
during continuous changes). In-flight `files-changed` discovery work is cooperatively cancelled via `cancel_soft()` when a newer
delta arrives for the same project.

Each project maintains an internal monotonic `generation` incremented on filesystem changes and project transitions. Plugins
can read it via `project.generation()` (API 1.18). If a plugin attempts to publish run targets or run configurations discovered
with an older generation after the project generation has moved forward, the registration is rejected with `Error::Stale`. When
a project closes, in-flight work and queued events for that project are cancelled and dropped, run targets and configurations
under that root are withdrawn, and `project-closed` (`Event::ProjectClosed`) is delivered to subscribed plugins.

### Completing configuration arguments

A configuration a plugin provides (a `[[contributes.runDetectors]]` entry or one from a
configurations export) can have its Arguments field completed by that plugin in
**Run | Edit Configurations…**, also after the user overrode it there. Export
`run-configuration-completion` (API 1.18):

```rust
impl RunConfigurationCompletion for MyPlugin {
    fn complete(&mut self, project: &str, config: &str, field: &str, text: &str, caret: u32)
        -> Vec<RunConfigurationCompletionItem> {
        if field != "arguments" { return Vec::new(); }
        // Find the argument under `caret` (UTF-16 offsets) and offer task names for it.
        // …
    }
}
register_plugin!(MyPlugin, run_configuration_completion);
```

- **What the plugin gets.** `config` is the configuration's id as the plugin reported it,
  `field` is `arguments` (answer none for a field you don't know: later IDEs may ask for more),
  `text` is the field as typed and `caret` a UTF-16 offset into it. The field splits like a
  shell command line: whitespace separates arguments, `'` and `"` quote.
- **What it answers.** Each item has a `label`, an optional `detail` (grey, such as the file a
  task comes from), an optional `insert` (default: `label`) and the UTF-16 range
  `replace_start..replace_end` it replaces. Replace only the argument being completed, so the
  other options, quoted values and the arguments after `--` stay as they are.
- **Limits.** The IDE asks while the user types (and on Ctrl+Space). Answer from what the plugin
  already knows, without starting a process per keystroke. It keeps the first 200 items, drops
  items whose range is outside the text or that insert more than 4 KiB, and drops an answer
  slower than 300 ms or one for text that has changed since. A configuration the plugin no longer
  provides for the project (its program revoked, the plugin stopped) is not completed. A failure
  leaves the field as it is.

### Watching paths outside the project

A build tool's configuration often includes files from outside the project (a shared Taskfile, a
parent POM, a toolchain file). `host::watch_paths(&paths)` (API 1.18) watches them for the project of
the window the call serves, replacing what the plugin watched for that project; an empty list stops.

- **Within read grants.** Each path is absolute (or `~/…`), exists, and is covered by an
  `fs.read:<path>` grant the user approved, checked where it really is: a link leading out of the
  grant is `Denied`. Paths inside the project are `Invalid`, since `files-changed` reports them. At
  most 32 paths.
- **What is watched.** A file is watched where it is, across atomic saves, removal and re-creation.
  A directory is watched for its own entries, not recursively; once it is removed it is reported
  and no longer watched, so call again when it is back.
- **Delivery.** Changes arrive as `Event::WatchedFilesChanged` (`watched-files-changed`) to the
  window that asked, with `project` set to its project and absolute paths. Batches are debounced
  and coalesced like `files-changed`, so read the files again rather than replaying steps; a rename
  is the old path removed and the new one created. Calling `watch_paths` subscribes to the kind;
  declare `activation = ["on-event:watched-files-changed"]` to be woken for it after a restart.
- **Lifecycle.** Watches end when the project or its window closes, or when the plugin stops
  (disabled, updated, or a grant revoked in Settings › Plugins). Idle reclaim keeps them, and a
  change activates the plugin again.
- **No remote freshness.** Nothing is watched over the network, and a watch grants no network
  access. Files behind a URL (Task's remote Taskfiles, for example) need the plugin's own refresh
  command.
  Patterns use `/`, `*` stays within a directory, and `**` crosses
  directories. Up to 64 patterns of 1024 bytes each are accepted; absolute paths,
  parent traversal and malformed patterns fail without replacing the old filter.

Register filters in `activate`, using a startup or command activation to install
them before observing events. Patterns are ORed; another call replaces the same
kind's filter, an empty list pauses it, `subscribe(kind)` restores all paths,
and `unsubscribe(kind)` removes it. Filters survive idle reclaim and disappear
on disable, uninstall or reload. Each window's events use its current project;
files outside that project do not match.

API 1.6 adds host-owned background WebSockets for plugins that consume event
streams. `WebSocket::connect` binds the connection to the project passed to it
and requires the endpoint's `net:<host>` grant and WSS outside loopback. Request
headers go with the handshake (secret placeholders are expanded by the host);
`Host`, `Connection`, `Upgrade` and `Sec-WebSocket-*` belong to the handshake and
are rejected. An empty subprotocol requests none; otherwise the server must
accept it. A plugin may hold eight connections; dropping the handle closes it.
`send` sends a binary frame; since API 1.26, `send_text` sends a text frame, for
servers that only accept text (JSON-RPC, Socket.IO, many chat relays). Both share
the outgoing queue and keep their order. Incoming text and binary frames both
arrive as bytes.

Incoming frames use a separate bounded FIFO. Activate on
`on-event:websocket-ready`, then call `drain`; the returned batch includes the
final `closed` state. Queue overflow rejects the new frame and closes the
connection instead of reporting delivery or growing memory. Connections are
removed on disconnect, plugin stop or transport failure.

Native plugin tests use the same `WebSocket` wrapper with `MockHost`. Inspect
opened connections and outbound frames with `websockets` (`sent` holds binary
frames, `sent_text` text frames), queue an inbound
binary frame with `push_websocket_message`, and finish the peer side with
`close_websocket`. The mock expands declared secret placeholders, enforces the
network grant and project binding, and reports
the final close only after queued frames have drained.

Provider calls can use `host::project_of(&doc.path)` (`workspace.project-of`)
without an invocation project or enumerating every open project. It returns the
deepest open project containing the absolute path, or `None` outside open roots.
`host::invoking_project()` (`workspace.invoking-project`, API 1.18) is the project
of the window the call serves instead: the invoking window's in commands and events,
the editor's window's in `gutter-actions` and `hover-actions`. Use it when projects
overlap (one opened inside another), where `project_of` always answers the inner one.
Symlinks and missing file tails are resolved before checking containment.
Obtaining a handle grants no read access: `Project::root` and file operations
still require `project.read`.

### Commits

A plugin can work on the commit the user is preparing, in the Commit tool
window or the Commit dialog (API 1.3, `engines.openidea = "^1.3"`):

- **A button above the message.** `[[contributes.menus]]` with
  `menu = "commit.message"` shows one of the plugin's commands there, with the
  plugin's icon.
- **The pending commit.** `host::pending_commit()` (`vcs.read`) returns what
  Commit would commit right now: per file its repository, path, status and a
  `git diff` of only the included changes (the checked files and changed
  blocks, against HEAD; 1 MiB in all, then `truncated`), plus the message,
  Amend and a `revision`. Unsaved editors of those files are saved first, as
  Commit does; nothing is staged or committed. `None` without a repository.
- **Selecting files to commit.** `host::execute_command("vcs.commit", Some(arg))`
  (`ide.commands`) accepts either a single path or a JSON array of paths
  (for example `serde_json::to_string(&paths)?`) to check exactly those files
  in the Commit tool window (pass `"[]"` to uncheck all files).
- **The message.** `host::set_commit_message(revision, text)` (`vcs.write`)
  replaces it only while the draft is still at `revision`. If the user typed
  or changed the included changes meanwhile, it fails with `Error::Stale` and
  nothing is overwritten. The user reviews the text and commits.

Both work from a command or event of a window, in a trusted project; they wait
for the window, which isn't charged to the time limit. A message generator
calls a model with `host::fetch` and a `{{secret:…}}` key (see _Network_)
inside a task:

```rust
let draft = host::pending_commit()?.ok_or("no repository")?;
let message = ask_the_model(&draft.changes)?;
host::set_commit_message(draft.revision, &message)?;
```

**Before-commit checks.** Each `[[contributes.commitChecks]]` (`id`, `title`)
is listed in Commit Options, on by default. When the user commits, after the
IDE's own checks, the IDE calls the optional `commit-checker` export
(`register_plugin!(MyPlugin, commit_checks)`, trait `commit::CommitChecks`)
with the check's id and the draft. Problems (`message`, `location?`) stop the
commit and show beside the message with the check's title, until the user
changes it or chooses Commit Anyway. A check that fails, times out or lacks
`vcs.read` is reported as a problem too.

### Script libraries (API 1.26)

Scripts that run inside a host application use globals no file of the project
declares. `Project::set_script_libraries` (`project-structure.set-script-libraries`)
adds them to code insight without writing a `jsconfig.json`:

```rust
let types = format!("{}/host.d.ts", host::fs::plugin_dir()?);
host::fs::write_file(&types, include_str!("../types/host.d.ts"))?;
project.set_script_libraries(&ScriptLibraries {
    files: vec![types],
    lib: vec!["ES2020".into()], // no DOM
    shared_globals: true,
})?;
```

- `files`: absolute `.d.ts` / `.js` files, at most 1,000 and 4 MiB of `.js`. Only
  files the plugin may read: its plugin or install directory, an `fs.read` grant,
  or this project with `project.read`.
- `lib`: names as in `compilerOptions.lib`; empty keeps the default, with the DOM.
- `shared_globals`: files without `import` / `export` see each other's globals.

They apply to folders without a `tsconfig.json` / `jsconfig.json`, where the
IDE registers the sources with tsserver itself; others are left alone. Folders
too large for that (over 10,000 source files or 16 MiB of JavaScript) get none.
Several plugins' libraries are merged: all files, all `lib` names, and one
global scope if any plugin asks for it.

A call replaces the plugin's libraries and updates the running server; an edited
file is read again without a call. An empty `ScriptLibraries` clears them. They
are kept in memory while the project is open, also after the idle plugin is
unloaded, and go when the plugin is disabled (for that project too), reloaded or
uninstalled. Set them when a project opens. In a remote project the plugin runs
on the server, and the paths are the server's.

It needs `project.structure` and a trusted project. The sample is
`crates/ide-plugin/tests/fixtures/script-libraries`; `MockHost::script_libraries`
returns what a test set.

### Merge editors (API 1.26)

A plugin can provide the editor that resolves merge conflicts
(`engines.openidea = "^1.26"`):

```toml
[capabilities]
required = ["vcs.write"]

[[contributes.commands]]
id = "open-merge-editor"
title = "Resolve in Merge Editor"

[[contributes.mergeEditor]]
command = "open-merge-editor"         # one of the plugin's commands
when = "resourceExtname != .lock"      # optional
```

A plugin declares at most one merge editor, and needs `wasm`. Installing or
updating the plugin changes nothing: the built-in merge editor stays until the
user picks the plugin in Settings › Version Control › Confirmation › Merge
editor, where every enabled plugin with a merge editor is listed. From then on,
everything that resolves a conflict in a file (Merge… in the Conflicts dialog,
Resolve conflicts… above a conflicted file in the editor) runs `command`. It
gets the conflicted file's absolute path both as its argument and as
`Invocation::selected_paths()`. `when` is evaluated with that file as the
resource (`resourcePath`, `resourceFilename`, `resourceExtname`); when it is
false, or the chosen plugin is disabled, uninstalled or no longer declares a
merge editor, the built-in merge editor opens.

The command usually opens a web tab (_Web tabs_) with the versions it reads
itself (`host::process`, `Project::read`). When the user applies the result,
write the file, then call `Project::vcs_mark_resolved(path)`: it does what the
built-in editor's Apply does. Git stages the file, Subversion runs
`svn resolve --accept working`; the Conflicts dialog and the Commit window
refresh, and the Conflicts dialog comes back while the repository has other
conflicted files. `path` (absolute or project-relative) must be inside the
project and in conflict, otherwise the call fails with `Error::Invalid` and
nothing is staged. It needs `vcs.write` and a trusted project.

```rust
fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
    if id == "open-merge-editor" {
        let path = arg.ok_or("no conflicted file")?;
        open_my_merge_tab(path)?;
    }
    Ok(None)
}

// When the user clicks Apply in the tab:
fn apply(project: &Project, path: &str, result: &str) -> Result<(), Error> {
    project.write_file(path, result)?;
    project.vcs_mark_resolved(path)
}
```

In tests, `MockHost::set_conflicts` lists the files in conflict and
`MockHost::resolved_conflicts` returns those the plugin marked resolved.

### URL handlers (API 1.26)

`[[contributes.urlHandlers]]` lets an enabled plugin open matching
`http:`/`https:` content links clicked in the IDE (Agent chat, Markdown/RST
previews, code editors, hover/Quick Docs, and Run/Debug/Logcat/Notebook
output) inside a plugin tab instead of launching the system browser. Sign-in
and OAuth links, terminal sign-in sessions, DevTools, deployment URLs, and
IDE/plugin-initiated `host::open_url` calls always go straight to the browser:

```toml
[[contributes.commands]]
id = "open-url"
title = "Open Slack Link"
hidden = true

[[contributes.urlHandlers]]
hosts = ["slack.com", "*.slack.com", "files.slack.com"]
pathPrefixes = ["/archives/", "/client/", "/docs/", "/canvas/", "/files/"]
command = "open-url"

[capabilities.reasons]
"url.handle:*.slack.com" = "Opens clicked Slack channels, threads, and Canvases inside OpenIDEA."
```

`hosts` lists exact hostnames or single-level leading-subdomain wildcards
(`"*.example.com"`; bare `"*"` and top-level wildcards such as `"*.com"` are
rejected). Each declared host automatically derives a medium-risk
`url.handle:<host>` permission shown during install consent, re-prompted when
an update adds new hosts, and individually toggleable in **Settings › Plugins ›
Permissions** (declining a host leaves the rest of the plugin working).
`pathPrefixes` is optional and restricts matching to URL paths starting with
one of the declared prefixes. When a matching content link is clicked and its
host permission is granted, the IDE runs `command` with the clicked URL as its
string argument:

- Returning `Ok(None)` (or any string other than `"unhandled"`) claims the link.
- Returning `Ok(Some("unhandled".into()))`, failing, or exceeding the short
  click timeout (2 seconds, cancelling the request) falls back cleanly to the
  next matching handler or the system browser.
- Right-clicking a link offers **Open in Browser** outside plugins, and URLs
  opened via `host::open_url` go directly to the browser without invoking
  handlers.

#### Open a link from another application

An external tool can offer **Open in OpenIDEA** alongside a web link. Send a
GET to the desktop built-in server on its configured loopback port (default
`63342`), with one percent-encoded HTTPS URL and no credentials. For example

```text
http://127.0.0.1:63342/api/open-url?url=https%3A%2F%2Fcodeup.aliyun.com%2Fexample%2Fteam%2Fdemo%2Fchange%2F42
```

OpenIDEA asks for confirmation on every request that matches a handler,
even for a link opened before. The dialog shows the full destination and
lets the user choose a trusted local project and handler. **Cancel** has
focus by default.

To disable the endpoint for all projects, turn off **Allow external
applications to open links** in **Settings → Build, Execution, Deployment
→ Debugger → Built-in Server** and apply the change. This cancels pending
prompts and returns HTTP 403 for subsequent valid requests. File links,
previews and links clicked inside the IDE are unaffected.

The same `urlHandlers` declaration,
`when` condition and `url.handle:<host>` grant apply. Only the selected
handler receives the full URL. It should return `unhandled` if the resource
doesn't belong to that project.

The server returns 200 when handled, 403 on cancellation, 404 if no handler
accepts the link, 409 while another request is pending and 504 on timeout.
It never redirects the browser. HEAD and recognized prefetch requests
return 204 without prompting.

### Providers

Declare what the plugin provides in the editor; only plugins whose
declaration matches the file's language are called (and loaded):

```toml
[[contributes.providers]]
kinds = ["definition", "line-markers", "completion"]  # also "inline-completion", "code-actions", "semantic-tokens", "hover", "inlay-hints", "diagnostics"
languages = ["java", "xml"]                           # editor language ids; "*" for any
```

Completion providers can open the lookup on extra characters with `triggerCharacters` (API 1.28):

```toml
[[contributes.providers]]
kinds = ["completion"]
languages = ["xidl"]
triggerCharacters = ['"']          # up to 16 single ASCII punctuation characters
```

Each entry is one ASCII punctuation character other than `_` or `$`; letters, digits and whitespace are
rejected. The editor adds them to the characters a language server declares for completion and asks
for them in the languages where it already consults declared extra triggers (for example Lua's `:`).
The character only starts the completion request: the plugin's `completion` result still decides
whether any item appears at the caret. Characters that an older IDE does not recognize make the
manifest invalid, so a plugin using this field needs `engines.openidea = "^1.28"`.

Completion built from what has been typed (GORM's dynamic finders:
`findByTitle`, `findByTitleAndAuthor`, …) can't be listed up front. With API
1.16 a plugin returns it from `Providers::completion_list` with
`incomplete: true` and registers that export too; typing on in the word asks
it again:

```rust
impl Providers for Finders {
    fn completion_list(&mut self, doc: &Document, at: Position, _: Option<&str>) -> CompletionList {
        CompletionList { items: finders_after(doc, at), incomplete: true }
    }
}
register_plugin!(Finders, providers, completion_list);
```

Line marker `icon` accepts an icon name (including registered plugin icons),
the aliases `navigate`, `implemented`, `implementing`, `overridden`, `overriding`
and `run`, or a package SVG path. Declare package marker icons so installation
includes and validates the SVGs (`engines.openidea = "^1.3"`):

```toml
[[contributes.markerIcons]]
id = "resource"
icon = "icons/resource.svg"
iconDark = "icons/resource_dark.svg" # optional dark-theme variant
```

Return `icon = Some("icons/resource.svg".into())` from `line_markers` to use it.
The referenced icon path is package-relative, up to 256 bytes; both SVGs use the same sandbox,
64 KiB size limit and sanitization as view icons. Active content and external SVG or CSS
references are rejected during installation. Missing or unknown icons retain the
navigation glyph. A marker's optional target still navigates on click. For
several cross-file targets, publish document-index mappings; the existing
chooser lists every matching definition. Command clicks are available through the API 1.4 `gutter-actions` kind.

Document-indexer markers (`Edges.markers`) use a declared icon when their key
starts with one of its `markers` prefixes; the longest matching prefix wins,
then declaration order. An optional `tooltip` (1–256 bytes, translated by the
plugin's catalog) is shown above the marker's targets and needs `markers`:

```toml
[[contributes.markerIcons]]
id = "usages"
icon = "icons/usages.svg"
markers = ["usages#"]          # up to 16 key prefixes of 1–256 bytes
tooltip = "Usages of this class"
```

Keys without a matching prefix keep the navigation glyph. Older IDEs that do
not recognize `markers` or `tooltip` reject the manifest at install; update the
IDE to use them.

Then `register_plugin!(MyPlugin, providers)` and implement
`openidea_plugin::providers::Providers` for it: `completion`,
`inline_completion`, `code_actions`, `definition`, `line_markers`. Each gets
the document (path, language, version, text). Results join the language
servers' (completion lists, ⌥⏎ quick fixes, ⌘B, gutter icons; a code action
carries edits for files in the project, applied as one change; an edit
anywhere else, or to git's own files, disables it). A completion item's
`kind` (`CompletionKind` in the SDK, a string in the WIT) picks its icon; it
can be a `snippet` (`$1`, `${1:name}`, `$0`), match on `filter_text` instead
of its label, and bring `additional_edits` elsewhere in the document (an
import). An item whose `insert_text` is over 64 KiB or that brings more than 100 edits is
left out, as is an inline suggestion over 64 KiB. A code action can leave
`edits` empty and set `data`: its edits are then computed by
`resolve_code_action` when the user picks it, under the command budget instead
of the 50 ms. During resolution, `pick`, `pick_many`,
`input` and `confirm` ask in the editor's window; waiting for an answer does
not consume that budget. Dismissal returns `None` (or `false` for `confirm`):
return `Error::Cancelled` or no edits to abandon the fix. Lazy plugin actions
resolve only when invoked, never for the intention preview or Actions on Save. Commands/events-only
APIs remain unavailable during resolution. A quick fix that creates, renames or
deletes files implements `file_actions::FileActions` too
(`register_plugin!(T, providers, file_actions)`; the `code-actions` kind
covers both): a `FileAction` carries `operations` (`FileOperation::Create {
path, text, overwrite }`, `Rename`, `Delete`) and `edits`, applied as one
workspace edit, so a failure changes nothing and one undo reverses it. A path
outside the project root, or one of git's own files (a `.git` folder's, or the
`.git` file of a linked worktree), disables the action; `open` shows a file once the
action is applied. Like a code action, it can leave `operations` and `edits`
empty and set `data`: `resolve_file_action` computes them when the user picks
it, with the same prompts and editor window as `resolve_code_action`. File actions are new in API 1.3. Problems (`publish_diagnostics`) can name
the tool that found them (`source`) and be `unnecessary` (faded) or
`deprecated` (struck through).
Editor providers run under the edit-path budget: 50 ms, after which the
result is dropped (logged as a warning at most once a minute per plugin and
call kind, with the elapsed or queued time and host-call summary), and an
interruption at 500 ms. Each host read (`Project::read_file`, `fs`, …) is a
round-trip of up to a few milliseconds against those 50 ms, so keep per-call
reads to a handful or answer from state kept in memory, and check
`host::call_budget()` (`answer_ms`) before optional work. Navigation the user asked
for (`definition`, `implementation`, `type-definition`) has 500 ms and 2 s
instead; `implementation` for gutter markers keeps the edit-path budget. Every plugin providing a
kind is asked at the same time, so each has the whole budget. When a
plugin's `line-markers` call is dropped, the editor keeps the markers it
shows from that plugin until the next edit or plugin event asks it again. Saving
a file also asks `line-markers` again in the visible editors of the same
project root whose language a plugin declares along with the saved file's
(hidden tabs ask once shown), so markers built from other files follow their
saved changes.

With `engines.openidea = "^1.24"`, a `line-markers` provider can answer from its
cache and call `project.refresh_line_markers(Some("src/main.rs"))?` when a timer,
command or other event updates that cache. Pass `None` for every language the
plugin declares for line markers in that project. In each window, including
remote windows, matching visible editors ask their providers again after the
usual 400 ms debounce. Hidden tabs wait until shown. Existing markers stay
until an answer arrives. The call requires project trust and returns `invalid`
if the plugin declares no `line-markers` provider. See the
[`timers` fixture](../crates/ide-plugin/tests/fixtures/timers/src/lib.rs).

With `engines.openidea = "^1.27"`, an `inlay-hints` provider whose hints come from
background data (versions looked up on a server, say) answers from its cache and
calls `project.refresh_inlay_hints(Some("libs.versions.toml"))?` once the data is
there. It follows the rules of `refresh_line_markers`.

Providers run in the plugin's one instance, with its commands, events and
views: they see the same memory (Checkstyle answers quick fixes from the
results of its last check) but also wait behind them. Keep commands and event
handlers short where you can; a provider call queued behind a long one is
dropped at 50 ms like a slow one. Inline completion is exempt from the 50 ms (it may
need the network) but is cancelled as soon as the user types on: check
`Task::is_cancelled` or just let the host interrupt the call.

#### Semantic highlighting

The `semantic-tokens` kind (API 1.3: `engines.openidea = "^1.3"`) colours
tokens in documents of the declared languages, including languages the plugin
doesn't contribute, such as `php`. Register with
`register_plugin!(MyPlugin, semantic_tokens)` (any combination works:
`(MyPlugin, providers, views, semantic_tokens)`) and implement
`openidea_plugin::semantic_tokens::SemanticTokens`:

```rust
impl SemanticTokens for MyPlugin {
    fn semantic_tokens(&mut self, doc: &Document) -> Vec<SemanticToken> {
        let (start, end) = (text::position(&doc.text, 10), text::position(&doc.text, 14));
        vec![SemanticToken::new(Range { start, end }, TokenKind::Method)]
    }
}
```

A token covers part of one line and carries an LSP token kind (`TokenKind`:
`method`, `property`, `type`, …) and modifiers (`TokenModifier`: `static`,
`deprecated`, …); the WIT takes them as kebab-case strings. The tokens join
the language server's semantic tokens and win where they overlap one, so the
editor's colour scheme styles them like the server's. They are asked again
after each edit, under the edit-path budget; at most 65,536 per document.

#### Hover

The `hover` kind (API 1.3) adds Markdown to the hover of documents of the
declared languages, here too including languages the plugin doesn't
contribute. Register with `register_plugin!(MyPlugin, hover)` and implement
`openidea_plugin::hover::HoverProvider`:

```rust
impl HoverProvider for MyPlugin {
    fn hover(&mut self, doc: &Document, at: Position) -> Option<Hover> {
        Some(Hover::new("**orders.index** · `GET /orders`"))
    }
}
```

The host asks the language server and the plugins together, under the
edit-path budget, and shows the server's hover first, then each plugin's
below a rule. `range`, when given, is the text the hover describes (used when
the server names none). At most 64 KiB of Markdown per plugin.

A hover can also show a picture of the project below its text (API 1.28), such
as the file an image path names. Override `hover_image` and register it:

```rust
impl HoverProvider for MyPlugin {
    fn hover(&mut self, doc: &Document, at: Position) -> Option<Hover> {
        self.hover_image(doc, at).map(|h| h.hover)
    }
    fn hover_image(&mut self, doc: &Document, at: Position) -> Option<ImageHover> {
        Some(Hover::new("**logo.png**").image("assets/logo.png"))
    }
}
register_plugin!(MyPlugin, hover_image);
```

The path is absolute or relative to the project root. The IDE reads the file and
shows a thumbnail; the plugin returns no HTML, and URLs are not fetched. It needs
the `project.read` capability and a trusted project. PNG, JPEG, GIF and WebP files
up to 10 MiB and 32 megapixels are shown. Without the grant, in Restricted Mode,
and for a file that is outside the project (also through `..` or a link), missing,
of another format or over a limit, only the text shows. When several plugins name
a picture, the first usable one shows. See the `hover-image` fixture.

#### Deferred mouse-hover documentation

Use the opt-in `hover-append` provider (API 1.24) for work that may take longer
than the edit-path budget, such as translating documentation. It runs only
after the original mouse tooltip is visible; the existing `hover` provider and
explicit Quick Documentation (F1) are unchanged.

```toml
[capabilities]
optional = ["code.semantics"]

[[contributes.providers]]
kinds = ["hover-append"]
languages = ["java"]
```

Register with `register_plugin!(MyPlugin, hover_append)` and implement
`openidea_plugin::hover_append::HoverAppendProvider`. The callback receives up
to 16 KiB of unmerged language-server markup and its language, not the editor
buffer, file path or other providers' hover content. Return up to 16 KiB of
Markdown to append, or `None`. Only enabled plugins with the
`code.semantics` grant in a trusted project are called (up to four providers).
Network calls still need the corresponding network grants. Provide an
explicit opt-in of your own before sending documentation to a service.
The host bounds the background call and drops results for closed or stale hovers.
See the `hover-append` fixture for a plugin combining both exports.

#### Editor tab titles (API 1.26)

A plugin can provide plain-text titles and optional tooltips for matching project file tabs,
without changing file identity, breadcrumbs, or the Project view. Declare file name globs
(no directories) and the `project.read` capability:

```toml
[capabilities]
optional = ["project.read"]

[[contributes.editorTabTitles]]
patterns = ["module.yaml", "*.catalog"]
```

Implement `openidea_plugin::editor_tab_title::EditorTabTitleProvider` and use
`register_plugin!(MyPlugin, editor_tab_title)`. Its `present_tab(project, path)`
receives absolute paths; return `Some(EditorTabPresentation { title, tooltip })`
or `None` for the normal title. Both fields are optional. The first matching enabled
provider returning either field wins, in declaration order. Specialized IDE tab labels
and library-source tooltips retain precedence. The host paints the original tab while
waiting for a provider and caches its answer (including no answer) across split panes.
Call `Project::refresh_tab_titles(Some("relative/path"))` or pass `None` to ask again
for all matching open tabs in that project. The plugin is responsible for calling refresh
when its underlying data changes. See the `editor-tab-title` fixture.

#### Rendered documentation

Use the opt-in `rendered-doc` provider (API 1.25) to show alternate HTML in place of
an editor's rendered documentation comments — for example, a translation toggled
from the right-click menu of the rendered comment, as TranslationPlugin does in
JetBrains IDEs.

```toml
[capabilities]
required = ["editor.read"]

[[contributes.providers]]
kinds = ["rendered-doc"]
languages = ["*"]

[[contributes.commands]]
id = "translate-doc"
title = "Translate Documentation"
hidden = true

[[contributes.menus]]
menu = "renderedDoc.context"
command = "translate-doc"
when = "editorRenderedDoc && !editorRenderedDocTranslated"
```

Register with `register_plugin!(MyPlugin, rendered_doc)` and implement
`openidea_plugin::rendered_doc::RenderedDocProvider`. For each rendered comment the
IDE calls `render(doc)` with its path, language, style (`block` or `line`), offsets
(`start`, `end`), source text and the HTML it rendered, and shows the returned HTML
instead of the original (sanitized like documentation HTML), or keeps the original
on `None`. The answer is asked again when the comment is drawn, edited or after
`Project::refresh_rendered_docs(path)`. Answer from memory and call refresh when the
answer changes; at most 256 KiB of HTML is accepted. Only enabled plugins with the
`editor.read` grant in a trusted project are called.

`renderedDoc.context` is the right-click menu of a rendered doc comment. Only the
menu's `when` sees `editorRenderedDoc` (true there) and `editorRenderedDocTranslated`
(whether the comment currently shows the provider's HTML). Put these conditions on
the menu entry, not the command: a command's own `when` is evaluated against the
workbench context, where those keys are absent, so the entry would show greyed out.
The command's argument is JSON
`{path, language, style, start, end, text, html, translated}`. See the
`rendered-doc` fixture.

#### Diagnostics while typing

The `diagnostics` kind (API 1.3) checks unsaved documents in its declared
`languages` (`"*"` matches any language). Implement
`openidea_plugin::diagnostics::DiagnosticsProvider` and register with
`register_plugin!(MyPlugin, diagnostics)`:

```rust
impl DiagnosticsProvider for MyPlugin {
    fn diagnostics(&mut self, doc: &Document) -> Vec<Diagnostic> {
        // doc.path is absolute; doc.language is the editor language id.
        // doc.version identifies this snapshot; doc.text includes unsaved edits.
        check(&doc.text)
    }
}
```

The optional WIT export is `diagnostics-provider.diagnostics(document) ->
list<diagnostic>` in worlds `plugin-diagnostics` / `editor-diagnostics`. It uses the
same diagnostic record as `diagnostics.publish`, including 0-based UTF-16
ranges. The export-only world uses `editor-diagnostics` because `diagnostics`
already names the released host interface. The provider declaration supplies the current document without an
additional capability; host imports keep their usual capability checks
(`publish` still requires `project.read`). Providers run without an interactive
invocation, so they cannot open prompts or write to the active editor.

The host requests diagnostics about 300 ms after opening a document or after
its latest edit, under the editor-provider budget (normally 50 ms soft /
500 ms hard). It snapshots the buffer in the background, cancels superseded
requests, and drops older document versions. Documents over 2 MiB and virtual
library documents are excluded. Return an empty list to remove provider
problems. At most 5,000 diagnostics are retained per provider and document;
messages are limited to 4 KiB, source/code to 128 bytes.

Provider problems and manually published problems use separate producers,
`plugin-provider:<plugin-id>` and `plugin:<plugin-id>`, and both appear alongside
language-server diagnostics. Each producer replaces only its own results.
Closing the document/project or disabling, uninstalling, reloading or failing
the plugin clears provider results. A reclaimed idle instance keeps its results
until the next request. Requests and results stay with the originating project
and window, including when two windows edit the same path differently. Project
plugins receive documents only from the project where they were granted.

Native plugin tests can use `MockHost::refresh_diagnostics(&mut provider)` to
check the current versioned mock editor and `provider_diagnostics()` to inspect
its answers separately from `diagnostics()` (manual publishing). The mock call
is explicit; debounce and cancellation are exercised by the real Wasm host tests.

#### Inlay hints

The `inlay-hints` kind (API 1.3) shows short labels inside the code of
documents of the declared languages, such as a type after a call. Register
with `register_plugin!(MyPlugin, inlay_hints)` and implement
`openidea_plugin::inlay_hints::InlayHints`:

```rust
impl InlayHints for MyPlugin {
    fn inlay_hints(&mut self, doc: &Document, range: Range) -> Vec<InlayHint> {
        vec![InlayHint::new(range.start, ": string").kind(InlayKind::Type).tooltip("returns string")]
    }
}
```

`range` is the visible part of the document; hints outside it are dropped. A
hint's kind (`type`, `parameter` or `other`) decides which Inlay Hints setting
shows it. The host asks the language server and the plugins together, under
the edit-path budget, and shows both; the editor asks again after edits and
scrolling. Labels are cut at 256 bytes and tooltips at 1 KiB.

#### Syntax decorations

The `syntax-decorations` kind (API 1.20) paints a foreground colour on ranges of
an open editor. It is how a plugin can colour syntax — for example keys at
different depths — using the colours of the active theme. Register with
`register_plugin!(MyPlugin, syntax_decorations)` and implement
`openidea_plugin::syntax_decorations::SyntaxDecorations`:

```rust
impl SyntaxDecorations for MyPlugin {
    fn syntax_decorations(&mut self, request: &SyntaxDecorationRequest) -> Vec<SyntaxMark> {
        let Some(node) = request.nodes.iter().find(|n| n.parent.is_some()) else {
            return vec![];
        };
        vec![SyntaxMark::new(node.range, "rainbow-1")]
    }
}
```

```toml
[capabilities]
required = ["editor.read"]

[[contributes.providers]]
kinds = ["syntax-decorations"]
languages = ["yaml"]
```

The [syntax decorations test plugin](../crates/ide-plugin/tests/fixtures/syntax-decorations)
demonstrates the provider on JavaScript.

The host sends one `SyntaxDecorationRequest` for the ranges it is painting
and a bounded syntax snapshot of at most 8192 nodes. Visible ranges are added
first. Sticky header lines, which can sit outside the viewport, are added
after them and only while the request still has room. A request holds at most
32 ranges. When the visible ranges already fill that budget, a sticky header
is left out and keeps the syntax highlighter's colour.

Each node has the parser's `name`, a UTF-16 `range`, and `parent` as an index
into that same list, or none. Index 0 is a real node. The list is ordered by
position, so a parent index may be greater than the child's index. The
snapshot contains the nodes that overlap the requested ranges and the
ancestors needed to reach them, until the node budget runs out. It can be a
partial tree: the editor does not parse the rest of the file for the plugin,
and the host does not run a second parser. `parent` is none when that ancestor
was not included. None does not mean the node is the root of the real tree;
truncation can drop an ancestor and keep the child. Node names belong to the
editor's parser. They are not a vocabulary shared by every language, and a
plugin must not treat a name as stable across parsers.

`document.version` is the host buffer version when the call starts. A result
whose document changed before the call finished is discarded. The editor also
discards a result when the viewport, the syntax tree or the document moved
while the plugin was running, and it does not ask again for a selection change
alone. Edits, scrolling, folding, syntax updates, enabling the plugin and
plugin setting changes ask again. A theme change does not. Rainbow tokens
are theme variables, and a mark's own colours already cover both kinds of theme.

A mark is either a token or its own colours. The tokens `rainbow-1`,
`rainbow-2`, `rainbow-3`, `rainbow-4` and `rainbow-5` map onto the existing
`--syn-rainbow-1` … `--syn-rainbow-5` colours of the light and dark themes. For
colours outside that palette, set `foreground` (`SyntaxMark::colored` in the
Rust SDK): `#rrggbb` or `#rrggbbaa` for dark themes and for light themes, the
same colour format as `decorations.set-styled`. The host drops a mark with an
unknown token or an invalid colour; a plugin cannot send CSS, HTML, a script, a
class name or a theme variable. The mark changes the foreground only; font weight
and style stay as they are. The editor stylesheet, not the plugin, picks the dark
or light colour when the theme changes. The mark is drawn inside the syntax highlighter's span, so it overrides that
span's foreground colour. Existing
`decorations.set` and `decorations.set-styled` sets are unchanged and stay on
their own layer. Where a syntax-decoration mark covers the same characters,
its foreground is the inner one, so it wins over a `set-styled` colour; a
background or underline from `set-styled` still shows.

The host sends a snapshot only to plugins with an `editor.read` grant that
declared the document's language. The document must be open in the calling window. A
project plugin still only receives documents inside the project where it was
granted. The plugin cannot ask for a different document. Ranges outside the
document or outside the requested ranges, a parent index that does not point
at a node in the list, and more than 10,000 marks are dropped. One plugin's
marks never replace another's. When several plugins mark the same range, declaration
order is kept and the earlier plugin's mark is the inner span, so its colour
is the one that shows. Ranges that only partly overlap are split where they
meet. Each plugin keeps the characters only it covers, and the shared
characters are nested. Plugin id does not decide that case.

The editor waits 50 ms and syncs pending edits before sending one request
for the latest snapshot. A new refresh or a closed editor cancels a pending
or in-flight request. Calls use the editor-provider deadline (normally 50 ms
soft / 500 ms hard) and the same fuel and memory limits as other providers.
The editor discards answers superseded by a document, viewport, syntax tree
or provider change. Disabling or uninstalling a plugin
stops its actor, which drops a call that actor was still running; other
plugins' answers in the same request are kept. A timeout, a trap or an invalid
answer contributes no marks. Disabling, uninstalling or unloading the plugin
removes its marks. An answer already in flight is not applied after the plugin
set changes. Closing the editor drops the marks with the editor, and a
response that arrives after the editor is gone is ignored. An idle reclaimed
instance is asked again on the next refresh; its previous marks stay until
that answer arrives. A document the editor opened as past the code insight
file size limit is not sent. That limit is the user's Editor setting (1–50
MiB, 5 MiB by default), decided when the document was opened. There is no
separate fixed character ceiling.

The provider runs in the text editor. The diff viewer and notebook cells do
not ask it.

Plugins built for an older API keep working. `set`, `set-markdown` and
`set-styled` are unchanged. A component that does not export
`syntax-decorations-provider` is not called.

#### Additional language features (API 1.4)

Declare the following kinds under `[[contributes.providers]]`, with
`engines.openidea = "^1.4"`, implement `language_features::LanguageFeatures`,
and register `register_plugin!(MyPlugin, language_features)`:

| Kind                  | SDK method                                       | Host policy                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `formatting`          | `format(doc, range, options)`                    | Settings › Editor › Code Style › Formatter › Plugin Formatters selects a plugin per language (shown once an enabled plugin provides a formatter); it takes precedence over automatic formatters. Explicit external-formatter actions still select that tool. Format Document, Selection and format-on-save share this choice. Uses the 5-second command budget. |
| `signature-help`      | `signature_help(doc, at)`                        | Used when LSP returns no signatures. Parameter labels accept literal text or UTF-16 offsets within the signature label.                                                                                                                                                                                                                                         |
| `document-highlights` | `document_highlights(doc, at)`                   | Appended to LSP highlights; the LSP wins duplicate ranges. Kinds are `text`, `read`, `write`.                                                                                                                                                                                                                                                                   |
| `document-links`      | `document_links(doc)`                            | Appended to LSP links, in the same Ctrl/⌘-click UI. Targets are absolute paths, paths relative to the project root, or HTTP(S) URLs. Other URI schemes are ignored.                                                                                                                                                                                             |
| `code-lenses`         | `code_lenses(doc)`                               | Rendered beside LSP and built-in code-vision lenses. Clicks invoke only the returning plugin's declared command.                                                                                                                                                                                                                                                |
| `selection-ranges`    | `selection_ranges(doc, at)`                      | Extend Selection prefers valid plugin ranges, innermost to outermost, then falls back to tree-sitter.                                                                                                                                                                                                                                                           |
| `folding`             | `folding(doc)`                                   | Merged with tree-sitter folds, deduplicated by start/end lines. Applies to any declared language; `syntax-provider.folding` remains available for a plugin's own languages.                                                                                                                                                                                     |
| `colors`              | `colors(doc)`, `color_presentations(doc, color)` | Color Preview shows swatches and the native picker. A presentation replaces the original range; multiple presentations open a chooser. Channels are finite floats in 0–1.                                                                                                                                                                                       |
| `document-symbols`    | `document_symbols(doc)`                          | Structure and breadcrumbs use these only when LSP returns no document symbols (including an empty list); otherwise LSP symbols win. Tree-sitter is the final fallback.                                                                                                                                                                                          |
| `implementation`      | `implementation(doc, at)`                        | Merged with LSP Go to Implementation, deduplicated by location.                                                                                                                                                                                                                                                                                                 |
| `type-definition`     | `type_definition(doc, at)`                       | Merged with LSP Go to Type Declaration, deduplicated by location.                                                                                                                                                                                                                                                                                               |
| `gutter-actions`      | `gutter_actions(doc)`                            | Buttons beside line markers. Clicks invoke only the returning plugin's declared command, with its optional string argument and the editor window/project context. After an edit the buttons are inert until the provider answers for the new text. Icons accept the same names, aliases and declared marker SVG paths as line markers.                          |
| `hover-actions`       | `hover_actions(doc)`                             | Left-edge actions revealed by line-edge hover, with an anchor line and an inclusive trigger line range (API 1.14).                                                                                                                                                                                                                                              |

The optional WIT interface is `language-features`, in worlds
`plugin-language-features` / `editor-language-features`. Its own `document`
record contains path, language, version and unsaved text. All functions are
present in the interface from its first release, but the host calls only
kinds declared by the plugin. No additional capability is required for the
supplied document; host imports retain their normal permission checks.
Except formatting, these calls use the editor-provider soft/hard budgets.
Missing/unavailable LSP services permit plugin results; other LSP errors
remain errors.

`document-symbol.parent` is an index in the returned flat list. A parent
must precede its children and contain their ranges; invalid parents become
roots, and outline depth is bounded to 64. Symbol/fold/highlight kinds are
strings so later host versions can recognize new ones. Unknown kinds use
neutral UI defaults. Invalid document ranges are dropped. Each list is
limited to 10,000 items; signature help retains at most 100 signatures and
100 parameters each, presentations at most 100 strings. Text is bounded to
64 KiB per string. Format edits must be valid and non-overlapping.
Disabling a selected formatter reports it as unavailable rather than silently
formatting with another provider. Format-on-save uses the editor's existing
Format on save setting. Native tests can obtain the current unsaved snapshot
with `MockHost::provider_document()` and call the traits directly.

#### Embedded languages (API 1.4)

Implement `language_features::Injections`, declare `kinds = ["injections"]`
for the host language, and register `register_plugin!(MyPlugin, injections)`.
The optional `injections` interface has worlds `plugin-injections` /
`language-injections` and returns `{range, language}` entries. Ranges use
host-document UTF-16 coordinates. The editor refreshes them after edits
(300 ms debounce) and highlights each slice using the embedded language's
CodeMirror parser and current color scheme, over the host tokens.

To choose an embedded language from a template's target file name (API 1.28), strip the
template suffix and ask the host with `host::language_for_path`, instead of keeping a
hardcoded extension map:

```rust
let base = doc.path.strip_suffix(".j2").unwrap_or(&doc.path);
let Some(language) = openidea_plugin::host::language_for_path(base) else {
    return vec![];
};
// use `language` for Injection { range, language }
```

Completion, hover, diagnostics and additional language features use embedded
languages' **plugin** providers. A virtual document keeps the original path,
version and newlines, replaces text outside all ranges of that language with
spaces, and changes the language id. One space is emitted per UTF-16 unit,
so emoji outside a range do not shift its positions. Point requests ask the
embedded language at the caret before the host language. Document features
filter results to their injected ranges, and diagnostics outside those
ranges are dropped. Completion replacement/additional edits are confined to
the embedded ranges. Ranges are half-open; the end belongs to the host.

At most 1,000 non-overlapping injection ranges and 32 embedded languages
are routed per document. Earlier ranges in document order win overlaps.
Documents over 2 MiB are excluded. Invalid ranges, self-injections and invalid
language ids are ignored. Injections are not applied recursively. The same
server-side plugin host handles remote editing.

When the embedded language has configured language servers, the host also
routes completion (including resolve), hover, signature help, definition,
declaration, type definition, implementation, references, document highlights
and code actions to those servers inside the range. Each range gets its own
masked document, even when several ranges share a language. At most 32 LSP
documents are kept per host document; the same 2 MiB document limit applies.
These documents use non-existent sibling paths with the embedded language's
extension, so servers can discover project configuration. They are never
written to disk. Servers start through the usual settings, project trust and
installation flow; a missing server does not prompt again on each edit.

Edits invalidate old ranges immediately. The host refreshes them after the
300 ms debounce, or before a position request, synchronizes retained documents
with `didChange`, and closes documents when their range disappears, the plugin
is disabled or the host document closes. Results into these documents map back
to the host path and are clipped to the range; locations in other files pass
through. Replacement edits crossing a boundary and resource operations on
virtual paths are dropped. Completion and code-action resolve keep their
originating range/server, and stale results cannot resolve after an edit.
Diagnostics are restricted to each range, labelled with the embedded server's
name and merged with that server's other diagnostics for the host file. They
clear when the range disappears. Formatting and rename use the host server.
Remote projects use this same host-side LSP lifecycle and routing.

### Rename participation (API 1.21)

Declare `"rename"` in `[[contributes.providers]]` for the languages whose
symbols the plugin can rename, implement `RenameProvider` and register it with
`register_plugin!(MyPlugin, rename)` (WIT: `rename-provider`, world
`plugin-rename`).

- `prepare_rename(doc, at)` is asked only when the language server has no
  rename target there (no server, or it answers none). The first plugin range
  is the editable range.
- `rename(doc, at, new_name)` returns edits per file. When the language server
  renames, plugin edits are added to its edit (an edit overlapping one already
  there is dropped), so a plugin can update references the server doesn't know
  about, such as a mapper XML naming a Java method. Without a server, the
  plugins' edits are the whole rename.
- Edit paths must resolve inside the project's writable roots; any other path
  fails the rename. When plugin edits join a server's rename, or the rename
  spans more than one file, the preview opens.
- Calls use the command budget and honour cancellation. Host imports keep
  their normal capability checks.

### Rename policy (API 1.27)

A plugin can opt into a policy without providing rename edits. Declare the
`rename-policy` kind for the relevant editor languages and export
`RenamePolicyProvider` with `register_plugin!(MyPlugin, rename_policy)`.
This is an optional separate component export (`rename-policy-provider`);
existing API 1.21 rename components do not need to change.

```toml
[[contributes.providers]]
kinds = ["rename-policy"]
languages = ["toml"]
```

- `rename_veto(doc, at)` returns `NotApplicable` for anchors the plugin
  does not govern (including other files in the same language), `Allowed`
  to permit the rename and opt into name validation, or `Rejected(reason)`
  to show a refusal before editing. Inspect the document path and position to
  restrict the policy to the intended files and symbols.
- `validate_name(doc, at, new_name)` returns an optional refusal message
  for a proposed name. The host opens the name dialog for applicable symbols,
  validates input inline and rechecks the policy before computing rename edits.
  This applies to indexed, native-server and plugin-provided symbol renames.
- A check must complete within the edit-path budget. If a declared, enabled
  policy fails or times out, the rename does not proceed. No new capability
  is required; normal host import permission checks still apply.
- Project-tree file and directory rename actions are not in scope.

The `rename-policy` fixture shows a policy on indexed names without an edit
provider.

### Snippets (API 1.4)

Contribution-only or code plugins can package read-only live templates:

```toml
[[contributes.snippets]]
language = "sql"
path = "snippets/sql.json"
```

```json
{
  "Select rows": {
    "prefix": ["sel", "select"],
    "body": ["SELECT ${1:column}", "FROM ${2:table}$0"],
    "description": "Select rows from a table"
  }
}
```

`prefix` and `body` each accept a string or an array of strings (body lines
join with newlines). Numbered `$1`, `${1:default}` and final `$0` placeholders
use the existing linked live-template fields, in numeric tab order; `\$`
escapes a literal dollar. VS Code's file, clipboard and date variables
(`$TM_FILENAME_BASE`, `$CLIPBOARD`, `$CURRENT_YEAR`…) are filled in; other names
and transforms stay as written. They appear in completion, Tab expansion and
Settings › Editor › Live Templates, grouped by the plugin name and read-only.
Disabling or removing the plugin removes them. Plugin locales translate
`description`; prefixes and bodies remain code. Installation and
`openidea-plugin check` validate every entry and package path. Limits: 1 MiB
per file, 1,000 named entries, 32 prefixes per entry, 64 KiB per body, 4 KiB
per description. No additional permission or runtime export is needed.

### Additional menu locations (API 1.4)

`[[contributes.menus]]` also accepts `editor.title` (the editor tab bar's
actions area), `mainToolbar`, `problems.context` and `searchResults.context`.
The existing `when` clauses apply alongside command enablement. Toolbar
icons use the command's optional API-1.4 `icon`, then the plugin manifest
icon. A command icon may be a built-in icon name or a package SVG path,
validated and bundled at installation. Context menus also support the
existing submenu grouping.

Commands receive the usual invoking window/project/editor context. For a
problem or search match, `selected-paths` contains its file and the command's
string argument is JSON `{ "path": "…", "line": 0, "column": 0 }`; lines
and columns are zero-based and columns are UTF-16 units. Editor-title and
main-toolbar actions use the focused editor context.

### Network and secrets

`host::fetch` requires `net:<host>` for HTTPS and loopback HTTP. API 1.4 adds
`net.http:<host>` for unencrypted HTTP to other hosts; it does not imply an
HTTPS grant. Both use the same wildcard rules. Each redirect is checked before
connecting to the destination; HTTPS → HTTP also requires `net.http:<host>`,
even on loopback. Responses are limited to 16 MiB. Requests run on the project
machine. A manifest using `net.http:` or `ipc:` declares `engines.openidea = "^1.4"`.

A plugin instance runs one call at a time, so a command or view waits while
another call of the plugin is inside `host::fetch`. API 1.26 adds
`host::start_fetch(request, timer)` (`net.start`) for requests the plugin should
not wait in: background refreshes and prefetching. It checks the request exactly
as `fetch` does (grants, the `net:ask` question, secrets, body size), so a
refused request fails at once and nothing connects, then returns a
`PendingResponse` while the request runs in the IDE. `poll()` never waits: it
returns `None` while the request is in flight and then the outcome `fetch` would
have returned, once (later polls fail with `invalid`; after `cancel()`, with
`cancelled`). `timeout_ms` bounds the whole request (default 30 s, at most
120 s), not the call that started it. With a `timer` id, the IDE fires that
`events.schedule` timer (`Event::Timer`, in the window of the starting call)
when the request finishes, so poll there rather than on a schedule of your own.
At most eight requests are pending per plugin, counting finished ones not yet
polled. Dropping the `PendingResponse` cancels the request, and so does stopping
the plugin; keep it in the plugin's state until it is polled. In tests,
`MockHost::finish_fetches()` finishes the started requests and returns the
timer events to deliver.

Redirects can be turned off for one request (API 1.28), so that its credentials and
data stay within the endpoint it names:
`host::fetch_with_options(request, &HttpOptions::default().follow_redirects(false))`,
and likewise `host::fetch_stream_with_options` and `host::start_fetch_with_options`
(`net.fetch-with-options`, `net.fetch-stream-with-options`, `net.start-with-options`).
The first response is then the outcome: a `3xx` arrives with its status, headers and
body, and its `location` is not contacted, even on the same origin. Secrets echoed in
it are replaced by their placeholders as in any response. The functions without
options follow redirects as before. In tests, `MockHost::request_options()` returns
the options of each request. The sample is
`crates/ide-plugin/tests/fixtures/net-redirects`.

A plugin with `net:ask` (API 1.5) may reach an HTTPS (or loopback) host that is
not in the manifest: the first request asks the user, naming the plugin and the
full host, with **Allow once**, **Always allow** and **Deny**. "Always" is
remembered per exact, normalized host in the grant ledger and never asks again; the allowed
hosts are listed in the plugin's permissions (Settings › Plugins), where each
can be removed to ask again. Remote sessions offer **Allow for this session**
and **Deny** instead: approval is kept only in memory until the remote connection ends.
Unattended calls to a host that is not yet allowed return `denied` without a dialog,
so the plugin should tell the user to run the action once interactively. Plain HTTP
to other hosts never goes through this flow: declare `net.http:<host>`. A
manifest using `net:ask` declares `engines.openidea = "^1.5"`.

A setting-derived grant, `net:setting:<key>` (API 1.18), names a `string` or
`array` setting of the plugin's own schema instead of a host; `net.http:setting:<key>`
is the same over plain HTTP. The key is checked at install like the other manifest
checks, and the manifest declares `engines.openidea = "^1.18"`, or `"^1.28"` for an `array`. A `string` setting
lists bare hosts or HTTP(S) URLs separated by whitespace (spaces or newlines). A
string array parses each item as one host. An object table takes hosts only from
columns whose schema is `"format": "uri"`; username, password and other columns
are never hosts. An array table with no such column fails the install check. An
invalid item rejects the whole value. Each transport's dialog lists the distinct
pending hosts and states plainly that a `net.http:` connection is unencrypted.
**Deny is the default**: only an explicit approval materializes the host, which
then behaves exactly like a `net:<host>` (or `net.http:<host>`) grant — all ports,
no subdomains, `*` refused, redirects unchanged. A value that reaches the plugin
any other way (a hand-edited settings file, a project settings file, a value
written by the plugin itself) is not approved: the plugin's permissions show the
host as pending with an **Approve** action. Reordering addresses or rows, editing
paths, or changing a non-URI column retains approvals. Removing a host drops its
approval; adding it back requires new consent. The approved hosts are listed next
to the `net:ask` ones and revocable. Unattended calls to a pending or revoked host
return `denied` without a dialog, like `net:ask`; on remote hosts the approval is
kept for the session only.

A host answer covers all ports of that host, like `net:<host>`, and never
covers subdomains or wildcard patterns. IDNs are shown in ASCII (punycode);
IP literals use their canonical form. Redirects are checked against the
request's grants and cannot open another permission dialog. Deny is the
default button; dismissal refuses the request. Only one network question per
plugin may be pending; a refusal or dismissal suppresses further questions
for 30 seconds, even for other hosts. Hidden windows refuse new questions and
close pending ones. Automatic event handlers and providers do not ask.
Removing `net:ask` during an update or revoking it clears remembered hosts;
uninstalling removes the plugin's ledger entry.

`ipc:<path>` grants a local byte stream: an absolute Unix socket path (the host
expands `~/`, `$TMPDIR/` and `$XDG_RUNTIME_DIR/`) or `\\.\pipe\<name>` on Windows.
Only a grant's last path segment may contain `*`, for example
`ipc:$TMPDIR/discord-ipc-*`. It never grants TCP. A remote project's connection
runs on the server. Reads and writes honor cancellation and the call budget;
reads return empty bytes on timeout or EOF, and each operation is capped at 1 MiB.
Like `process` and `net`, connect, write and read stop shortly before the call's
deadline, so a peer that stalls comes back as an error (or an empty read) the
plugin can handle, not a timeout of the whole call. A write that fails may have
sent part of its bytes; drop a framed connection after one.

Secrets declared under `[[contributes.secrets]]` are entered by the user in
Settings › Plugins and kept in the system keychain. Plugins with `secrets`
can write `{{secret:<name>}}` in a request header or, since API 1.23, in a UTF-8
request body. The host substitutes the calling plugin's secret after checking
its network grant. It percent-encodes body values for
`application/x-www-form-urlencoded` and passes binary bodies through as supplied.
Redirects cannot forward expanded secrets to another origin. The host replaces
direct echoes of expanded values in response headers and bodies with their
placeholders. `host::secret_is_set(name)` tells whether the user has entered one.

API 1.4 can also store or delete declared secrets with `host::secret_set` and
`host::secret_delete`; the plugin still cannot read them. An OAuth flow uses
`begin_loopback("oauth/callback")`, `ui.open-url` with its `redirect_uri()`,
`wait`, an authorized `net.fetch` code exchange and `secrets.set` for the token.
The listener binds only `127.0.0.1` on a random port on the **desktop**, including
for remote projects, serves "You can close this tab", then closes. There are
no OS URI callbacks or `on-uri` activation. Validate OAuth state in the plugin.

Window status overrides, command execution, loopback creation/waiting and
output reveal are valid only in a command or event from a window. The Vim
context key `vim.mode` is `normal`, `insert`, `visual` or `replace`, and empty
when Vim is disabled. Subscribing to the three new event kinds, including
`on-event:<kind>` activation, requires `engines.openidea = "^1.4"`.

Settings › Plugins lets the user choose the executable of a `process:<name>`
grant globally or for the current project. The native chooser's selection is
approved again and pinned by path and content hash. Project choices override
the global choice for runs, process handles, terminals and log panes. Resetting
a choice verifies its fallback, or revokes the grant if that is unavailable.
The plugin continues to call its declared program name.

If the file changes during an upgrade, starting it from a user command
or a direct view interaction opens a review of the replacement. **Allow new
version** confirms the same path in the original scope and continues the
pending call. The execution host checks the file again before saving.
**Deny** or closing the dialog returns `denied`. Further attempts in this
session stay blocked for that version until you approve it in Settings.
Timers and background events cannot prompt. A plugin language server that
cannot start because its executable changed offers **Review** in a notification.
Older approvals may have no recorded file size, modification or approval time.

With `engines.openidea = "^1.26"` a plugin can handle a tool installed after
the user granted `process:<name>`. Call `host::program_state` to check the
same file that a run would use, including the project's override. The check
does not search `PATH`, reveal a path or start a process.

- `NotGranted` means the permission is undeclared or refused.
- `NotApproved` means the user granted the permission but no file was pinned.
  Installing the tool alone leaves the state unchanged.
- `Changed` means the pinned file is missing or no longer matches. In
  **Settings › Plugins**, select the scope that owns the approval. If the file
  was replaced, **Approve new file** lets you review and confirm the replacement
  at the same path in that scope without searching `PATH`. If the file is
  missing, use **Choose executable…** or **Reset executable**.
- `Ready` means the approved file still matches.

In a command invoked by the user, for example:

```rust
if host::program_state("checkstyle", Some(&project))? == ProgramState::NotApproved {
    host::approve_program("checkstyle")?;
}
let output = project.run_process("checkstyle", &args, None)?;
```

`approve_program` looks up the program on the plugin host's `PATH` and
shows the user its absolute path. **Allow** pins that file globally and
returns `Ready` immediately. Project overrides remain in effect. In remote
projects both the check and the lookup run on the server. The call returns
`NotFound` if the tool is missing and `Cancelled` if the user declines.
It cannot replace a pin or grant a permission. Only request approval from
a user action in a window. Activation, providers and background work get
`Invalid`. Use `MockHost::set_program_state` to exercise each state in tests.

### Git branch menus and revision comparisons

Plugins using API 1.21 can add commands to the top Git branch popup and to the
context menu of local and remote-tracking branch rows. The branch row menu is
shared by the popup and the Git Log Branches pane.

```toml
[[contributes.menus]]
menu = "git.branches.popup"
command = "compare-release"

[[contributes.menus]]
menu = "git.branch.context"
command = "compare-branch"

[[contributes.menus]]
menu = "git.log.context"
command = "export-commit"
submenu = "PatchExport"
```

Declare `vcs.read` for the comparisons. In a Git menu command,
`Invocation::git_action_context()` gives the repository roots captured for
that command. A branch row also supplies its short name and full ref, such as
`refs/heads/release` or `refs/remotes/origin/release`. A merged branch row can
identify more than one repository. For `git.log.context` (API 1.26, shown on
Git commits in Git Log and File History, with `submenu` grouping), `branch` is
`None` and `Invocation::git_action_commits()` returns the selected commits
(`repository`, full lowercase `hash`, and `subject`) in display order (newest
first), also under `vcs.read`. A command run from Find Action or a shortcut
has no Git menu context, so it can use its usual repository picker.

With `vcs.read`, `host::open_revision_comparison(&RevisionComparison)` opens
the IDE's own comparison of two Git commits: a tab of the Compare tool window
with the changed-file tree, as **Compare Versions** in the Git Log does. It
takes a mapped repository root of the invoking window's trusted project and two
full commit hashes, optionally with display labels; the IDE checks that both
commits exist in that repository. The call returns once the tab is open; read
errors appear in the tab. For a three-dot comparison, resolve the merge base and
`HEAD` in the plugin and pass those two hashes.

```rust
use openidea_plugin::{host, RevisionComparison};

host::open_revision_comparison(&RevisionComparison {
    repository,
    left: merge_base,
    right: head,
    left_label: Some("Merge base".into()),
    right_label: Some("HEAD".into()),
})?;
```

### Project view panes

Declare a pane to add an entry to the Project tool window's existing pane menu.
Plugins need API 1.21 and the `project.read` capability for the native node data.

```toml
engines.openidea = "^1.21"
wasm = "dist/plugin.wasm"

[capabilities]
required = ["project.read"]

[[contributes.projectViewPanes]]
id = "go-folders"
title = "Go Folders"
weight = 10
```

Plugin panes appear after the built-in panes, in ascending `weight` order
(default `0`). Implement `project_view::ProjectViewProvider` and use
`register_plugin!(MyPlugin, project_view)`. While the pane is active, the IDE
calls `modify_children` for loaded project directories with the local pane ID,
the native parent and its immediate children, and the active view options as a
JSON object. The default Project pane is available from the same menu.

Return a flat list of `ProjectionNode`s. Use `ProjectionKind::ExistingNode` with
an input child's ID to preserve its original file icon, Git status, children
and file actions. To group `mod_A_1.go` and `mod_A_2.go`, return a
`ProjectionKind::VirtualFolder` with a stable ID such as `mod/A`, then list both
native IDs with `parent = Some("mod/A")`. A virtual folder can itself have a
virtual parent. With no `icon`, it uses the native folder icon. The IDE scopes
virtual IDs to the pane and native parent. Omitted native children remain at the
end in native order. Return `None` to keep the original child list.

`inline_folders` (API 1.27, optional) names folders by path, below or equal to
the parent, whose own rows disappear: their children, arranged by their own
`modify_children` call, show in their place. Inlining `src` puts the source sets
directly below their module; inlining the project root shows its children at the
top level. An older IDE ignores the export and keeps the rows.

The call shares the time budget of `modify_children` and has the same limits. If
it fails, takes too long or names too many folders, every folder keeps its row.
So does a folder that is empty, still loading or cannot be read. The children
follow the view options for hidden and excluded files as they would below their
folder's row, and rows with the same name show the folder they come from.

Rows are still real files and folders: **New**, **Paste** and a drop on the
parent's row act on the parent, never on an inlined folder, which has no row to
act on. On a row that took a folder's place they act on that row's own path.

After rules change, call `host::refresh_project_view("go-folders", None)` or
pass the affected real directory. Stable virtual IDs let the pane retain its
expanded folders and selection across refreshes. Use
`host::select_in_project_view("go-folders", path, None)` to select a real path
through its virtual ancestors, or pass `"project"` to select it in the default
pane. Selection runs in the invoking window and focuses the tree by default.

`projectView.context` menu items can set `projectViewContext = true` to receive
a JSON command argument with `viewId` and `nodes`. `viewId` is the active
built-in ID or `plugin:<plugin-id>:<pane-id>`. Each selected node includes `id`
and `kind` (`file`, `directory`, or `virtualFolder`), with `path` for real nodes.
Real paths also remain available through the command context's selected paths.
Menu `when` expressions can use `projectViewId` and `projectViewNodeKind`, with
the latter corresponding to the first selected node. Existing menu items keep
their path argument.

### Clone sources (API 1.21)

`[[contributes.cloneSources]]` adds an entry to the source list of **Get from
VCS** — the Clone Repository dialog of the welcome screen and of
`File › New` — so a hosting service the plugin knows can list its repositories
next to the built-in GitHub one.

```toml
engines.openidea = "^1.21"

[[contributes.cloneSources]]
id = "gitee"
label = "Gitee"
icon = "branch"
web = "clone/index.html"
```

`label` is localized through `locales/<tag>.json` like other contribution titles,
and `icon` takes an IDE icon name or a package SVG (`icon = "icons/gitee.svg"`),
as on a view.
`web` is required: a source without a page would show an empty pane, so
`openidea-plugin check` rejects it. The page lives in a directory of the
package, like a view's `web`, and may load only the files in it (4096 files,
256 MiB, no links leaving the package).

The page runs in the same sandboxed frame as a web view — an opaque origin with
no network and no IDE API — and talks to the plugin's code with
`openidea.postMessage` / `openidea.onMessage`. The plugin receives that text as
a `message` view event for the key `cloneSources/<id>` (so
`register_plugin!(MyPlugin, views)` handles it like any view event) and answers
with `views.post_message("cloneSources/<id>", …)`. To hand a repository to the
dialog:

```js
openidea.postMessage(JSON.stringify({ op: "clone-url", url: "https://gitee.com/acme/widgets.git" }));
```

The dialog fills its URL field with it and switches to its normal form (target
directory, shallow clone), so git only runs what the user confirms. Any other
text reaches the plugin unchanged.

### Reviewable diffs

With `engines.openidea = "^1.24"`, call
`host::open_review_diff(&file_diff, key, path, &review)` from a window command or event
(or with `^1.25`, `host::open_review_diff_at(&file_diff, key, path, &review, line, side)`
to scroll to zero-based `line` of `side`, clamped to that side's last line).
The existing `open_diff` and `open_file_diff` calls stay read-only. The key identifies
the immutable revision in your plugin. The path names the file and picks its syntax
highlighting. Neither value grants access to a local file. Opening the same key, path
and diff again while its tab is open in that window focuses the tab and replaces its
threads and permissions with the new snapshot (unsent drafts stay); its session and
pending action are kept. Another key or diff opens its own tab.

`DiffReview` contains `can_comment` and a list of threads. Each thread has a unique
ID, an existing side, a zero-based inclusive line range, resolved state, reply and
resolve permissions, and one or more plain-text comments with author and date.
The last line anchors the discussion. Use stable IDs across updates.

In `handle_events`, call `event.diff_review_action()` to get the original key and
path, a request ID and a `Comment`, `Reply` or `SetResolved` action. Only the plugin
that opened this comparison receives the event. Check permissions and revision on
your server before writing. Answer once in that window with
`host::reply_diff_review(&event.request_id, Ok(&updated_review))` or
`Err("message")` as the second argument. The new snapshot replaces all threads and
permissions. Errors keep the draft. The host accepts one pending action per session
and waits up to 30 seconds. A timeout does not imply that a remote write failed.

Each plugin can open 32 review diffs per window. Keys, paths and thread IDs are
limited to 256 UTF-16 code units each, author and date to 128 each. A snapshot
allows 1,000 comments, 64 KiB per body and 1 MiB of bodies in total.
See the [execution fixture](../crates/ide-plugin/tests/fixtures/execution/src/lib.rs)
for the round trip.

### Read-only change reviews

With `engines.openidea = "^1.24"`, set `review = true` on a native
`[[contributes.views]]` tool window. Implement the
[change-review provider](../wit/change-review.wit) as in the
[Rust sample](../crates/ide-plugin/tests/fixtures/change-review/src/lib.rs).
Each mount gets its own resource, even in two windows on the same project.
Return `none` from `open` to use the ordinary view provider for that mount.

Return groups before their children. Keep grouping and expansion on the
resource. The host renders the tree, handles selection and calls `read-preview`
only for the selected file while the inline preview is visible. Echo both target
keys. The row key tracks selection. The comparison key identifies the exact
pair of immutable snapshots, so keep it stable across regrouping and change
it when either side changes.

A file's `status` is `added`, `modified`, `deleted`, `renamed`, `copied`,
`untracked`, `conflicted` or `type-changed`; the review's `grouping` and
`set-grouping` are `directory` or `flat`. These are strings so later IDEs can
add values: an IDE shows a status it doesn't know as `modified`. Events and
preview bodies added later arrive as `other(extension)`; ignore kinds you
don't know.

On activation, call `change-review-views.open-diff` with that target and
literal sides. A missing side represents an addition or deletion. The IDE
opens the read-only Diff in the originating window. For Locate, reveal the
exact comparison and its ancestors or return `not-found`. The host drops
the resource on unmount or project close.

By default, **Preview Diff** starts on and selecting a file previews it
inside the tool window. Set `reviewInEditor = true` alongside `review = true`
to start with **Preview Diff** off and preview selections in a reusable,
read-only Diff tab in the same window, even when ordinary preview tabs are
disabled. Turn **Preview Diff** on to return to inline previews.

In editor preview mode, a single click or keyboard navigation can send
`activate` after `select` so the plugin can open the Diff. Opening a context
menu does not activate the file. If the same comparison is already open for
this review, the host reuses it without another `activate`. Double-click or
Enter keeps the tab open. Keep `activate` safe to repeat while browsing.
For example, use a separate action to mark a file as reviewed.

Toolbar labels and status text use the plugin's translation catalog. File
names and comparison keys stay unchanged. The focused review exposes Preview
Diff, Select Opened File, Group by Directory, Expand All and Collapse All in
Find Action and Settings → Keymap under Plugins.

### Views and custom editors

A view is data: a toolbar, a body — `Tree`, `List`, `Form`, `Table`,
`Message` or `Html` — and a status line. Declare it, then
`register_plugin!(MyPlugin, views)` (or `(MyPlugin, providers, views)`) and
implement `openidea_plugin::views::Views`:

```rust
impl Views for MyPlugin {
    fn render(&mut self, view: &str, viewport: Option<Viewport>, ctx: &Invocation) -> Result<View, Error> {
        Ok(View::new(Body::Tree(vec![TreeItem::new("a", "A").expandable(self.open)]))
            .button(Button::new("refresh", "Refresh").icon("refresh")))
    }
    fn handle(&mut self, view: &str, event: ViewEvent, ctx: &Invocation) -> Result<(), Error> {
        if let ViewEvent::Expand(_) = event {
            self.open = true;
            host::refresh_view(view);
        }
        Ok(())
    }
}
```

The IDE draws the view with its own components (theme, keyboard, speed
search) and sends what the user does: buttons, select / activate / expand /
collapse of items, form fields, table cells, inserted and deleted rows, and
`html` messages. A tree is a flat list whose items name their `parent`; an
`expandable` item gets its children when it is expanded. A table gets only
the rows it shows (`viewport`): report `total_rows` and return those.
For a table the user can sort by clicking a header, build it with
`Body::sortable_table(&table, sort)`: it travels as a `table` through `other`
(so IDEs and plugins of any API version keep working), the IDE makes the
column headers clickable and asks for a column and direction with
`ViewEvent::sort()` — sort your rows and render again; the sort you report
shows as an arrow in the header.
API 1.3 adds read-only form values without changing the released field record:
`FieldValue::label(text)` uses `other { kind: "label", data }`, where `data`
is a JSON string. `FieldValue::readonly_text(text, multiline)` uses kind
`readonly-text` with JSON `{ "text": "…", "multiline": false }` (the flag
defaults to false). Labels render as plain selectable values; read-only text
keeps the single-line or multiline text control and never sends field events.

Table row clicks and Space send `other` kind `table-select`; double-click
and Enter send `table-activate`, both with JSON `{ "row": 0 }`.
`ViewEvent::table_select()` and `table_activate()` decode the absolute,
zero-based index, including `first_row` for paged tables. These work for both
plain tables and the same `other` table shape used by sortable tables above;
no new table shape is needed. Editable cells still double-click to edit;
activate their row with Enter on the focused row or double-click its row number.
`viewItem.context` menus also work on table rows: the command argument and
`viewItem` context key are the decimal row index, e.g. `"0"`. Editable tables
keep their insert/delete entries alongside contributed commands. After sorting
or changing data, plugins resolve row indices against their current row order.
Declare `engines.openidea = "^1.3"` when relying on these additions.

Bodies, field types and view events added by later APIs travel as `Other {
kind, data }`: an IDE that doesn't know a body says it needs updating, and
leaves out a field type it doesn't know.

Showing a view activates the plugin (`on-view:<id>`). `views` become tool
windows; a `customEditors` file (`priority = "default"`) opens in the
plugin's editor (ahead of **Settings › Editor › File Types › Files opened in
associated applications**), or through _Open With_ for `option`. For a custom
editor `ctx.editor()` is its document: read it with `document()` and change it
with `apply_edits(version, …)` — the text editor of the same file follows,
Undo / Redo are one history with it, and Save, the dirty mark and the close
prompts are the document's. _Open as Text_ opens the text editor. For a
tool window `ctx.editor()` is the window's active text editor, as for a
command, so a view's buttons can act on what the user is editing (a click in
the tool window doesn't change which editor that is).

`editor.open` / `open_location` and `fs.read-*` may use absolute paths under the
plugin's install directory (the package folder) read-only, without `project.read`
— the same as `fs.plugin-dir()`. Writing the install directory still needs an
`fs.write:` grant.

API 1.3 adds optional `group`, `when` and `secondary` fields to `[[contributes.views]]`;
using any of them requires `engines.openidea = "^1.3"`. `secondary = true`
places a `left`, `right` or `bottom` tool window in the secondary split of its
dock (**Left Bottom**, **Right Bottom** or **Bottom Right**). It defaults to
`false` for every view, including views with `header = "none"`. A saved user
placement takes precedence. Older IDEs that do not recognize `secondary` reject
the manifest at install; update the IDE to use it. `when` uses the same
context clauses as commands and menus, including `workspaceContains:pom.xml`
and keys set with `set_context`. A false condition removes the view from the
stripe and its group tabs; context changes, file creation/removal and project
changes evaluate it again. Hidden views are not rendered or activated.

Tool-window views (`left`, `right` or `bottom`) with the same `group`
**within one plugin** share a tool window, with
tabs in manifest declaration order. The tabs replace the tool-window title in
the native header, using the same insets as built-in tabbed windows such as
Commit; no extra tab strip is added above the view content. The first declaration supplies the window's
title, icon, default location and `secondary`, even when that view is hidden; the window
is absent when all its tabs are hidden. Group ids follow the same rules as
view ids and are scoped to the declaring plugin. Tabs load on first selection
and keep their content mounted while they apply, preserving web-view state
when switching tabs. Ungrouped views keep their
existing window ids and placement. `reveal_view` selects a visible grouped
view's tab; it does not override its condition. `set_view_badge` (API 1.21)
shows each member view's badge on its tab; the group's stripe icon shows the
sum of visible numeric badges (capped at `99+`), or the first visible badged
member's text when any badge is non-numeric. Services views remain providers
of the built-in Services window, and also support `when`.

```toml
[[contributes.views]]
id = "endpoints"
title = "Spring"
group = "spring"
when = "workspaceContains:pom.xml || workspaceContains:build.gradle"

[[contributes.views]]
id = "beans"
title = "Beans"
group = "spring"
when = "plugin.my-plugin.ready"
```

The `crates/ide-plugin/tests/fixtures/grouped-views` sample exercises both
fields without requesting capabilities. Build it with
`plugins/build.sh crates/ide-plugin/tests/fixtures/grouped-views`, then install
that directory. Run **Grouped Views: Show** to expose the first tab, create
`grouped-views.txt` in the project root to expose **Project Files**, and run
**Grouped Views: Hide** or remove the file to withdraw those tabs. The
**Ungrouped View** window stays separate. These fields control visibility;
they grant no access to project contents or another plugin's views.

`layout` puts a custom editor beside the text editor instead of in a tab of
its own: with `"split"` or `"preview"` the file opens in the text editor,
with your editor next to it (the layout files start in) and the _Editor Only /
Editor and … / … Only_ switch in the tab strip, as for Markdown. `"tab"`
(the default) is the editor's own tab.

With API 1.21 (`engines.openidea = "^1.21"`), a split or preview custom editor
can add a thin command toolbar strip above its text-editor half using
`menu = "customEditor.toolbar"` in `[[contributes.menus]]`:

```toml
[[contributes.commands]]
id = "run"
title = "Run Solution"
icon = "icons/run.svg"          # built-in icon name or package SVG

[[contributes.customEditors]]
id = "statement"
title = "Statement"
patterns = ["*.problem.py"]
layout = "split"                # split or preview
web = "web/index.html"

[[contributes.menus]]
menu = "customEditor.toolbar"
view = "statement"              # this plugin's split/preview customEditor id
command = "run"
when = "editorLang == python"   # optional, as for other menus
```

`view` must name one of the plugin's own `[[contributes.customEditors]]` with
`layout = "split"` or `"preview"`, and `command` must name one of its
`[[contributes.commands]]`; `layout = "tab"`, missing/unknown `view`, unknown
`command` and `submenu` are rejected at install time. Buttons render in a strip
above the text editor while the text half is visible (hidden in preview-only
mode), using the command's `icon` (else the plugin icon) and the command title
as tooltip and `aria-label`. Clicking a button runs the command with the same
editor context as `editor.title`. The
`crates/ide-plugin/tests/fixtures/custom-editor-toolbar` sample exercises this
menu with a package SVG icon, a built-in icon, a plugin-icon fallback and a
`when` clause.

`Html` is the escape hatch for content the declarative bodies can't show. It
runs in a sandboxed frame — an opaque origin under a CSP that allows only its
inline scripts and styles and `data:` images, no network, no IDE API — and
talks to the plugin only through `openidea.postMessage(text)` /
`openidea.onMessage(fn)` (`ViewEvent::Message`, `host::post_view_message`).

The frame follows the IDE theme without reloading: its root carries
`data-theme="light|dark"` and these CSS variables, with concrete colour
values (the body already uses the text colour, UI font and size):

| Variable                                                                                                          | Meaning                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `--openidea-bg`, `--openidea-bg-elevated`, `--openidea-bg-hover`, `--openidea-bg-selected`, `--openidea-bg-input` | Surfaces (the frame itself is transparent)                       |
| `--openidea-fg`, `--openidea-fg-strong`, `--openidea-fg-muted`                                                    | Text                                                             |
| `--openidea-border`, `--openidea-focus-ring`, `--openidea-link`                                                   | Lines, focus, links                                              |
| `--openidea-accent`, `--openidea-fg-on-accent`                                                                    | Accent and text on it                                            |
| `--openidea-danger`, `--openidea-warning`, `--openidea-success`, `--openidea-info`                                | Status colours                                                   |
| `--openidea-change-added`, `--openidea-change-modified`, `--openidea-change-deleted`                              | API 1.10: the editor's VCS change markers                        |
| `--openidea-font-ui`, `--openidea-font-mono`, `--openidea-font-size`                                              | Fonts (web fonts the IDE bundles are not available in the frame) |

Every page of a web view, custom editor, web tab, overlay or dialog also gets
`openidea.view`:

| `openidea.view`  | What it does                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `geometry()`     | `{ view, window, devicePixelRatio }`: the frame's rectangle relative to the IDE window's content area and the window's screen rectangle, in CSS pixels |
| `onGeometry(fn)` | Called with `geometry()` when the frame moves or resizes (dock/tab switches, splits, window resize, scrolling layout), at most once a frame            |

The values are read-only and need no capability. Check `if (openidea.view)`
when the page also runs in older hosts.

Scripts get the same as `openidea.theme` (`{ dark, vars }`) and
`openidea.onThemeChange(fn)`, for drawing on a canvas, say. Variables are only
ever added.

Web views, web tabs and HTML bodies also receive the IDE's control colours
and sizes. Switching themes or toggling Compact Mode updates the variables
in place, so a form keeps its current input.

| Variable                                                                                             | Meaning                                                                               |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `--openidea-list-row-height`                                                                         | Native list row height (24px on desktop, 22px in Compact Mode, 36px on touch screens) |
| `--openidea-h-field`, `--openidea-h-button`, `--openidea-h-control`                                  | Field, button and small control heights                                               |
| `--openidea-radius-control`, `--openidea-radius-toolbar-button`                                      | Corner radii of controls and toolbar buttons                                          |
| `--openidea-bg-field`, `--openidea-bg-button`, `--openidea-border-button`                            | Framed field background, secondary button background and their shared border          |
| `--openidea-bg-button-primary`, `--openidea-bg-button-primary-hover`, `--openidea-fg-button-primary` | Primary button background, hover background and text                                  |
| `--openidea-bg-toolbar-hover`                                                                        | Toolbar button hover background                                                       |
| `--openidea-bg-checkbox`, `--openidea-border-checkbox`                                               | Unchecked checkbox fill and border. Checked boxes use the primary button colours      |
| `--openidea-fg-faint`                                                                                | Disabled text                                                                         |

Use CSS fallbacks for older hosts. A theme can give primary buttons a
different colour from the accent.

```css
.picker-row {
  box-sizing: border-box;
  height: var(--openidea-list-row-height, 24px);
}

.submit {
  height: var(--openidea-h-button, 28px);
  color: var(--openidea-fg-button-primary, var(--openidea-fg-on-accent));
  background: var(--openidea-bg-button-primary, var(--openidea-accent));
}

.submit:hover {
  background: var(--openidea-bg-button-primary-hover, var(--openidea-accent));
}
```

#### List and detail views

With API 1.3 (`engines.openidea = "^1.3"`), a rendered `tree` or `list` view
in any location can declare `detail = true`:

```toml
[[contributes.views]]
id = "endpoints"
title = "Endpoints"
location = "bottom"
detail = true
```

Implement the same `details::Details` export shown below. The host requests
the selected item's tabs after its `select` event finishes, and again after
`host::refresh_view(view)`. The list and tabs appear side by side with a
resizable divider remembered per plugin/view. Changing or removing the selected
item closes its pane and stops its log. Changing projects or remote hosts clears
selection; hiding the window stops its log. Other body kinds render as before;
`detail` cannot be combined with `web`. Services uses its existing single
list/detail split, so this declaration never adds a nested split.

#### Services views

`location = "services"` (API 1.3: `engines.openidea = "^1.3"`) puts a view's
tree in the Services tool window, next to Docker and the run configurations,
instead of a tool window of its own. Its code renders it (no `web`):

```toml
[[contributes.views]]
id = "kube"
title = "Kubernetes"
icon = "icons/kubernetes.svg"
location = "services"

[capabilities]
optional = ["process:kubectl"]
```

The items of the view's `tree` are Services nodes: `render`, `handle` and the
toolbar work as in a tool window, the toolbar's buttons acting on the one
selected node, and `viewItem.context` menus give the nodes a right-click menu.
The pane beside the tree comes from the `detail-provider` export: register
`register_plugin!(MyPlugin, views, details)` and implement
`openidea_plugin::details::Details`, which returns the selected node's tabs
(at most 8; asked again after `host::refresh_view("kube")`):

```rust
impl Details for MyPlugin {
    fn detail(&mut self, view: &str, key: &str, _ctx: &Invocation) -> Result<Vec<Tab>, Error> {
        let pod = key.trim_start_matches("pod:");
        let log = ProcessLog::new("kubectl", &["logs", "-f", "--tail=1000", pod])
            .toggle("ts", "Timestamps", &["--timestamps"]);
        Ok(vec![Tab::new("log", "Log", log), Tab::new("inspect", "Inspect", Pane::Text(self.describe(pod)?))])
    }
}
```

The IDE switches tabs without calling the plugin. A tab is a `Pane::Message`,
read-only `Pane::Text` (at most 1 MiB) or a `ProcessLog`: the IDE asks for the
pane again and runs that program (it needs the plugin's `process:<program>`
grant) in the project root, following its output in the log Docker containers
use (ANSI stripped, the last 5000 lines and 16 KiB per line, Soft-wrap, Clear,
the exit code at the end). A toggle appends its `args` and starts the program
again. It stops when the node's pane closes or the Services window is hidden.

#### Actions on the IDE's own Services nodes (API 1.18)

A plugin can also act on the nodes the IDE puts in Services itself: run
configurations (Spring Boot, Application, …) and Docker containers. Two menus
take its commands, with `engines.openidea = "^1.18"`:

```toml
[[contributes.menus]]
menu = "services.context"          # right-click menu of the selected services
command = "hotreload.attach"
submenu = "Hot Reload"
when = "serviceKind == 'spring-boot' && serviceRunning"

[[contributes.menus]]
menu = "services.toolbar"          # Services toolbar button (the command's icon, else the plugin's)
command = "hotreload.attach"
when = "serviceSelectionCount == 1 && serviceKind == 'spring-boot'"
```

The `when` clause sees, for each selected service, `serviceProvider`
(`runConfigurations` or `docker`), `serviceKind` (the run configuration's kind,
such as `spring-boot`, `application` or `jar-application`, or
`docker-container`), `serviceId`, `serviceName`, `serviceRunning`,
`runConfigurationId` (empty for a container) and `serviceSelectionCount`. An
entry shows only when its `when` holds for every selected service, and not when
the selection includes a group node. The command gets the selection as its
argument, JSON text:

```json
{"services": [{"provider": "runConfigurations", "id": "app", "kind": "spring-boot",
  "name": "App", "running": true, "runConfigurationId": "app"}]}
```

`host::start_run` still starts only the plugin's own configurations. To launch
the user's configuration with the plugin's Java agent, bind the agent to an
executor (_Java agents_): **Run '`<name>`' with `<title>`** and **Debug '`<name>`'
with `<title>`** then appear in this menu for Application, Spring Boot and JAR
Application configurations, and go through the normal launch (build,
classpath, JDK, debugger, Stop).

#### Web views

A view or custom editor can instead be a web page of the package, for UIs the
declarative bodies can't express (a drawing canvas, a diagram editor) — no
code needed:

```toml
[[contributes.customEditors]]
id = "canvas"
title = "Drawing"
patterns = ["*.excalidraw"]
layout = "preview"
web = "web/index.html"   # the page; its directory is what it can load
```

The page's directory (never the package root) is part of the declaration:
every file under it is checked (at most 4096 files and 256 MiB, no links),
installed and signed with the package. The IDE loads the page from its own
`openidea-plugin` URL scheme into an `<iframe sandbox="allow-scripts">`: an
opaque origin, no network, no cookies or storage, no IDE API, and only the
page's own files (relative URLs, ES modules, fonts, WebAssembly) — so build
it with relative paths (Vite: `base: "./"`). The same `openidea` object as
in `html` bodies is there before the page's scripts run, plus:

| `window.openidea`                    | What it does                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document.get()`                     | `{ version, text, readOnly, name }` of the custom editor's document (`name`: the file's, without its directory; none in a tool window)                                                                                                                                                                        |
| `document.bytes()`                   | The bytes of the file the editor was opened on (at most 64 MiB), so a page can render a binary document itself. Read-only; resolves like `document.get()` does                                                                                                                                                |
| `document.edit(version, edits)`      | Applies `[{ from, to, insert }]` (UTF-16 offsets) as one change of the document's undo history; rejects with `stale` when not at `version`; resolves `{ version }`                                                                                                                                            |
| `document.replace(version, text)`    | The same with the whole text (sent as the smallest edit)                                                                                                                                                                                                                                                      |
| `document.onChange(fn)`              | `{ version, text }` after changes made elsewhere: the text editor, Undo, another window                                                                                                                                                                                                                       |
| `saveFile({ name, data, filters? })` | The IDE's save dialog; `data` is a string, bytes or a Blob; the chosen path, or `null`. The page never names a path itself                                                                                                                                                                                    |
| `openFile({ filters? })`             | The IDE's open dialog; `{ name, data }` (bytes), or `null`                                                                                                                                                                                                                                                    |
| `onFileDrop(fn)`                     | Opts into receiving dropped files (`Array<{ name, data }>` bytes, up to 10 files and 16 MiB each, directories skipped, never host paths) from the Project view, Commit Changes, Remote Host, or OS windows. Returns an unsubscribe function; frames that don't subscribe keep the IDE's default drop handling |
| `onFileDragState(fn)`                | Called with `{ active: boolean }` while files are dragged over an opted-in frame so the page can show a drop overlay. Returns an unsubscribe function                                                                                                                                                         |
| `postMessage` / `onMessage`          | To and from the plugin's code, when it has some                                                                                                                                                                                                                                                               |

Save, the dirty mark and Undo are the document's, as for every custom editor.
IDE shortcuts the page doesn't handle itself (Save, Close, Find Action…) still
work while it has focus; editing keys (⌘C, ⌘V, ⌘Z…) stay with the page. With
the `clipboard` capability the page may use `navigator.clipboard`.
An ungrouped tool-window web view that renders its own top bar can declare
`header = "none"` (API 1.3: `engines.openidea = "^1.3"`): once the page is
ready, the IDE replaces the standard tool-window header with top-right corner
actions (`Options` and `Hide`) and sets `--openidea-corner-inset-width` (`64px`)
and `--openidea-corner-inset-height` (`34px`) on the frame's root element (and
in `openidea.theme.vars`) so the page can pad its top bar around them. Loading
and error states keep the standard tool-window header.
Omitting `header` (or setting `header = "default"`) keeps the standard header.
For example, a page can reserve the corner in its own toolbar:

```css
.toolbar {
  min-height: var(--openidea-corner-inset-height, 0px);
  padding-right: var(--openidea-corner-inset-width, 0px);
}
```

With API 1.16 (`engines.openidea = "^1.16"`) a web page can embed other sites
in `<iframe>`s: list their origins in the declaration's `frames` (views, custom
editors and editor panels, up to 16). An origin is `https://host[:port]`, or
`http://` to `localhost` / `127.0.0.1` / `[::1]`, with no path, query or
fragment, and must be covered by a `net:<host>` (or `net.http:<host>`)
capability of the manifest — `net:ask` does not count — so the install page
lists it:

```toml
[capabilities]
optional = ["net:play.example.com"]

[[contributes.views]]
id = "hall"
title = "Game Hall"
web = "web/index.html"
frames = ["https://play.example.com"]
```

For local servers with dynamic ports, use `http://localhost:*` or
`http://127.0.0.1:*` with the corresponding `net:localhost` or `net:127.0.0.1`
capability. Wildcard ports are not supported for other origins.

The HTML files under that page's directory are served with `frame-src` set to
the declared origins whose capability the user granted (`frame-src 'none'`
when none is), and are revalidated rather than cached, so declining or
revoking a host takes it out on the next load. Without `frames` nothing can be
framed, as before. The embedded page inherits the frame's sandbox (scripts and
an opaque origin: no cookies or storage), never gets `window.openidea`, and
the plugin's own page still has no network. Sites that refuse framing
(`X-Frame-Options`, `frame-ancestors`) stay blank.

A page can be a Vite (or any bundler) project in `web-src/`, built into `web/`
by `plugins/build.sh <plugin dir>`, paired with code: the page sends what it
finds to the plugin, which can publish it as problems. Keep the built page out
of version control (it can be tens of MB) and build it before installing the
plugin from its folder.

#### Editor panels

With API 1.9 (`engines.openidea = "^1.9"`), a web page can sit at the right edge
of every editor group, beside the text editor and its marker bar — a minimap,
say. It needs no code:

```toml
[capabilities]
required = ["editor.read"]   # the page sees every file the editors show; shown at install

[[contributes.editorPanels]]
id = "minimap"
web = "web/index.html"       # the same rules as a web view's page
width = 110                  # pixels, 40–400
when = "plugin.<id>.enabled" # optional: the plugin's own setting through `host::set_context`
```

Each editor group (each side of a split) has one frame, shown and hidden with
the group. When the group switches to another file the page stays loaded and
hears `onTarget`; while the group shows something other than a text editor (a
diff, an image, a custom editor) the panel is hidden. Without the `editor.read`
grant, or while `when` is false, there is no panel. Panels of several plugins
sit side by side.

The page gets `openidea.editor` (only an editor panel's page has it). Lines are
0-based, columns UTF-16:

| `openidea.editor`                      | What it does                                                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get()`                                | `{ path, language, version, lineCount, tabSize }` of the group's file, or `null`; `tabSize` (API 1.10) is the columns a tab takes in the editor (Code Style, `.editorconfig`, indent detection)                                |
| `onTarget(fn)`                         | Called with `get()` when the group shows another file, or none, and (API 1.10) when the file's tab size changes                                                                                                                |
| `document.get()` / `document.onChange` | The `openidea.document` of web views, on the group's file and read-only: `edit` and `replace` reject. Changes arrive at most once a frame                                                                                      |
| `viewport()` / `onViewport(fn)`        | `{ firstLine, lastLine, lineCount, scrollTop, scrollHeight, clientHeight }`; lines are fractional (the position within a line). Sent on scroll, resize and folding, at most once a frame                                       |
| `scrollTo(line)`                       | Scrolls so that `line` (fractional) is at the top of the visible area; call it on every move while dragging                                                                                                                    |
| `scrollBy(pixels)`                     | Scrolls the editor by `pixels`: hand it the page's wheel                                                                                                                                                                       |
| `highlights(fromLine, toLine)`         | One array per line from `fromLine` up to `toLine` (exclusive, at most 2000 lines): `[{ from, to, color }]`, `color` the colour the editor shows in the current scheme (a CSS colour; API 1.10: semantic highlighting included) |
| `onHighlights(fn)`                     | `{ fromLine, toLine }` whose colours may have changed: parsing progressed, the file was edited, the colour scheme changed, semantic tokens arrived (API 1.10)                                                                  |
| `problems()`                           | API 1.10: the problems the marker bar shows, in file order: `[{ line, lastLine, severity }]`, `lastLine` the last line a problem covers, `severity` `error`, `warning` or `weakWarning`                                        |
| `onProblems(fn)`                       | API 1.10: called with `problems()` when a problem appears or goes away, when edits move them, and when the group shows another file; at most once a frame                                                                      |
| `folded()`                             | API 1.10: the folded ranges, in file order: `[{ fromLine, toLine }]`, `fromLine` the line that stays visible (with the placeholder), `toLine` the last line hidden. Folds inside a fold are part of it                         |
| `wrapped(fromLine, toLine)`            | API 1.10: the visual rows of each line from `fromLine` up to `toLine` (exclusive, at most 2000 lines): 1 for a line that fits, 0 for a line a fold hides; `null` while soft wrap is off                                        |
| `onLayout(fn)`                         | API 1.10: called with `{ folded, softWrap }` (`folded()`, and whether soft wrap is on) when folds change, soft wrap turns on or off, wrapped rows may have changed, and the group shows another file; at most once a frame     |
| `selections()`                         | API 1.10: the caret and selections: `[{ anchor: { line, column }, head: { line, column } }]`, the main selection first, the others in file order; a caret is a selection whose `anchor` equals `head`                          |
| `onSelections(fn)`                     | API 1.10: called with `selections()` when the caret moves, a selection changes, and the group shows another file; at most once a frame                                                                                         |
| `changes()`                            | API 1.10: the VCS changes beside the line numbers, in file order: `[{ line, lastLine, kind }]`, `kind` `added`, `modified` or `deleted`; a deletion's `line` is the line below the deleted text. `[]` outside version control  |
| `onChanges(fn)`                        | API 1.10: called with `changes()` when the changes are recomputed or edits move them, and when the group shows another file; at most once a frame                                                                              |

Colours are the editor's: syntax highlighting and, from API 1.10, the semantic
highlighting over it (a semantic colour wins where both apply). The
panel's other colours are the frame's theme variables (`openidea.theme`,
`onThemeChange`). Before API 1.10 there is no `problems`, `folded`, `wrapped`,
`onLayout`, `selections` or `changes`: check for them (`if (editor.problems)`) when the page also runs in
older IDEs. Outside the visible area the editor estimates wrapped rows from the
line's length until it lays the line out; `onLayout` follows when it does.
`crates/ide-plugin/tests/fixtures/editor-panel` is a minimal minimap (each line
2 px, its frame draggable, problems marked at its right edge, folded lines left out, the selected lines and the caret's line tinted, VCS changes at its left edge) to install and try.

#### Overlays

With API 1.18 (`engines.openidea = "^1.18"`), a web page can float over the
workbench — over the editor, tool windows and all — without ever taking the
keyboard focus: a mascot reacting to your work, a timer, a reaction GIF. It needs
no code and no capability, since it sees nothing of the IDE:

```toml
[[contributes.overlays]]
id = "stage"
web = "web/stage.html"        # the same rules as a web view's page
width = 320                   # pixels, 40–800
height = 240
anchor = "bottom-right"       # optional: top-left, top-center, top-right, middle-left,
                              # center, middle-right, bottom-left, bottom-center, bottom-right
when = "plugin.<id>.showing"  # optional: the plugin's own key through `host::set_context`
interactive = true            # optional: false lets every click through to the IDE
```

The overlay is in the window while `when` holds (always, without one), clear of
the title and status bars, under dialogs, popups and notifications. Its frame is
out of the tab order and is never focused when it appears, so typing carries on in
the editor; a click in an interactive overlay goes to its page, as any click does.
With `interactive = false` the frame lets every click through. The frame is
transparent: draw only what should show. When the page can't be loaded (the
plugin was disabled meanwhile), the overlay shows nothing.

The page gets `openidea.overlay` (only an overlay's page has it), besides
`postMessage` / `onMessage` to the plugin's code and the theme:

| `openidea.overlay`                            | What it does                                                                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get()`                                       | `{ anchor, width, height }`, plus `x` and `y` for a `custom` anchor: where the overlay is and its size, the declaration's until the page changes them                              |
| `place({ anchor?, x?, y?, width?, height? })` | Moves the overlay to another anchor or `custom` window coordinates and/or resizes it (sizes clamped to 40–800 and to the window); resolves with `get()`, rejects an unknown anchor |

`anchor = "custom"` places the overlay with its top-left corner at `(x, y)` in
window CSS pixels, so a page can open a panel beside a control instead of at
one of the nine anchors. `place({ x, y })` also switches to a custom position;
`place({ anchor })` with a named anchor clears `x` and `y`.

The placement lasts while the overlay is shown; the next time `when` holds it
starts again from the declaration. To fit a picture, the page measures it and
places the overlay at that size. `crates/ide-plugin/tests/fixtures/overlay` is a
minimal card that moves itself around the window.

#### Caret effects

API 1.26 adds a transparent page over each text editor's scrolling area. Give
each effect a unique ID within the plugin. The first declaration whose `when`
holds in the current declaration order wins. Each split has a separate page,
even when two splits show the same document. The host skips effects in
Restricted Mode. No capability or WebAssembly component is required.

```toml
engines.openidea = "^1.26"

[[contributes.caretEffects]]
id = "highlight"
web = "web/caret.html"
```

Keep the page background transparent and draw in CSS pixels, with the origin
at the top left of the frame. For example, given an empty `<div id="layer">`:

```js
const layer = document.getElementById("layer");
const stop = openidea.caret.render(({ carets }) => {
  layer.replaceChildren(...carets.map(({ x, y, width, height }) => {
    const mark = document.createElement("div");
    Object.assign(mark.style, {
      position: "absolute", left: x + "px", top: y + "px",
      width: width + "px", height: height + "px", background: "var(--openidea-accent)",
    });
    return mark;
  }));
  return carets.length > 0;
});
```

`render(fn)` sets the frame's renderer, replays the latest snapshot if available
and returns a function that unregisters it. While waiting for a reply, the host
coalesces position changes. Draw from the latest snapshot, which contains the
following fields.

- `width`, `height`, `scrollLeft`, `scrollTop` in CSS pixels. The caret rectangles
  already include scrolling. Reset any animation on scroll or resize.
- `focused` and `composing` describe focus and input method composition.
  While composing, stop drawing. An effect can keep the last caret positions
  and animate to the committed positions when composition ends.
- `dragging` is true during a pointer drag. The editor keeps drawing the
  selection. Each caret follows the moving end of its range. During a
  rectangular drag, follow `primary` even when the number of rows changes.
- `carets` is an array of visible rectangles in document
  order with `x`, `y`, `width`, `height` and `primary`. An empty array means stop
  drawing, including on blur, during input method composition and when a
  non-empty selection settles. After a line-number drag, the last moving end
  can remain available with `dragging` set to `false`, even if the gesture
  finished before the first paint. To release that position when the animation
  ends between updates, call `openidea.caret.render(fn)` again and return
  `false` from `fn` on replay. The host also clears it after two seconds.
- The primary rectangle may include `fromX` and `fromY` in frame-local CSS
  pixels. For a line-number drag, they mark the visible selection anchor.
  When a click collapses a selection to a single caret in the same editor,
  they mark the previous primary selection's moving end if it is visible.
  For a click from another split, they mark where the path enters this
  frame. The path can start at the visible end of a selection in the
  outgoing split. Only the entry point is shared with the destination.
  Use the starting point once per snapshot, even if the renderer is replayed.

Return `true` synchronously after painting all carets. The IDE keeps the native
layer until the page acknowledges a drawable snapshot and restores it on
failure, navigation, a stalled update or unload. A page can continue animating
with `requestAnimationFrame`. Respect `prefers-reduced-motion` and the IDE's
`--openidea-reduce-motion` theme variable.

Use [plugin settings](#settings) to configure an effect. `openidea.caret.settings`
is a read-only map of the owning plugin's declared booleans, numbers, integers,
string enums and colour controls. Values keep their JSON types. A missing or
invalid value uses its declared default. A control hidden by `when` keeps its
value, so check the controlling setting when drawing. Free text, collections,
secrets and other plugins' settings are excluded.

The map starts empty. The host replaces it before `openidea.onThemeChange`
runs, both on initial load and when the user applies settings. Read the map
again in the listener to update the drawing. The following example uses a
`glow` checkbox and a `blur` slider ranging from 0 to 10.

```js
openidea.onThemeChange(() => {
  const { glow = true, blur = 3 } = openidea.caret.settings;
  const layer = document.getElementById("layer");
  layer.style.filter = glow ? `drop-shadow(0 0 ${blur}px var(--openidea-accent))` : "none";
});
```

If a setting disables drawing, return `false` from the renderer to restore the
native caret. A string setting with `"presentation": "color"` and a key such
as `ink` also sets `--openidea-plugin-color-ink` in CSS and in
`openidea.theme.vars`. CSS keys allow letters, digits, underscores and hyphens.

The frame is sandboxed and ignores pointer and keyboard input. File paths,
document text, offsets and the editor DOM stay in the host.
See [the example page](../crates/ide-plugin/tests/fixtures/caret-effect/web/index.html).

#### Progress bar skins

Declare a package web page to draw the progress bar in the status-bar background
task widget (API 1.23):

```toml
engines.openidea = "^1.23"

[[contributes.progressBar]]
id = "indicator"
web = "web/progress/index.html"
width = 120
height = 20
# when = "plugin.example.skin.showing"
```

Omit `surfaces` or set `surfaces = ["status-bar"]`. No other placement is supported.

The package web-page rules apply. `width` is 40–400 px and `height` is 4–32 px;
the host can constrain the available space. The task list, project-opening screen,
startup splash, and Settings keep their native indicators. The skin page takes
no focus or clicks. The IDE retains the widget's lifetime, labels, accessible
progress value, and click and cancel behavior. The skin cannot control the task.

The first registered skin whose optional `when` holds wins. The next eligible
skin takes over if the winner becomes ineligible or is removed. The native
indicator stays visible if the page fails to load and until the frame is loaded
and calls `openidea.progress.ready()`. Call
`openidea.progress.ready(false)` to restore the native indicator for that frame.
No capability is required, but skins are not loaded in Restricted Mode.

Each frame gets the read-only progress state for its own indicator through
`openidea.progress`. `get()` resolves to `{ title, message, fraction, done }`
or `null` if there is no current progress. `message` can be `null`; `fraction`
is 0–1, `null` for indeterminate progress, or 1 when `done`. `onChange(fn)`
delivers snapshots of the same shape at most once per animation frame and
returns an unsubscribe function. Skins can read
`openidea.theme.vars["--openidea-reduce-motion"]` (`"1"` when the IDE setting is
on) and listen to `openidea.onThemeChange` for updates. Also honor the page's
`prefers-reduced-motion` media query.

```js
const progress = openidea.progress;
let updated = false;
const unsubscribe = progress.onChange((task) => {
  updated = true;
  render(task);
});
window.addEventListener("pagehide", unsubscribe, { once: true });
progress.get().then((task) => {
  if (!updated) render(task);
  return progress.ready();
}).catch(console.error);
```

#### Dialogs

With API 1.18 (`engines.openidea = "^1.18"`), a web page of the package can open
in a modal dialog of the IDE, as IntelliJ's `DialogWrapper` does: the platform's
title bar with the dialog's title, a close button, Escape, and a grip to resize
it. A SQL preview, a parameter form beside its result, a confirmation with
a picture:

```toml
[[contributes.dialogs]]
id = "preview"                # not the id of one of the plugin's views
title = "SQL Preview"         # the title bar; translated by the plugin's catalog
web = "web/preview.html"      # the same rules as a web view's page
width = 900                   # pixels, 320–1600: the size it first opens at
height = 600                  # pixels, 200–1200
```

The plugin's code opens it in the window of the current command or event with
`views::reveal("preview")` (`views.reveal`, `invalid` outside one), the same call
that brings a tool window to the front; revealing an open dialog does nothing.
The dialog keeps the size the user last gave it. It closes with its close button,
Escape (unless the page handles Escape itself and calls `preventDefault()`), or
the page's `openidea.dialog.close()`; then the view gets a `closed` event:

```rust
fn handle(view: &str, event: ViewEvent) {
    if view == "preview" && event.closed() { /* forget the preview's state */ }
}
```

The page talks to the plugin's code as any web view does (`openidea.postMessage`
/ `onMessage`, `views::post_message("preview", …)`), and sees nothing else of the
IDE, so a dialog needs no capability. Only a dialog's page has `openidea.dialog`.
The dialog gives its page the keyboard when it opens, as a tool window does when
activated. The engine doesn't let a sandboxed page focus a field before the user
types or clicks, so mark the field with `autofocus`: the first key typed goes to it.
With API 1.21, `popup = true` makes it a lightweight popup instead, like Search
Everywhere: the title heads the popup instead of a title bar, and a click outside
it or switching to another window closes it as well (with the same `closed`
event). Leave it off for a dialog that holds input the user shouldn't lose to a
stray click.

With API 1.28, `host::reveal_view_at("preview", path, range)` (`views.reveal-at`)
opens a `popup = true` dialog anchored to `range` in `path` when that file's
editor is visible in the invoking window (or moves it there if already open),
falling back to the centred popup when the editor is not shown or `range` is out
of bounds. A dialog's page can also adjust its size to fit its content with
`openidea.dialog.resize({ width?, height? })`, which clamps to the dialog's
bounds and resolves with `{ width, height }`.

With API 1.24, `modeless = true` declares a persistent dialog that keeps the
workbench interactive and does not take keyboard focus when it opens. A background
command or event may reveal it without a window. The desktop delivers that request
to the last focused window that has the plugin enabled (including the welcome
screen), or retains it until a window
subscribes. `modeless` and `popup` are mutually exclusive.

#### Web tabs

With API 1.23 (`engines.openidea = "^1.23"`), `[[contributes.webTabs]]` declares
a reusable package web page that plugin code opens as keyed editor tabs in the
center editor area (matching the Agents sidebar-plus-tabs workflow):

```toml
[[contributes.webTabs]]
id = "conversation"
title = "Conversation"
icon = "icons/chat.svg"
iconDark = "icons/chat_dark.svg"
web = "web/chat.html"
keepAlive = true     # default true: preserve DOM/scroll when hidden behind other tabs
restorable = true    # default true: restore open tabs across IDE restarts
```

Open, update, message, and close keyed tabs with `host::open_web_tab`,
`host::update_web_tab`, `host::post_tab_message`, and `host::close_web_tab`:
reopening the same `(tab_id, key)` focuses the existing tab instead of opening
a duplicate. `TabPlacement` supports `Active`, forced-split `SplitLeft`,
`SplitRight`, and `SplitBottom` (which always create a new split group even
when a neighbouring group already exists), and opt-in `BesideLeft`,
`BesideRight`, and `BesideBottom` (which reuse the spatially adjacent group on
that side, relocate an already-open copy of the tab into that group instead of
duplicating it, and split only when no neighbour exists).
`focus = false` previews a tab while keeping keyboard focus in the sidebar; and
`TabBadge` renders a trailing status dot (`Neutral`, `Accent`, `Warning`,
`Danger`, `Success`, or `None`) in the tab strip. Inside the tab page
(`?openidea=web-tab`), `openidea.tab` provides `get()` (`{ tabId, key, title,
params, visible }`), `onChange(fn)`, and `close()`, and `openidea.postMessage`
/ `onMessage` route strictly to that tab's `key` (arriving as
`ViewEvent::tab_message` rather than broadcast `ViewEvent::Message`, alongside
`ViewEvent::tab_visibility` and `ViewEvent::tab_closed`).

`title` is always plain text and is used as the tab's accessible name, tooltip,
and overflow menu label. To customize a tab's leading icon per instance:

- `icon` on `web-tab` / `web-tab-patch` accepts either a built-in icon name
  (unrecognized names fall back to `plugin`) or a relative package `.svg` path
  sanitized by the host, just like `views.icon` and command icons (place runtime
  SVGs under the tab's `web/` directory or a manifest declaration so install,
  packaging, and remote sync include them). Pass `""` in `web-tab-patch` to
  clear the override back to the `[[contributes.webTabs]]` declaration's icon.
- `icon-data` (`icon_data`) accepts one leading raster image as a
  `data:image/<png|jpeg|gif|webp>;base64,...` URI (decoded ≤ 32 KiB, 1×1 to
  256×256 px) for runtime images such as avatars or workspace custom emoji. The
  host decodes the payload and validates the actual image format and dimensions,
  rejecting URLs, paths, SVG, and mislabeled or non-raster data. `icon-data`
  takes precedence over `icon` while set; pass `""` in `web-tab-patch` to clear
  it and fall back to `icon` or the declaration's icon.

Package SVG and `icon-data` icons are not saved with the editor session: after
a restart, a restored tab shows the declaration's icon until the plugin opens
or updates it again.

#### Native review in a web tab

With API 1.26, set `review = true` on a `[[contributes.webTabs]]` declaration
and implement the same Wasm review provider as a native review tool window.
Reserve an empty element with a nonzero size in the page:

```js
const slot = document.querySelector("main");
await openidea.tab.review(slot, 1, "notes:added");
```

OpenIDEA calls the provider's `open` with `tab:<tabId>:<revision>:<key>`.
Split at the first three colons only. The tab key can contain colons.
The host supplies the tab identity and window and draws the native tree and
read-only Diff over the visible part of the element. File snapshots stay
outside the sandboxed page. The promise acknowledges placement, not completion
of a preview.

- Use one slot per tab. Change the unsigned 32-bit revision when the comparison
  changes. This releases the previous mount and discards late replies.
- An explicit comparison key sends a `Locate` event to expand the path and
  preview that file, even at the same revision. Without a key, a new review
  previews its first visible file. Reusing the revision keeps the selection.
- Hide the element to keep the review mounted. Call `openidea.tab.review(null)`
  to release it. Closing the tab or unloading its page also releases it.

See the [change-review fixture](../crates/ide-plugin/tests/fixtures/change-review)
for the manifest, page and provider.

#### Custom run configuration forms

With API 1.20 (`engines.openidea = "^1.20"`), `[[contributes.runConfigTypes]]`
contributes a run configuration type whose settings form in **Run | Edit
Configurations…** is rendered by a package web page (`?openidea=run-config`):

```toml
[[contributes.runConfigTypes]]
id = "smart-tomcat"
label = "SmartTomcat"
group = "Servers"
icon = "icons/tomcat.svg"
iconDark = "icons/tomcat_dark.svg"
web = "web/run-config.html"
layout = "embedded"           # "embedded" (default) or "full" (replaces everything below Name)
height = 360                  # embedded height in pixels, 120–1200
ownsWorkingDirectory = false
ownsEnvironment = false
ownsBeforeLaunch = false    # hide built-in Before launch editor (API 1.21)
prepareCommand = "prepare"    # optional command invoked before Run/Debug (`mode`); returns a JSON patch
matchConfigPrefix = ""        # optional id prefix for matching plugin:<id>:<config> entries
```

Inside the page, `openidea.runConfig` provides `get()`, `patch(patch)`,
`setErrors(errors)`, `setHeight(height)`, and `onChange(fn)` to read and update
the staged `RunConfig` draft (including `params`, `command`, `args`, `cwd`, `env`,
`debugAdapter`, and `name`), surface validation errors that block OK/Apply/Run,
and resize embedded forms. In API 1.21, `prepareCommand` receives `mode` (`"run"` |
`"debug"`) and may also return transient `javaDebug` (`{ host?, port?, timeoutMs? }`,
loopback only, to attach JDWP) and `logFiles` (`[{ id?, title, path }]`, tailed in
Run console tabs when readable via `project.read` or `fs.read:<dir>`).

**Process grants and host launch checks.** Every launch (Run, Debug, and any
`stopCommand`) goes through host-owned plugin authorization:

- Declare and obtain `process:<program>` for both the executable launched on
  Run/Debug (`command`, whether set in the manifest, form `patch()`, or
  `prepareCommand`) and any program named by `stopCommand`. The host resolves
  the exact pinned binary via the grant ledger before starting or debugging.
- `stopCommand` is parsed as `<program> [args...]` without a shell, invokes the
  approved binary directly, and re-verifies its `process:` grant and file pin
  at Stop time (rejected if revoked or changed, though process termination still
  proceeds).
- `env` may only add non-inherited variables (replacing inherited variables such
  as `PATH` or loader variables such as `LD_PRELOAD` / `DYLD_INSERT_LIBRARIES`
  is refused, capped at 64 entries), and `cwd` must stay inside the trusted
  project root.

### Web frame PTYs (API 1.3)

Packages requiring `engines.openidea = "^1.3"` can exchange JSON strings through
`openidea.postMessage` / `onMessage` to own an interactive PTY. Declare
`process:<program>` in the manifest; the install dialog shows its high-risk
permission and the user must grant it. The host runs the exact approved file,
never a fresh PATH lookup or an implicit fallback shell. A shell requires its
own grant. The cwd is always this window's trusted project root; a frame cannot
supply a cwd. Environment entries only add variables: replacing an inherited
variable (including PATH) is refused.

| Message      | Fields beyond `op` and `sessionId`                                                         |
| ------------ | ------------------------------------------------------------------------------------------ |
| `pty-spawn`  | `program`, optional `args` (default `[]`), `env` (default `{}`), `cols` (100), `rows` (28) |
| `pty-input`  | `data`, at most 64 Ki UTF-16 code units pending or in flight                               |
| `pty-resize` | Integer `cols` (2–500), `rows` (1–500)                                                     |
| `pty-kill`   | None                                                                                       |
| `pty-ack`    | `sequence` from the last `pty-data`, after consuming its data                              |

`sessionId` is 1–64 ASCII letters, digits, underscores, dots or hyphens. Duplicate
live session ids are refused. There are at most 8 sessions per plugin across its
frames, including pending spawns. A frame controls only its own sessions. Limits:
256 arguments of 4096 UTF-8 bytes each, 64 new environment entries (names 256
bytes, values 4096), no NUL. Bridge messages are at most 2 Mi UTF-16 code units.

The host sends `pty-data { sessionId, data, sequence }`,
`pty-exit { sessionId, exitCode }` (nullable), or
`pty-error { sessionId, error }`. Only one output chunk is unacknowledged at a
time. Outstanding output, including that chunk, is capped at 256 Ki UTF-16 code
units; overflowing input or output terminates the session and reports an error.
Exit follows consumption of the remaining output. Unmounting, reloading,
disabling, unloading, changing grants, switching projects or closing the window
kills its PTYs, including spawns that complete after cleanup. Pages may start fresh sessions after a reload or grant change.

`crates/ide-plugin/tests/fixtures/web-pty` is a minimal built Wasm package with a
web page: start bash without the optional grant to see refusal, grant
`process:bash` in Settings → Plugins, then send commands and resize or stop it.
This API is a web bridge extension; existing WIT signatures are unchanged.

### Streaming log editor tabs (API 1.3)

A web view can open a read-only editor tab backed by an authorized process:

```js
openidea.postMessage(JSON.stringify({
  op: "open-log-tab",
  key: "server-output",
  title: "Server logs",
  program: "my-server",
  args: ["logs"],
  toggles: [{ id: "verbose", label: "Verbose", args: ["--verbose"] }],
}));
```

Declare `engines.openidea = "^1.3"` and `process:my-server` in the manifest.
The install permission prompt and exact pinned executable, trusted project cwd,
session caps and lifecycle rules are the same as for web frame PTYs. The tab
uses the backend PTY API, never a shell fallback. It supplies no environment
overrides; the environment is inherited. A shell requires its own explicit grant.

`program` is required. `args` and `toggles` default to empty arrays; `title`
defaults to the program. Each toggle has a unique `id`, a plugin-localized
`label`, and `args` appended after the top-level `args` in declaration order. Changing a
toggle terminates the previous process and replaces the stream. `key` defaults
to the title and is scoped to the calling plugin and view; reopening the same
key focuses its existing tab. Titles are at most 256 characters, keys 128,
and at most 32 toggles have ids of 64 and labels of 128 characters. The combined
arguments must fit the PTY limits above. `cwd` and `env` are refused. Invalid or
ungranted requests send `log-error { error }` through `openidea.onMessage`;
backend start errors appear in the tab.

The viewer supports selection/copy, soft wrap, Find, font zoom and Clear. It
retains at most 5,000 lines and 1 Mi UTF-16 code units, including partial lines.
Output is acknowledged only after rendering; the PTY bridge's 256 Ki pending
output cap also applies. Tabs are read-only, never dirty and not restored on
restart. Recently used tabs keep streaming while hidden under the editor's
five-tab retention limit; evicting a hidden tab stops its process. Closing the
tab, disabling/updating the plugin, changing grants, switching projects or
closing the window stops it, including a pending spawn.

A plugin's code opens the same tab without a page, from a command or event of a
window, with `host::open_log_tab(key, title, &log)` (WIT `views.open-log-tab`)
and the `ProcessLog` the Services pane uses:

```rust
use openidea_plugin::details::ProcessLog;

let log = ProcessLog::new("kubectl", &["logs", "-f", "deploy/api"]).toggle("previous", "Previous", &["--previous"]);
host::open_log_tab("api-logs", "api logs", &log)?;
```

The call fails at once without the `process:<program>` grant or over the limits
above. The host remembers what each key runs in that window, and the tab starts
it by key, so nothing the tab sends names a program; a plugin keeps at most 32
such tabs per window (opening more forgets the oldest). Tabs opened by code
don't run in remote projects yet.

The built fixture `crates/ide-plugin/tests/fixtures/web-log` exercises permission
refusal, continuous Unicode output and a plugin-defined Verbose toggle. On Unix,
grant its optional `process:bash` permission and use its Log Probe tool window.
Its `Log Probe: Open Stream` and `Log Probe: Try Undeclared Program` commands
also ask the sandboxed page to open a tab, exercising the Wasm-to-page bridge;
`Log Probe: Open From Code` opens one from the plugin's code.
This extends the web bridge without changing released WIT signatures.

### Runs, terminal sessions and test results (API 1.4)

`host::start_run("tests", &["--verbose".into()], false)` runs this plugin's
`runDetectors` entry or a configuration returned by its optional export, in the
invoking window's normal Run tool window. Both the short id and the full
`plugin:<plugin>:<config>` id work. Appended arguments follow the configuration's
arguments. The id is allocated before asynchronous preparation (including before-launch
builds); a later startup failure still produces its completion with a null status.
The IDE owns Stop, Rerun and target handling, and verifies the approved
program at launch and on rerun. Debug uses the debugger of the source file named in the configuration's arguments
(or the debugger explicitly chosen on its saved configuration). Without one it
returns `invalid`. Local Debug and Rerun recheck the owned program pin; debugging
these configurations on a run target is currently invalid. Starting from activation or a provider is invalid.

An optional configuration provider declares marker files:

```toml
engines.openidea = "^1.4"
[[contributes.runConfigurations]]
files = ["package.json"]
```

Implement `RunConfigurations` and register `run_configurations`. Each returned
`PluginRunConfiguration` has `id`, `name`, `program` (a declared and granted
`process:` name), `args`, optional project-contained `cwd`, `test` and optional
`framework`. The host bounds the list to 1000 entries / 4 MiB and keeps the last
valid list after an export failure. Entries without an approved program are not
offered. Configuration exports run without a window or prompt context, with a
2 s timeout, so slow external queries should run in a task/timer and call
`host::refresh_run_configurations(Some(&project))` (API 1.24) once cached
results are ready rather than inside the export callback itself. Because
refreshes are asynchronous, newly added entries are not immediately visible to
`host::start_run` in the same plugin call.

#### Environment and debugger (API 1.9)

Implement `LaunchConfigurations` and register `launch_configurations` instead
to give configurations an environment and a debugger. Each
`PluginLaunchConfiguration` wraps a `PluginRunConfiguration` (`config`) with:

- `env`: variables added to the run's environment, at most 64. As with
  `process` commands, a configuration only adds variables: a name the IDE's
  own environment already has (`PATH`, …) makes the whole list invalid.
- `debugger`: `None` keeps the default (Debug infers the debugger from a source
  file in `args`). `Debugger::Launch { language }` starts `program` under the
  debugger of that language id (its `[debugger]`), for programs whose arguments
  name no source file. `Debugger::AttachChild { kind, command_contains }` makes
  Debug run the configuration as Run does, then attach to the first process of
  that Attach to Process kind (`dotnet`, `node`, `python`, `go` or `native`) the
  run starts, optionally only one whose command line contains
  `command_contains`. Only the run's own descendants are candidates; the IDE
  waits for one while the run lasts, up to a minute, and otherwise leaves the
  run going without the debugger. A host that predates a later variant treats
  the configuration as having no debugger.

```rust
impl LaunchConfigurations for Functions {
    fn launch_configurations(&mut self, _root: &str) -> Vec<PluginLaunchConfiguration> {
        vec![PluginLaunchConfiguration {
            config: PluginRunConfiguration {
                id: "func".into(),
                name: "Functions host".into(),
                program: "func".into(),
                args: vec!["start".into(), "--dotnet-isolated-debug".into()],
                ..Default::default()
            },
            env: vec![("FUNCTIONS_WORKER_RUNTIME".into(), "dotnet-isolated".into())],
            debugger: Some(Debugger::AttachChild { kind: "dotnet".into(), command_contains: None }),
        }]
    }
}
register_plugin!(Functions, launch_configurations);
```

A component exporting both uses `launch-configurations`. Plugins that call
`run.start(config, args, true)` on such a configuration get the same Debug.

For a native executable produced by a separate compiler, use
`Debugger::LaunchBuilt` (API 1.28):

```rust
debugger: Some(Debugger::LaunchBuilt {
    build: DebugBuildCommand {
        program: "c3c".into(),
        args: vec!["build".into(), "app".into()],
    },
    program: "build/app".into(),
    args: vec![],
}),
```

Run still starts the configuration's own command (for example, `c3c run app`).
Debug first runs the build command in the Run window, using the plugin's
approved `process:` grant, and only launches the executable under CodeLLDB
if the build succeeds. The executable path is relative to the project root
(not the configuration's working directory), including any platform-specific
suffix or custom output name. Paths escaping the root, including through
symlinks created by the build, are rejected. The project must be trusted.
The SDK encodes this as `debugger.other` with kind `launch-built` and data
`{"build":{"program":"c3c","args":["build","app"]},"program":"build/app","args":[],"debugger":"native"}`;
an older host ignores the unknown extension kind.

#### Output transport: pipes or PTY (API 1.18)

Plugins targeting API 1.18+ can request either piped console output (`Pipes`, the
default preserved for all older plugins) or pseudo-terminal emulation (`Pty`,
equivalent to **Emulate terminal in output console**):

- On static `[[contributes.runDetectors]]`, set `outputMode = "pty"` (or `"pipes"`).
- From code, export `execution-configurations` (`ExecutionConfigurations`,
  registered as `execution_configurations`), which sets `output_mode: OutputMode`
  on each `PluginExecutionConfiguration` and takes precedence over
  `launch-configurations` and `run-configurations`.
- Per launch, call `host::start_run_with_options(config, &args, &RunStartOptions { debug, output_mode })`.

Precedence at launch: a user-saved override in **Run | Edit Configurations…**
wins over the per-invocation `output_mode`, which wins over the plugin's
configured default. Disallowed combinations (`test` configurations, `debug`
launches requesting `Pty`, remote run targets, and `stdin` file redirection) are
rejected with `Invalid`. Ordinary PTYs combine stdout and stderr into a single
stream and can change buffering, input handling, and terminal behavior (line
endings, echo, and ANSI control sequences).

For a static detector, `framework = "plugin"` is an API 1.4 manifest field. For
either kind of configuration, it enables the optional `TestResults` export
(registration `test_results`). `parse(config, chunk)` receives the short config
id and sequential chunks of output, not necessarily complete lines. The plugin
retains any partial line between calls. Test ids are scoped to a run; a suite or
test's parent must already exist. Locations use absolute project-contained paths,
zero-based lines and UTF-16 columns. Passed/failed durations are milliseconds.
The host uses the editor-provider soft/hard budget per batch and bounds returned
events to 10,000 / 4 MiB. A missing, failed or invalid parser switches that run to
the built-in parsers. Implement `select_tests(config, tests)` to derive the full
replacement argv for failed tests or test-tree selections; its default returns
`None`. See [Selecting plugin tests](#selecting-plugin-tests-api-14-unreleased)
for the name-path contract and unsupported cases.

`host::open_terminal_session(key, title, &Command::new("tool"))` opens a normal
Terminal tab in this window's project root. Reopening the same key focuses its
running tab and returns the same id; after exit a new call starts a new operation.
The host rechecks the program pin and trust at PTY spawn. Environment entries
have the same append-only validation and collision errors as `run-command`.
`write_terminal(key, text)` requires the owned live session and project trust,
like writing to a process child. Closing the tab stops the operation. Idle wasm
reclamation retains running sessions; disabling the plugin or revoking its grant
ends its PTYs. `views.open-terminal` keeps its released behavior.

`host::open_terminal_session_in(key, title, &cmd, "services/api")` (API 1.18,
`views.open-terminal-session-in`) starts the terminal in a directory of the
project instead of its root: the path is relative to the root (`""` is the root),
must name an existing directory and must stay inside the project once symlinks
are resolved (an absolute path, `..` out of the project or a symlink pointing
outside is `invalid`). The project, not the directory, decides trust and the
approved program. Reopening a running key focuses it where it is. This places
the shell; it does not confine what the program then does.

Completions go only to the owning plugin, in its launching window, even without
a subscription and even when its wasm instance was reclaimed. A terminal emits
exactly one completion from its PTY exit. The following kinds are also subscribable
and accepted in `on-event:<kind>` activation declarations with API 1.4:

| Kind (`event::other`) | JSON data                           |
| --------------------- | ----------------------------------- |
| `run-exited`          | `{id, config, status, killed}`      |
| `terminal-exited`     | `{id, key, status, closed}`         |
| `content-tab-action`  | `{requestId, key, action, content}` |

`status` is a signed exit code or null (for example a signal); `killed` indicates
an IDE Stop, and `closed` indicates the terminal tab was closed before process
exit. Use the SDK's `Event::run_exited`, `terminal_exited` and
`content_tab_action` accessors to decode these extensions. No `events` capability
is needed to receive the completion or content action of an operation you own.
Remote plugins and their programs run on the server; the UI requests and replies
are forwarded to the originating desktop window.

`host::open_content_tab(&ContentTab { .. })` reuses the web content editor below,
with the same content, action, reply and diff behavior. Its key is scoped to the
plugin and window, independently of web views. Save and toolbar actions arrive
as `content-tab-action`; answer with `host::reply_content_tab(request_id, reply)`.
The host accepts replies only from that plugin and window. Content is limited to
1 Mi UTF-16 units and each side of a diff to 8 Mi, with at most 16 actions and one
Save action.

### Run devices (API 1.21)

A plugin that knows the devices an app can run on (emulators, simulators,
phones) can offer them in the title bar, next to the run configurations they
apply to. Declare a program that lists them; no code is needed:

```toml
engines.openidea = "^1.21"

[capabilities]
required = ["process:sh"]

[[contributes.devices]]
id = "android"                                  # unique within the plugin
name = "Android Devices"                        # menu heading when devices have no group
command = "sh"                                  # one installed program: a process: capability
args = ["./devices/list.sh"]                    # `./x` is a file in the package
appliesTo = '\b(install\w+|connected\w*AndroidTest)\b'
runArgs = ["--device", "${device.id}"]          # optional: appended to the arguments of a run
env = { ANDROID_SERIAL = "${device.id}" }       # optional: added to runs and debug sessions
prepare = ["sh", "./devices/boot.sh", "${device.id}"]  # optional
```

- `command` prints a JSON array of devices on stdout:
  `[{"id": "emulator-5554", "name": "Pixel 8", "detail": "API 35", "group": "Emulators", "running": true}]`.
  `id` and `name` are required; `detail` is shown after the name, `group`
  headings the menu, and a `running` device is chosen when nothing is chosen yet.
  A non-zero exit shows the program's stderr in the menu. Listing may take up
  to 20 seconds.
- `appliesTo` is a regular expression matched against a configuration's
  command line, arguments and parameters. The chooser shows when the selected
  configuration matches; the first matching provider wins.
- `runArgs` and `env` expand `${device.id}` and `${device.name}`. `runArgs`
  apply to runs only; `env` to runs and debug sessions.
- `prepare` runs before a run or debug session on the chosen device, with
  `${device.id}` expanded, for example to boot an emulator. The last line it
  prints is the id the session uses; nothing printed keeps the chosen id. It
  may take up to 5 minutes.
- `command` and `prepare[0]` are `process:` capabilities: a provider is offered
  only while they are granted. They run in the project root. Before-launch
  tasks and build-on-update runs don't use the device.
- The choice is kept per project and provider.

### Java agents (API 1.10)

A plugin that observes or instruments the user's application (request
mappings, traces, SQL) can have the IDE load a Java agent into the JVMs it
starts. Declare the agent; no code is needed:

```toml
engines.openidea = "^1.14"

[[contributes.javaAgents]]
path = "agent/openidea-spring-agent.jar"   # inside the package, like every manifest path
args = "optional-arguments"                # optional
vmOptions = ["-XX:+AllowEnhancedClassRedefinition"]  # optional, API 1.14
jdk = "jetbrains"                          # optional: only those VM options on JBR
```

- One agent per plugin. A second declaration, a `path` that leaves the package
  (`..`, an absolute path, a symlink pointing outside) or a missing file is
  refused when the manifest is read, so a bad path fails at install, not at
  launch. `args` is one line. `vmOptions` are single flags starting with `-`
  (no spaces); `jdk` is only `"jetbrains"` when set. Declaring `vmOptions` or
  `jdk` needs `engines.openidea = "^1.14"`.
- The declaration derives the optional high-risk capability `java.agent`, "Run
  code inside the Java applications you start". It is not listed under
  `[capabilities]` (a manifest that lists it is refused). On grant the IDE
  records the jar's content hash and checks it again before every launch; a
  changed jar is left out, with a line in the console, until the user approves
  `java.agent` again in Settings › Plugins. Settings shows the agent's file name,
  arguments and JVM options next to the permission, and when the jar no longer
  matches the approved hash it shows the reason and an **Approve new jar**
  action. The install dialog's `java.agent` description lists the exact
  `vmOptions`. Refusing or revoking it keeps the rest of the plugin working, and
  the next launch has no agent.
- The IDE adds any `vmOptions`, then one `-javaagent:<absolute path>[=<args>]`,
  to the Java command line of **Application**, **Spring Boot** and **JAR
  Application** configurations, for Run and Debug alike, after the
  configuration's own VM options. A flag the user already set is not duplicated.
  With `jdk = "jetbrains"`, those VM options are skipped (with a console note)
  when the launcher is not JetBrains Runtime; the agent still loads. Arguments
  are separate argv items (no shell), so a path with spaces needs no quoting; a
  shortened command line moves only the classpath into its argument file.
- **Executors** (API 1.18). With `executor = "<title>"` (1–40 characters) the
  agent no longer loads into every launch. The plugin gets an executor beside
  Run and Debug instead, as IDEA's "Run with JRebel" or "Profile": **Run '`<name>`'
  with `<title>`** and **Debug '`<name>`' with `<title>`** in the run widget's ⋮ menu,
  the gutter's ▶ menu, the context menus' run entries and the Services context
  menu of those configurations, plus the actions **Run with `<title>`** and
  **Debug with `<title>`** (Find Action, Keymap). Only launches through them get
  the agent and its `vmOptions`; the grant and jar pin are the same. Without
  `java.agent` the IDE says so instead of launching, and a configuration on a
  run target is refused the same way.
  A plugin's own command can start a configuration through its executor with
  `commands.execute("pluginExecutor.<plugin id>.run", <configuration id>)` (`.debug` to
  debug; needs `ide.commands`), and so can its confirmed `destructive` MCP tool (API 1.26). A `services.context` or `services.toolbar` command can
  pass its own argument as it came: the first selected service's configuration runs.

  ```toml
  [[contributes.javaAgents]]
  path = "agent/hotreload-agent.jar"
  vmOptions = ["-XX:+AllowEnhancedClassRedefinition"]
  jdk = "jetbrains"
  executor = "Hot Reload"
  ```

- Not in this version: tests (JUnit), Maven and Gradle goals (an Application
  set to _Build and run using: Gradle_ runs as a Gradle task), application
  servers (Tomcat), remote JVM debug, configurations on a run target, and
  remote projects. In a remote project the JVM runs on the server, so the
  agent is skipped and the run console says so in one line.

### Plugin-backed content editor tabs (API 1.3)

A web view can open an editor tab on content the plugin supplies, with
plugin-defined toolbar actions that call back into the plugin. Declare
`engines.openidea = "^1.3"` when using this protocol:

```js
openidea.postMessage(JSON.stringify({
  op: "open-content-tab",
  key: "service-config",
  title: "service.toml",
  fileName: "service.toml",
  language: "toml",
  content: "name = \"demo\"\nreplicas = 2\n",
  readOnly: false,
  actions: [
    { id: "reload", label: "Reload", icon: "rerun" },
    { id: "diff", label: "Diff", icon: "diff" },
    { id: "save", label: "Apply", icon: "green-checkmark", primary: true, save: true },
  ],
}));
```

`title` (1–256 characters) and `content` (at most 1 Mi UTF-16 code units, no NUL)
are required. `key` (1–128 characters) defaults to `title` and is scoped to the
calling plugin and view; `fileName` (1–256 characters, no path separators) and
`language` (1–64 characters) select syntax highlighting and the tab's file icon.
A Markdown tab (`language` `markdown`, or a `fileName` ending in `.md`) has the
Markdown file editor's layouts (Editor Only, Editor and Preview, Preview Only) and
opens on the rendered preview when it is read-only; web links in the preview open
in the browser. `readOnly` defaults to `false`. `actions` lists up to 16 toolbar buttons with
unique `id`s (1–64 characters), `label`s (1–128 characters), an optional built-in
`icon` name, `primary`, and `save` (at most one action may set `save: true`).
Invalid requests send `content-tab-error { error }` through `openidea.onMessage`.

Clicking an action (or saving via ⌘S / the close-with-changes prompt) sends
`content-tab-action { requestId, key, action, content }` to the web view and, when
the plugin has code, as a `ViewEvent::Message`. The plugin replies with
`content-tab-reply { requestId, content?, saved?, readOnly?, status?, error?, diff? }`:

- `content` replaces unchanged editor text and updates the clean baseline (unless `saved: false`); later edits stay in the editor;
- `saved: true` marks the submitted content clean; edits made while the action is pending remain dirty;
- `saved: false` rejects a pending Save and keeps the tab open and dirty;
- `status` / `error` update the toolbar status (and `error` rejects a pending Save so the tab stays open and dirty);
- `diff: { left, right, leftLabel?, rightLabel?, title? }` opens the IDE's diff viewer.

The tab participates in the standard `EditorDocumentLifecycle` (dirty indicator,
Save / Don't Save / Cancel prompt on close, Undo / Redo, and read-only toggle).
`crates/ide-plugin/tests/fixtures/web-content` is a built fixture exercising this flow.

### Plugin-managed document sessions

A plugin can load an editable document on demand and release its resources
when the editor closes. Declare one optional session contract per plugin.
For example, a plugin with a default binary custom editor called `packed`
for `*.packed` files can declare the following.

```toml
[contributes.documentSessions]
loadAction = "fetch"
closeAction = "release"
label = { editor = "packed", suffix = ".packed", setting = "shortNames" }
```

Open a content tab with a fresh key, empty content, `readOnly: true` and
three actions. Give two of them the declared IDs and mark the third
`save: true`. Tabs without that combination keep their ordinary behavior.

- On first mount the IDE invokes the load action. Reply with the text and
  `readOnly: false`. If loading fails, the user can retry from the toolbar.
- On Save, acknowledge with `saved: true` only after committing the changes.
  A save error leaves the tab dirty.
- On close the IDE sends the close action with an empty string, even after
  Discard. Release the session and acknowledge the request. Also clean up
  on plugin shutdown since a crash can bypass the close notification.

The IDE omits these inputs from session restoration and recently closed
tabs. Older hosts can skip the declaration and display the actions as
buttons. Keep credentials and document contents out of the initial input
and metadata. The plugin owns any encryption and storage.

The optional `label` shortens the displayed name in Project and the binary
editor title. The owning default binary editor must explicitly match
`*<suffix>`. The Project tree marks the shortened name with a lock and
exposes the complete name on hover. Set the named plugin setting to
`false` to show the full name. File operations use the original path.
`crates/ide-plugin/tests/fixtures/document-sessions` is a built fixture exercising this flow.

### Translations

A package translates its own text with `locales/<tag>.json`, one file per language
(`fr.json`, `zh-CN.json`), no manifest entry needed. A catalog maps the English source
text to its translation, like the IDE's text catalogs:

```json
{ "Count Words": "Compter les mots", "Refresh": "Actualiser" }
```

The IDE applies the catalog of the selected language (the exact tag, then the language,
then a variant such as `zh-TW` for `zh`) to the titles, categories, labels and tooltips
of the manifest's commands, views, editors, status bar items, settings (and their
properties), file templates, themes and secrets, and to what views show: toolbar
buttons, tree and list items, form field labels, table column names, messages and the
status line, and status bar items set by code. Text without an entry, and every text
when the language has no catalog, shows as written. A catalog applies to its own plugin
only and never changes the IDE's text. `openidea-plugin check` refuses a catalog that is
not a JSON object of strings.

Text the plugin builds itself (notifications, error messages, `html` bodies, cell data)
is not translated: read `host::locale()` when making it. It follows a change of
language, and `MockHost::set_locale` sets it in tests. Colours the plugin picks
itself (decorations it draws, generated images) can follow `host::appearance()`
the same way; `MockHost::set_appearance` sets it in tests.

### Settings

```toml
[contributes.settings]
schema = "settings.schema.json"
```

```json
{
  "properties": {
    "context": { "type": "string", "title": "Context", "default": "" },
    "tailLines": { "type": "integer", "title": "Log lines", "default": 200 },
    "shell": { "type": "string", "enum": ["sh", "bash"], "default": "sh" }
  }
}
```

Types are `boolean`, `string` (optionally `enum`, `multiline`), `number` and
`integer`, each with a `default`. The IDE generates the page under
Settings › Plugins by default (searchable; projects can override values) and
the plugin reads values with `host::setting*`; a stored value of the wrong type
falls back to the default.

With `engines.openidea = "^1.26"`, `[contributes.settings]` also accepts
`group = "plugins" | "languages" | "tools"` to place the plugin's node under
**Settings › Plugins** (default), **Settings › Languages & Frameworks**, or
**Settings › Tools** while keeping its child `pages`, stored values, project
scope, search keywords and `host::open_settings` working as before.

#### Settings actions (API 1.28)

With `engines.openidea = "^1.28"`, add actions directly to the single-schema
page under the plugin node. Each command must appear in `[[contributes.commands]]`.

```toml
[[contributes.settings.actions]]
title = "Check context"
command = "check-context"
key = "context"
```

The optional `key` names a top-level property of this page's schema. The
button sits beside that field and follows its visibility. Omit `key` to
place the button below the fields. Both placements use the same
[apply and command behavior](#multiple-pages-groups-lists-and-tables-api-13)
and count toward the limit of 32 actions per page. API 1.28 also supports
`key` on `[[contributes.settings.pages.actions]]`. See the
[working example](../crates/ide-plugin/tests/fixtures/mcp-visibility/plugin.toml).

#### Multiple pages, groups, lists and tables (API 1.3)

Require `engines.openidea = "^1.3"` when using pages, groups, arrays or page footer actions.
The single `schema` form above remains supported; do not combine it with `pages`.

```toml
[contributes.settings]
title = "Model Profiles"

[[contributes.settings.pages]]
id = "templates"
title = "Commit Template"
schema = "templates.json"

[[contributes.settings.pages]]
id = "llm"
title = "LLM Settings"
schema = "llm.json"

[[contributes.settings.pages.actions]]
title = "Test"
command = "test" # must also be declared under contributes.commands
```

Each page appears under the plugin's Settings node. Page titles, property
labels, descriptions, groups, table columns, enum options and action titles
are searchable. Page ids must be unique, contain no dots, and follow the
contribution id rules. Setting keys are unique across the entire plugin;
`host::setting(key)` still returns JSON, including arrays.

Properties with `"group": "Provider"` share a heading in schema order.
An `array` with `"items": {"type": "string"}` provides add/remove/reorder.
For a model-profile table, use:

```json
{
  "properties": {
    "profiles": {
      "type": "array", "title": "Model profiles", "group": "Provider",
      "items": {
        "type": "object",
        "properties": {
          "name": { "type": "string", "title": "Name" },
          "provider": { "type": "string", "title": "Provider", "enum": ["local", "openai"], "default": "local" },
          "baseUrl": { "type": "string", "title": "Base URL" },
          "model": { "type": "string", "title": "Model" }
        }
      }
    }
  }
}
```

Table cells support scalar types, including enums. Rows edit inline; new rows
use each column's default. Nested collections are unsupported. Arrays default
to `[]` and contain at most 1,000 entries. A string column may set
`"format": "uri"` (API 1.28) so a `net:setting:` grant can take hosts from that column.
A plugin can declare at most 32 pages, 200 settings across pages, and 32
actions per page. Field and table-column order follows the schema; duplicate
property keys are rejected, including table columns.

Edits use the normal Apply/OK/Cancel flow. Reset discards only the current page’s
edits, including when several pages edit one plugin. Invalid collection edits
are rejected without replacing existing rows. **Running a page action applies all
pending settings first**, then invokes its declared command using the page’s
Global or This project settings layer. The command retains its project context. A failed save
prevents the command; a command error appears beside the button. Successful
commands report through plugin notifications. Cancel after an action does not
undo settings that action already applied. Secrets remain under
`[[contributes.secrets]]`; never store API keys in a profile table. Custom web
settings pages are unsupported; use a plugin view for other custom UI.

See the [complete two-page fixture](../crates/ide-plugin/tests/fixtures/settings-pages)
for a model-profile table and working Test action, and the
[Rust SDK settings example](../sdk/rust/openidea-plugin/README.md#multi-page-settings-api-13).

#### Controls, option labels and conditions (API 1.21)

Require `engines.openidea = "^1.21"` when a property uses `presentation`,
`enumOptions` or `when`:

```json
{
  "properties": {
    "density": {
      "type": "string", "title": "Density", "presentation": "segmented",
      "enum": ["compact", "custom"], "default": "compact",
      "enumOptions": [
        { "value": "compact", "label": "Compact", "description": "Smaller rows",
          "icon": "icons/compact.svg", "iconDark": "icons/compact_dark.svg" },
        { "value": "custom", "label": "Custom" }
      ]
    },
    "rowHeight": {
      "type": "integer", "title": "Row height", "presentation": "slider",
      "minimum": 16, "maximum": 40, "step": 2, "default": 24,
      "when": { "key": "density", "equals": "custom" }
    },
    "accent": { "type": "string", "title": "Accent", "presentation": "color", "default": "#3574f0" },
    "packs": {
      "type": "array", "title": "Icon packs", "presentation": "checkbox-list",
      "items": { "type": "string", "enum": ["react", "rust"] }, "default": ["rust"]
    }
  }
}
```

`presentation` chooses the control of a setting of the page (not of a list item
or table column):

| `presentation`  | Setting                                             | Control                                                                        |
| --------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ |
| `select`        | `string` with `enum`                                | Drop-down (the default)                                                        |
| `radio`         | `string` with `enum`                                | A radio button per value, its description below                                |
| `segmented`     | `string` with `enum`                                | Adjoining buttons, the description as a tooltip                                |
| `slider`        | `number` / `integer` with `minimum` below `maximum` | Slider moving by `step` (default 1, or 1/100 of the range for a `number`)      |
| `color`         | `string` without `enum` or `multiline`              | Swatch opening the colour picker, `#rrggbb` field; the value must be `#rrggbb` |
| `checkbox-list` | `array` whose `items` are strings with `enum`       | A checkbox per value; the list holds each value once, in `enum` order          |

`enumOptions` describes each value of the `enum` beside it exactly once
(`value`, `label`, `description?`, `icon?`, `iconDark?`); the page shows the
labels in `enum` order, the description as a hint, and the icon — a package SVG
sanitised like file icons, `iconDark` needing `icon` — in radio buttons,
segments, drop-downs and checkbox lists. Settings search matches labels and
descriptions, and `locales/` translates them; `host::setting` still returns the
`enum` value. Icons are for settings of the page and their list `items`, not
table columns; a plugin has at most 256 option icons.

`minimum`, `maximum` and `step` apply to any `number` or `integer` setting or
table column: a stored value outside the bounds reads as the default, and a
missing `default` is 0 brought within them. Manifests that admit an API older
than 1.21 keep ignoring these three words, as older IDEs did.

`when` (`{"key", "equals"}` or `{"key", "in": [...]}`, 1–100 values) hides the
setting, rather than disabling it, unless the named setting of the **same page**
has one of the values. It names a boolean, string or number setting and the
values must be valid for it; conditions may chain (a hidden setting hides those
that depend on it) but not form a cycle. The value of a hidden setting is kept.

Installing and `openidea-plugin check` refuse a presentation that doesn't fit
its setting, `enumOptions` with a missing, extra or repeated value, an
unreadable or unsafe icon, and a `when` naming an unknown, list or own key. See
the [`settings-controls` fixture](../crates/ide-plugin/tests/fixtures/settings-controls).

### Remote projects

Plugin code runs where the project is. When a window opens a remote project,
the desktop sends its enabled code plugins and their grants to
`openidea-server`, which runs them next to the files: `read_file`,
`find_files`, `run_process`, `fetch` and diagnostics all act on the remote
machine, and `process:` programs are resolved on its `PATH`. Changes on the
desktop (install, disable, grants) follow within a second. Secrets stay in the
desktop's keychain; the server asks for one when a request header needs it.
Status items, notifications, tasks, views, custom editors and terminals of
remote plugins show in that window; a custom editor edits the remote
document.
Project plugins (`.openidea/plugins`) don't run in remote projects yet, and a
plugin's storage on the server starts empty.

### Sandbox and limits

Each plugin gets its own wasmtime `Store`: no preopened directories, no
environment, no network, no inherited stdio — only clocks and randomness from
WASI, plus the host functions above. Every call into the plugin is bounded:

- **CPU:** a fuel budget (≈ 5·10⁹ wasm instructions) per call, scaled
  proportionally with the background wall-clock budget once a call starts a
  `tasks` progress handle and renewed on each `task.report`;
- **time:** 5 s wall clock for commands, activation and deactivation; editor
  providers (syntax, completion, code actions, navigation, line markers) get
  50 ms — a later result is dropped, but the instance keeps running — and are
  interrupted at 500 ms; navigation the user asked for gets 500 ms and 2 s;
- **memory:** 256 MiB total across all of the plugin's linear memories;
- **table elements:** 1,048,576 total across all of the plugin's tables.

Typical Rust components are unaffected. If growing a table would exceed
the total element limit, the plugin traps.

Each active plugin runs on its own thread; calls are queued, never run
concurrently in one instance. A panic, trap, permission violation or exceeded
limit drops the instance: the user is told once, and the plugin starts afresh
the next time it is needed, after a pause that doubles with each crash in a
row (1 s, 2 s, …). Three crashes in a row mark it _Failed_ for the session
(with the reason in Settings › Plugins); toggling it off and on, or _Reload_,
starts it again. A call that returns normally resets the count. Settings ›
Plugins shows activations, call latency (p95), crashes, late editor results
and reclaims. The IDE itself is never affected.

## 4. Themes

```json
{
  "id": "harbor-night",
  "name": "Harbor Night",
  "kind": "dark",
  "tokens": { "--bg-app": "#14171c", "--accent": "#2b9e93", "--syn-keyword": "#e0a46e" }
}
```

Tokens are the CSS variables of `src/styles/tokens.css` (`--bg-*`, `--fg-*`,
`--border*`, `--accent`, `--syn-*`, `--vcs-*`, `--gutter-*`, …). Unlisted tokens
keep the values of the built-in base named by `kind`. Values must be plain CSS
values (no `url()`, `;`, braces); `//` and `/* */` comments are allowed. A
manifest theme entry may add `editor-scheme = "themes/x.scheme.json"` (editor
colours, merged over the theme). Pick a theme in Settings › Plugins › _Apply_.

Start with `openidea-plugin new <dir> --template theme`; the full guide, token
reference and IntelliJ / VS Code porting tables are in
[`plugins/themes.md`](themes.md).

## 5. File icon themes

```toml
[[contributes.iconThemes]]
id = "material"
label = "Material Icons"
path = "icons/theme.json"
```

`theme.json` maps names to SVGs (paths relative to the package):

```json
{
  "iconDefinitions": { "rust": "icons/rust.svg", "folder-src": "icons/folder-src.svg" },
  "file": "file", "folder": "folder", "folderExpanded": "folder-open",
  "fileExtensions": { "rs": "rust", "d.ts": "typescript-def" },
  "fileNames": { "cargo.toml": "cargo" },
  "folderNames": { "src": "folder-src" }
}
```

Files match by exact name, then the longest extension (`a.test.ts` tries
`test.ts`, then `ts`), then `file`. Folders match by name, then
`folder`/`folderExpanded`; folders with a role (source root, excluded, module)
keep their built-in icons. Names are case-insensitive. Up to 5000 icons of at
most 64 KiB each. Every SVG is sanitised on install: allow-listed elements and
attributes only, no scripts, event handlers, external references, `url()` or
entities. Apply a theme in Settings › Plugins; `openidea-plugin new <dir>
--template icon-theme` starts one.

Optional fields:

```json
{
  "iconDefinitions": { "rust": { "light": "icons/rust.svg", "dark": "icons/rust_dark.svg" } },
  "folderOpen": "folder-open",
  "patterns": [
    { "pattern": "^.*\\.spec\\.ts$", "icon": "test-ts", "ignoreCase": true },
    { "pattern": "/fixtures/", "icon": "fixture", "path": true, "group": "tests" },
    { "pattern": "^src$", "icon": "folder-src", "target": "folder", "openIcon": "folder-src-open" }
  ],
  "overrides": { "chevron-right": "arrow-right", "symbol-class": "class" },
  "groups": [{ "id": "tests", "name": "Tests", "enabled": false }],
  "choices": [
    {
      "id": "arrows", "name": "Arrows", "default": "plain",
      "options": [
        { "id": "plain", "name": "Default" },
        { "id": "plus", "name": "Plus-Minus", "overrides": { "chevron-right": "plus" } }
      ]
    }
  ],
  "accent": true,
  "settings": [
    {
      "title": "Icons",
      "items": [
        { "option": "hideFiles", "invert": true, "label": "Show file icons", "hint": "In trees, lists and tabs" },
        { "option": "groups", "columns": 2 },
        { "option": "choice", "choice": "arrows" },
        { "option": "iconSize", "label": "Icon size", "default": 16 }
      ]
    }
  ]
}
```

- `iconDefinitions` values may be `{ "light", "dark" }`; the dark SVG is used
  in dark themes. Icon ids may not end in `_dark`.
- `patterns` are regular expressions checked in order, before `fileNames`
  and `fileExtensions`. `target` is `file` (default) or `folder`; with `path`
  a pattern matches the whole path (`/` separators) instead of the name;
  `ignoreCase` ignores case. Patterns that could backtrack badly (a repeated
  group, too many ways to match one name), lookaround, inline flags and
  named groups are refused.
- `openIcon` (folder patterns) and `folderOpen` (other folders) are used for
  folders holding a file open in the editor when _Hollow folders_ is on.
- `overrides` replace built-in IDE icons by name (`chevron-right`,
  `folder-source`, …); symbol icons (`symbol-<kind>`, `class`, `method`, …)
  are PSI icons.
- `groups` are packs of patterns the user turns on or off; `enabled` is the
  default.
- `choices` are variants the user picks one of; the picked option's
  `overrides` win over `overrides`.
- `accent: true`: elements with `data-tint="true"` take the colour the user
  picks.
- Elements with `data-themed="true"` take the accent colour of Settings ›
  Appearance, or the theme's custom accent colour.

- `settings` describe the theme's page in Settings › Plugins › _theme label_;
  a theme without them has no page. Sections have a `title` and `items`; an
  item names an `option` the IDE implements, with the theme's `label`,
  optional `hint` and, where the option needs one, `default`:

  | `option`                                                                                       | Control              | Item fields                                          |
  | ---------------------------------------------------------------------------------------------- | -------------------- | ---------------------------------------------------- |
  | `hideFiles`, `hideFolders`, `hideUiIcons`, `hidePsiIcons`, `hollowFolders`, `fileIconsForCode` | checkbox             | `invert`: checked means off                          |
  | `groups`                                                                                       | a checkbox per group | `columns` (1–4), `label?` (group names are shown)    |
  | `choice`                                                                                       | the choice's options | `choice` (its id), `label?` (default: its name)      |
  | `accent`, `monochrome`                                                                         | checkbox and colour  | `default` (`#rrggbb`); `accent` needs `accent: true` |
  | `saturation` (0–20), `opacity` (10–100), `iconSize`, `rowHeight` (px)                          | checkbox and number  | `default` within the range                           |

  `iconSize` is 12–32 and `rowHeight` 16–48. Values are kept per theme in
  `appearance.fileIconThemeOptions` and apply while the theme is selected.
  `fileIconsForCode` (off by default) makes Java and Kotlin files in the Project
  tree show the theme's file icon, with the element kind as a badge, instead of
  the code element icon; it has no effect while `hideFiles` is on.

The first icon theme of a plugin is selected when the plugin is installed or
enabled while no icon theme is.

## 6. Languages

`languages/<id>.toml` files use the IDE's own language format; see any file in
[`languages/`](../languages).

Plugin languages join the IDE's language registry like built-in ones: file
detection (`extensions`, `filenames`, `first-line`), comments, indentation,
`ui-mode`, `framework-ui-modes`, and the `language-servers` and `debugger`
they declare (each needs its `process:` grant). A plugin cannot replace a
built-in or user definition: their ids, extensions and file names win (users
can still map files to a plugin language in Settings › File Types). In a
remote project the definitions are sent to the server, which starts the
servers there.

`[[framework-ui-modes]]` entries (`ui-mode`, `root-markers`)
replace `ui-mode` for the files of a framework's projects: the first whose
root marker is in a directory above the file, up to the project folder, applies
(see [`languages/html.toml`](../languages/html.toml), Angular templates).
Markers are matched like a language server's `root-markers`.

### 6.1 Syntax for languages without a grammar

The IDE parses its built-in languages with tree-sitter. For a plugin language
it has no grammar for, the plugin's component can export `syntax-provider`
(world `plugin-syntax`): flat highlight tokens, structure-view symbols and
folds for a whole document, in UTF-8 byte offsets. With the SDK:

```rust
use openidea_plugin::syntax::{Fold, Highlight, Symbol, SyntaxProvider, Token};

impl SyntaxProvider for MyPlugin {
    fn highlights(&mut self, language: &str, text: &str) -> Vec<Token> { … }
    fn outline(&mut self, language: &str, text: &str) -> Vec<Symbol> { … }   // optional
    fn folding(&mut self, language: &str, text: &str) -> Vec<Fold> { … }     // optional
}

register_plugin!(MyPlugin, syntax);
```

It runs on the editing path (once per document version, cached), so keep it
fast — a hand-written lexer is typical (`syntax::bracket_folds` helps with
folding). Add `activation = ["on-language:<id>"]` so the component loads with
the first file. Results are validated (clamped to the text, overlaps dropped).

### 6.2 Run configurations

```toml
[[contributes.runDetectors]]
id = "forge-test"
name = "forge test"
files = ["foundry.toml"]     # offered in projects with any of these at the root
command = "forge"            # one program; needs process:forge
args = ["test"]
test = true                  # results go to the test tree
```

The configuration appears among the detected ones while `process:<command>` is
granted, and starts the approved program.

### 6.3 Language servers (API 1.24)

A plugin that doesn't define a language can still give one a server: one
`[[language-servers]]` entry (the same table as in a language definition, §6)
plus `languages`, the ids it serves (1–64, lowercased and deduped):

```toml
[[contributes.languageServers]]
name = "gh-actions-ls"
command = "gh-actions-ls"     # needs process:gh-actions-ls
languages = ["yaml"]          # ids of languages it serves
args = ["--stdio"]
root-markers = [".github"]
```

The server is appended after the definition's own ones; a definition server
with the same name wins, so a plugin can't replace a built-in server. Until
`process:<command>` is granted the server is left out, and with the grant it
runs the approved file (a remote server pins the same file there). Disabling
the plugin removes its servers; Settings › Language Servers can disable one
by name like any other. A plugin can contribute the same server name only
once.

## 7. Installing and developing

- **Install:** Settings › Plugins › _Install Plugin from Disk…_ (a package
  folder) or _Install Plugin from Package File…_ (a `.oiplugin`, a `.zip` with
  the package at its root or in its only folder, or a folder's `plugin.toml`;
  a zip without a `plugin.toml` there, such as an IntelliJ plugin, is refused; IntelliJ
  theme plugins are imported instead: _Import IntelliJ Theme from File…_ and _Import Theme
  from JetBrains IDE…_, see [`plugins/themes.md`](themes.md)). The install
  page lists every capability and whether the package is signed by a publisher
  the marketplace trusts; nothing is copied until you accept.
- **Versions:** installed plugins live in `<app-data>/plugins/<id>/<version>/`
  with an `active` pointer that is switched only once the new version is in
  place. An update whose code fails to start the first time is rolled back to
  the version it replaced automatically (you're told why); _Roll Back to …_
  in the plugin's details does it by hand. Data (`storage`) is per plugin, not
  per version.
- **Updates:** when the daily marketplace check finds newer versions of
  installed plugins, the IDE says so once, with _Update All_ (also in the gear
  menu and as the _Update All Plugins_ action). An update that asks for
  nothing new installs with the grants the installed version has; the install
  page is shown only for new capabilities, an unsigned package or another
  signer (see _Distribution_).
- **Linked plugins:** `openidea-plugin link <dir>` (§1). Listed with a _linked_
  tag; capabilities are granted per folder.
- **Project plugins:** put (or symlink) the package in
  `<project>/.openidea/plugins/<name>/`. They load only in trusted projects and
  only after you approve their capabilities.
- **Where:** installing, removing, enabling, granting and reloading plugins
  work on the welcome screen and in trusted projects. A project opened in
  restricted mode can browse the marketplace and show a package's install
  page, but not change which plugin code runs.
- Commands appear in Search Everywhere › Actions under their category, and can
  be bound in Settings › Keymap like any other action.
- **Troubleshooting:** `openidea-plugin check` says why a package would be
  refused. Settings › Plugins shows each plugin's state, why it failed if it
  did, and its call stats (§3, _Sandbox and limits_). `host::log` lines go to
  the IDE log (Help › _Show Log in Finder_ / _Explorer_ / _Files_) tagged with
  the plugin id; debug and trace lines are written when the IDE is started
  with `RUST_LOG=info,ide_plugin=trace`. `eprintln!` output is logged as
  well, and a panic's message is shown with the crash.

## 8. Distribution

A **package** is a zip named `<id>-<version>.oiplugin`: the manifest, the
files it references, the component, licence files and, when signed,
`SIGNATURE.json` (Ed25519 over the plugin id, version and the digest of its
files).

```sh
openidea-plugin keygen acme.key                     # once; keep the file secret
openidea-plugin pack plugins/acme-tools --key acme.key --publisher acme
openidea-plugin index market/ --publisher acme --name "ACME" --key acme.key
openidea-plugin check acme.tools-1.0.0.oiplugin      # a package as installing would check it
openidea-plugin merge market/index.json https://example.com/index.json --keep acme
openidea-plugin endorse <new public key> --key acme.key --publisher acme   # when rotating keys
```

A **marketplace** is static: an `index.json` and the packages next to it, on
any web server or folder. It lists publishers and their public keys (the trust
root: publisher `acme` owns plugin ids `acme.*`), the plugins with their
digests, and revocations. Settings › Plugins › Available reads it from the URL
you set; installing downloads the package, checks it against the index entry
and the publisher's key, then shows the install page.

- A package whose signature doesn't hold (changed after signing, a key that
  isn't the publisher's, another publisher's id prefix, a revoked key) is
  refused. Unsigned packages install from disk with a warning.
- **Revocation:** the index can revoke plugin versions (or all versions) and
  publisher keys. The IDE reads the index daily; revoked plugins are disabled
  with the reason and the user is notified — also after a restart, before
  their code could run.
- **Key rotation:** a publisher rotates keys by registering the new one with
  `index --key new.key --previous-key old.key`: the old key endorses the new
  one, and older keys stay valid until revoked (`endorse` prints the
  endorsement for an index someone else writes, such as the registry's). An installed plugin updates
  silently only to a package signed with the key it was installed with, or
  one that key endorsed (directly or through endorsed keys; endorsements by
  revoked keys don't count). Another signer — an unendorsed key, or an
  unsigned package replacing a signed one — is shown on the install page and
  needs the user's confirmation.
- **Official key:** release builds carry the official publisher's public key
  (`OPENIDEA_OFFICIAL_PLUGIN_KEYS`, derived from the release's signing key).
  `openidea.*` plugins must be signed with it, or with a key it endorsed,
  whatever keys an index lists for `openidea`.
- **Format:** fields are only ever added to the index (an IDE ignores those it
  doesn't know), and `format` stays `1` unless older IDEs can't read the
  change. An IDE reading a newer format still applies its revocations and
  `moved`, lists no plugins, and asks the user to update.
- **Moving:** an index with `"moved": "<url>"` sends the IDE to the index at
  that URL (relative or absolute; https stays https), so a marketplace can
  change hosts while released IDEs keep the address they were built with.

**Versions.** Each index entry records the plugin API it needs (`engine`: the
manifest's `engines.openidea`, narrowed to the API its component was built
for; an entry without one is offered to no IDE), and a plugin may be listed in
several versions. Settings › Plugins
offers the newest version this IDE can load; when there is none, it shows the
plugin as incompatible and says which API it needs. Entries also carry the
plugin's categories, which Settings › Plugins › Available filters by. Indexing keeps, of each
plugin, the newest version per API requirement, so users of an older IDE keep
the last version built for them.

`index` with a key registers the publisher and lists the folder's packages
as its plugins (their earlier versions stay as above; plugins no longer in the
folder go), keeping the other publishers'; `--download-base` makes downloads
absolute, so a version stays where it was first published. Without a key, it
lists every package in the folder, each checked against the publishers the
index already has. `merge` takes the
publishers, plugins and revocations of another index (downloads made absolute)
in place of every publisher but `--keep`; `check` also takes a `.oiplugin`.

### 8.1 The plugin registry

The IDE's default marketplace is `plugins-index.json` of the latest release.
Its plugins (their authors' ids and keys) are developed in their authors'
repositories and listed through the registry,
[l0ng-ai/openidea-plugins](https://github.com/l0ng-ai/openidea-plugins).
An author registers a publisher (an id prefix, its public key and the GitHub
accounts that may change it) and adds each plugin version by pull request;
the registry checks the package (digest, signature, `openidea-plugin check`)
and publishes its index, which `plugins-index.yml` merges into the release's
within the hour. Its README has the rules.

This repository holds no plugins of its own, only the plugin API, its SDK and
the host. A plugin that needs a new extension point of the IDE itself (a new
`contributes.<point>` kind) brings the extension point here, as its own pull
request, and the plugin to the registry. An extension point between plugins
needs none of that: the plugin declares it in `[[extension-points]]` and the
plugins that extend it depend on it
([Depending on other plugins](#depending-on-other-plugins-and-extension-points-api-15)).

## 9. Testing the host

The host's integration tests (`crates/ide-host/tests/plugins.rs`) load the
checked-in components of the test fixtures
(`crates/ide-plugin/tests/fixtures/`).
Rebuild them after changing a plugin, the SDK or the WIT files:

```sh
plugins/build.sh                         # all of them
plugins/build.sh crates/ide-plugin/tests/fixtures/hello  # one
plugins/build.sh --check                 # what CI runs: nothing stale, everything builds
cargo test -p ide-host --test plugins
```

Next to each `dist/plugin.wasm`, `dist/plugin.wasm.sources` fingerprints the
sources it was built from (the plugin, the SDK and `wit/`); builds are not
byte-reproducible across machines, so `--check` compares fingerprints.

The SDK carries a copy of `wit/` in `sdk/rust/openidea-plugin/wit`; keep them
identical (a test in `crates/ide-plugin/tests/api_compat.rs` checks). Changing
the API itself follows _Evolving the plugin API_ below.

## 10. Evolving the plugin API

Released versions are frozen: 1.0.0 shipped with OpenIDEA 0.1.36, 1.1.0
with 0.1.37, 1.2.0 with 0.1.38, 1.3.0 with 0.1.39 and 1.4.0 with 0.1.40.
API 1.5.0 shipped with 0.1.41, 1.6.0 with 0.1.43, 1.7.0 with 0.1.44, 1.8.0 with 0.1.45, 1.9.0 with 0.1.46, 1.10.0 with 0.1.47, 1.13.0 with 0.1.49, 1.16.0 with 0.1.52 and 1.17.0 with 0.1.53; API 1.11.0, 1.12.0, 1.14.0, 1.15.0 and 1.18.0 are in development on `main`. wasmtime decides what stays compatible: it resolves interface names
by semver (a component importing `openidea:plugin/x@1.0.0` links against a
host defining `@1.1.0`, and the host finds its exports the same way), but
function types must match exactly — a record with another field count, or a
variant or enum with another case count, doesn't link. So a released 1.x
only grows:

1. **Released types and signatures never change**, whichever way the data
   flows: no new record fields, variant or enum cases, renames or parameters.
   Extend with new types and new functions (or interfaces). `types.error` is
   used everywhere and is no exception; new situations use `failed(string)`
   or `invalid(string)`. Sets that keep growing (completion, token, symbol and
   fold kinds, icons, event kinds, action sources, diagnostic tags) are
   strings for this reason, and variants that grow (`event`, view `body`,
   `view-event`, `field-value`) have an `other(extension)` case, a kind and
   JSON data, that carries later cases to older plugins and IDEs.
2. **Host interfaces (imports) may gain functions and interfaces**: older
   components don't import them.
3. **Plugin interfaces (exports) never gain functions** once released: the
   host would not find them in older components. New capabilities get new
   interfaces (e.g. a `hover-provider`) in new optional worlds.
4. **The host knows each component's API version** (the highest version of
   its `openidea:plugin/*` imports and exports, `PluginEngine::check_component`).
   Installing and `openidea-plugin check` refuse another major or a newer
   minor with a message that says to update the IDE or rebuild with the SDK.
   They also link the component, so one that imports a function this host
   lacks under the same version (built from unreleased WIT) is refused too.
5. **One version number**: the `wit/` package version, `ENGINE_VERSION` and
   `API_VERSION` agree, and the SDK's `wit/` copy is identical to `wit/`.
6. **1.x calls are synchronous and pass documents whole.** Host calls block
   the plugin's instance, and providers get the document's text with each
   call. WASI 0.3 async components come with 2.0, behind an adapter in the
   host that keeps 1.x plugins running; incremental document sync, if
   needed, is a new interface.

Checked automatically:

- SDK `tests/api_frozen.rs`: `tests/api/released/` holds the WIT of the latest
  released version; every interface, type, function and world import or
  export in it must still exist unchanged in `wit/` (rules 1–3). Under the
  released version `wit/` must match it exactly, so additions start with a
  version bump. Each snapshot passed this check against the one before, so
  one snapshot covers every release.
- Releasing: `pnpm release:prepare <version>` makes the release commit's
  changes; when the `wit/` version changed, it copies `wit/*.wit` over
  `tests/api/released/`. The release workflow refuses a tag whose `wit/`
  version differs from the snapshot's.
- `crates/ide-plugin/tests/api_compat.rs`: the versions agree, the SDK's copy
  matches, the version check (rules 4, 5); a simulated next-minor host (every
  import stubbed at the newer version, plus extra functions and an extra
  interface) links every shipped component and finds its exports; another
  major doesn't link; a host missing one function doesn't link.

A new host function touches:

| Where                                                     | Checked by                                     |
| --------------------------------------------------------- | ---------------------------------------------- |
| `wit/*.wit`, copied to `sdk/rust/openidea-plugin/wit`     | `api_compat.rs::the_sdk_carries_the_hosts_wit` |
| `crates/ide-plugin/src/wit_host.rs`: binding, capability  | the compiler (bindgen's traits)                |
| `crates/ide-plugin/src/runtime.rs`: `HostApi` method      | the compiler                                   |
| `crates/ide-host/src/plugins/api.rs`: implementation      | the compiler (desktop and `openidea-server`)   |
| SDK `src/host.rs`: the wasm and the mock `imp`            | the compiler (CI builds both targets)          |
| SDK public wrapper                                        | SDK `tests/wit_coverage.rs`                    |
| Capability: `ide-extension/src/capability.rs`, consent UI | review; a test that a missing grant is denied  |
| The API table above                                       | review                                         |

Then run `plugins/build.sh`; CI's `plugins` job runs `plugins/build.sh --check`
plus fmt, clippy (host and wasm) and the tests of the SDK and the fixtures.

### File selection (API 1.16)

Call `host::pick_file(title, &FileDialog { save, name, filters })` from an interactive command or view event.
Set `save` to choose a destination and `name` to suggest a filename. Each `FileFilter` names a group of
extensions, for example `["parquet", "csv"]`. The result is an absolute host path or `None` when dismissed.
The component uses its existing capabilities to access the file. A web view can start the operation by
posting a message to the component.

### Directory selection and opening projects (API 1.3)

`host::pick_directory(title, initial)` opens the window's native folder chooser
and returns an absolute path, or `None` when dismissed. Like `pick`, it is only
available during a command or event from a window; waiting for the user does not
consume the plugin's call budget. `initial` is an optional absolute directory.

`host::open_project(path, new_window)` requests the normal File › Open flow in
that window (`false`) or a new window (`true`). Existing project windows are
reused as usual, and the normal trust prompt and unsaved-change guard apply.
The call acknowledges the request; cancellation or opening errors are handled by
the window. Neither API needs a capability. Paths belong to the UI machine,
including when plugin code runs on a remote host.

### Project HTTP endpoints (API 1.3)

A plugin with `project.read` can export `endpoints-provider` to share its routes
with Search Everywhere's Endpoints section, request URL completion in `.http`
files, and the declaration's **Open in HTTP Client** gutter action. The action
opens the generated-requests scratch; requests start at `http://localhost:8080`
and path parameters become HTTP client variables. Adjust the host for the app.

```toml
engines.openidea = "^1.3"
[capabilities]
required = ["project.read"]
[[contributes.endpoints]]
files = ["config/routes.rb", "routes/**/*.php"]
```

Implement `endpoints::EndpointsProvider` and use
`register_plugin!(MyPlugin, endpoints)` in the Rust SDK. `endpoints(ctx)` receives
an explicit project invocation. It runs the first time the IDE needs that
project's routes, and again after a file matching `files` is created, changed or
removed; in between the host answers from its cache. Return the complete list
(an empty list clears it). `method = None` accepts any method; the optional handler is a display name.
Each endpoint has a required declaration location inside that project, with
zero-based lines and UTF-16 columns. The generated request uses GET for any-method
routes. Calls run in the background and cannot open prompts.

The host validates a whole batch before replacing the last valid result (up to
10,000 endpoints, 4 MiB of route metadata, 16 MiB of declaration documents).
Disabling, uninstalling, reloading or crashing a plugin withdraws its routes;
idle instance reclamation keeps them cached. Closing a project withdraws its
cache. Windows only receive routes for their current project. This API does not
add an Endpoints tool window.

### Custom Search Everywhere categories (API 1.13)

Plugins can add their own tab to the double-Shift search dialog. Declare a stable
local ID and a title (translated through the plugin catalog):

```toml
engines.openidea = "^1.13"

[[contributes.searchCategories]]
id = "routes"
title = "Routes"
```

Implement `search::SearchProvider` and register with
`register_plugin!(MyPlugin, search)` (combinable with `endpoints` and other
optional exports). See the runnable [search fixture](../crates/ide-plugin/tests/fixtures/search).
`search(category, query, limit, ctx)` gets the local category ID, the **unmodified**
query (including slashes, spaces and `:line` suffixes), and the current project's
invocation. Empty queries may return initial suggestions. Return `SearchPage`
with at most `limit` items in relevance order and `has_more` for more results.
The initial limit is 50; Show more raises it to at most 200. Queries are at most
1024 UTF-8 bytes. Calls have a two-second background budget, including queueing,
and cannot open prompts. Shared lazy startup may finish in the background after
a request is cancelled; its results are not published. New queries, switching
tabs and closing the dialog cancel the old request; late answers are ignored.

Each `SearchItem` has a stable local `id`, a `title`, an optional `description`,
and exactly one `SearchTarget`:

- `Location`: a file inside the current trusted project, zero-based lines and
  UTF-16 columns. Requires `project.read`; paths and ranges are checked against
  the open buffer or disk, including symlink containment.
- `Command { id, arg }`: the plugin's own local command declared in
  `contributes.commands`. The command runs **only after selection**, with its
  normal enablement, editor and project context. It may carry up to 16 KiB of
  arguments. A command result can also be returned without a project open.

The host rejects duplicate result IDs, invalid targets and whole batches over
1 MiB of metadata or 16 MiB of declaration documents. Titles are 1–1024 bytes,
descriptions at most 4096 bytes; neither may contain control characters.
Categories use `(plugin ID, local category ID)` identity, so identical labels or
local IDs from different plugins coexist. Titles are localized by the plugin's
catalog. Disabling, uninstalling, reloading or failure withdraws the category and
its in-flight results; the dialog returns to All if the selected tab disappears.

Custom categories **do not contribute to All**. Existing `endpoints` providers
continue to populate All, HTTP completion and gutter actions unchanged. A route
plugin may implement both exports when it wants both entry points. Project file
scope controls and built-in slash commands do not modify custom category queries.

### Notifications with commands

`host::notify_with_actions(level, title, body, actions)` shows up to three
buttons. Build each with `NotificationAction::new(label, command)` and an
optional `.argument(text)`. Commands must be declared by that plugin; choosing
one dismisses the balloon and runs the command in the receiving window with
its normal editor and project context. No capability is needed. Invalid or
undeclared actions reject the whole notification. Labels are limited to 256
bytes and arguments to 64 KiB. Plain `host::notify` behaves as before.

Both go to the window the command or event came from, or to every window when
there is none (a scheduled call, for instance). To reach one project from such
work, call `notify` on that [`Project`](#the-api) (API 1.5, `ui.notify-project`),
with the same actions and limits:

```rust
for project in host::projects()? {
    if let Some(update) = check_for_update(&project)? {
        let disable = NotificationAction::new("Disable automatic checks", "disable-checks")
            .argument(project.root()?);
        project.notify(NotificationLevel::Info, "Update available", &update, &[disable])?;
    }
}
```

- It shows only in a window of that project: the most recently focused one
  when the project is open in several.
- A button runs its command with an invocation from that window, so
  `ctx.project()` is the notification's project.
- If the project has closed by the time of the call, the call fails with
  `Error::NotFound` and shows nothing; it never falls back to another window.
  A balloon already shown goes away with its window.

### Selecting plugin tests (API 1.4, unreleased)

A plugin using `framework = "plugin"` can implement `TestResults::select_tests`
(`test-results.select-tests`) alongside `parse`. It receives the same plugin-local
configuration id as `parse` and a list of test-tree paths: the names from the
plugin's `test-start` events, from parent suite to test, exactly as shown in the
tree. Return the **full replacement argument list**, including any required base
arguments, to run only those tests. The call uses the 5-second command budget.
`None` (the Rust SDK default), errors and call timeouts leave test selection
unsupported. An empty argument list is a
supported selection. The IDE preserves the configuration's command, environment,
working directory and run target.

This enables **Rerun Failed Tests** and the test tree's **Run** / **Debug** entries.
Calls use the test parser's bounded background budget and run on the plugin's
host, including remote projects.
This export is added to the existing interface while 1.4 is unreleased; released
export interfaces remain frozen under the rules above.

### Plugin-provided run targets (API 1.4)

`host::register_run_target(project, target)` registers or replaces a read-only,
project-scoped target owned by the plugin. `host::unregister_run_target(project,
id)` removes it. `PluginRunTarget` has `id`, `name`, a granted `process:` `program`,
`args`, `workdir_args`, optional `container_root`, and `commands` (pairs of tool
names and replacement argv). Targets appear in Settings › Run Targets and every
run configuration's Run on selector, labelled with their plugin. They survive
idle instance reclamation; stopping, disabling, reloading or uninstalling a plugin
withdraws them. Registrations and execution for remote projects are on the server.
A missing target fails the run rather than silently using the local tool.

For each launch the host checks project trust and the wrapper's current process
grant and executable pin, including per-project executable choices. Debugging on
plugin targets returns `invalid`; language servers are not run in these targets.
There are at most 32 targets per plugin/project, 64 unique command overrides and
256 arguments per prefix (16 KiB each, 256 KiB metadata per registration).

The host constructs argv directly, without a shell:

- No override: `program + args + workdir_args + command + command arguments`.
- Override matching `wrap::program_name(command)` (basename without `.exe`, `.cmd`
  or `.bat`): `program + override + workdir_args + command arguments`. The override
  replaces **both** the prefix and the command name and includes the tool itself.

DDEV, for example: `program = "ddev"`, `args = ["exec"]`,
`commands = [("composer", ["composer"])]` runs `php x.php` as
`ddev exec php x.php` and `composer install` as `ddev composer install`.

API 1.5 adds `host::register_run_target_with_overrides(project, target)` and
`PluginRunTargetWithOverrides`. Its `commands` are `PluginCommandOverride` records
with `name`, replacement `args`, and optional `workdir_args`. `None` inherits the
shared list; `Some(vec![])` omits it; `Some(args)` replaces it for that command.
The original `PluginRunTarget` and registration function keep their API 1.4 behavior.

For a target with `program = "ddev"`, `args = ["exec", "--raw"]`,
`workdir_args = ["--dir={cwd}", "--"]` and `container_root = "/var/www/html"`, use:

```rust
PluginCommandOverride {
    name: "composer".into(),
    args: vec!["composer".into()],
    workdir_args: Some(vec![]),
}
```

With working directory `public`, `composer install` becomes `ddev composer install`,
while `php x.php` becomes `ddev exec --raw --dir=/var/www/html/public -- php x.php`.
Replacement lists have the same argument limits, placeholder substitution and
working-directory restrictions as the shared list.

Local absolute tool paths outside the project use the tool basename.
When `container_root` is set, project paths in argv map under that root. Each
`workdir_args` element may contain `{cwd}`; for example `["--dir", "{cwd}"]`.
The host substitutes the configuration's working directory mapped under
`container_root`. It omits **all** workdir arguments when there is no container
root or the working directory is outside the project. Without `workdir_args`,
the wrapper manages its container directory itself. The wrapper process always
starts in the configuration's **local** working directory, so tools such as DDEV
can find their project. Configuration env and env files reach the local wrapper;
no generic env-forwarding flags are added. Container env is forwarded only if
the wrapper's own conventions allow it.

Registration never changes a selection. The first registration prompts the
project's windows: “Use `<name>` for running PHP / Node / Composer in this project?”
with **Use** / **Not now**. The first answer is remembered on the host per
project + plugin + target id. Use sets the project's default run target and its
PHP and Node run-target choices; Not now leaves settings alone. Interpreters
also have a Run in target choice in Settings (Default run target, Local machine,
or a named target). The `languages.php.runTarget` / `languages.node.runTarget`
settings store a selector id, empty for the default, or `local` for local execution. Code-created PHP/Node runs,
Composer/npm scripts, PHPUnit and Node tests use that choice through the normal
Run flow. Explicit per-configuration targets take precedence. Choosing Local
machine explicitly overrides defaults. Language servers, tool discovery/version
probes and external analysis helpers remain local to the host.

### Run Anything entries (API 1.18)

A task runner's plugin can answer Run Anything (Ctrl Ctrl) lines that start with
its command word, as the IDE does for `mvn` and `gradle`. Declare the prefix:

```toml
[[contributes.runAnything]]
prefix = "task"      # one lowercase word: letters, digits, `.`, `_`, `-` (at most 32)
title = "Go Task"    # optional: the heading of its entries (default: the plugin's name)
```

and implement `RunAnything`, registered with `run_anything`:

```rust
impl RunAnything for MyPlugin {
    fn suggest(&mut self, project: &str, prefix: &str, text: &str) -> Vec<RunAnythingItem> {
        // From the tasks the plugin already listed: no process per keystroke.
        self.tasks(project).iter().filter(|t| format!("{prefix} {t}").starts_with(text))
            .map(|t| RunAnythingItem { label: format!("{prefix} {t}"), ..Default::default() }).collect()
    }
    fn run(&mut self, project: &str, prefix: &str, line: &str) -> bool {
        let Some(task) = self.task_for(project, line) else { return false };
        host::start_run(&task.configuration_id, &[], false).is_ok()
    }
}
register_plugin!(MyPlugin, run_anything);
```

`suggest` is asked while the field's text starts with the prefix (`task b`) or is
the start of it (`ta`). Entries arrive after the IDE's own: the first 100 are
kept, an answer that comes after the text changed is dropped, and the call has
300 ms. `line` (default `label`) is what Tab completes and Enter runs.

`run` gets a line whose first word is the prefix, in a command context of the
invoking window, so it can use `host::start_run`, terminals and its other granted
calls, with their usual trust and grant checks. `true` claims the line. `false`
leaves it to the IDE's other entries and finally the shell. When the call fails
(trap, timeout, plugin disabled) the line counts as claimed and the error is
shown: a line meant for the plugin never runs in the shell by accident.

### Validating run targets (API 1.5)

A plugin can export `run-target-validation.validate` to check current project
runtime state immediately before Run or Test. In the Rust SDK implement
`RunTargetValidation` and add `run_target_validation` to `register_plugin!`:

```rust
impl RunTargetValidation for MyPlugin {
    fn validate(&mut self, project: &str, target_id: &str, launch: &RunTargetLaunch) -> Result<(), String> {
        // Inspect runtime state through the plugin's granted APIs.
        if runtime_is_running(project) { Ok(()) } else { Err("Project runtime is stopped".into()) }
    }
}
register_plugin!(MyPlugin, run_target_validation);
```

The callback receives the project root, the plugin's own target id and
`RunTargetLaunch { operation, program, cwd }`. `operation` is Run or Test;
`program` is the bare program being wrapped, and `cwd` is the absolute local
working directory on the plugin's machine. Arguments and environment are omitted.
Trust, target ownership, process grants and executable pins are checked first.
No extra manifest contribution or capability is required; plugins without the
export retain their existing behavior.

`Err(message)` refuses startup through the normal launch error path, prefixed
with the plugin name and bounded to 4096 bytes. The registration and selected
target remain unchanged. A trap or timeout also refuses startup; cancellation
interrupts the callback. Calls wake idle-reclaimed instances and use the host's
normal call timeout (five seconds by default). For remote projects validation
runs on the server, alongside the plugin and wrapper. Native SDK tests can use
`MockHost::validate_run_target` to invoke their validator.
