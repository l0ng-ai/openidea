# QA fixtures

Small, realistic projects for manual QA and end-to-end tests of OpenIDEA. Each one
has a few source files, passing tests, an **opt-in failing test**, `TODO`/`FIXME`
comments and at least one **intentional warning**, so every IDE feature has
something to show.

| Fixture          | Toolchain                                                       | Run                                 | Tests                | Failing test                          | Intentional warning                                      |
| ---------------- | --------------------------------------------------------------- | ----------------------------------- | -------------------- | ------------------------------------- | -------------------------------------------------------- |
| `rust-app/`      | cargo                                                           | `cargo run`                         | `cargo test`         | `cargo test --features failing-tests` | unused variable in `src/parser.rs`                       |
| `ts-app/`        | Node 22+, pnpm/npm                                              | `pnpm start`                        | `pnpm test` (vitest) | `OPENIDEA_FAIL=1 pnpm test`               | unused function in `src/index.ts`                        |
| `playwright-app/` | Node 22+, npm (Playwright Test, no browser needed)            | —                                   | `npm test`           | `OPENIDEA_FAIL=1 npm test`                | unused function in `src/checkout.ts`                     |
| `cypress-app/`  | Node 22+, npm (Cypress 16 with its Electron, no server needed)  | —                                   | `npm run e2e`        | `npm run e2e -- --expose fail=1`          | unused function in `src/cart.ts`                         |
| `node-test-app/` | Node 22+, npm (no dependencies)                                | —                                   | `npm test` (node:test) | `OPENIDEA_FAIL=1 npm test`              | unused constant in `src/inventory.js`                    |
| `mocha-app/`    | Node 22+, npm                                                   | —                                   | `npm test` (Mocha)   | `OPENIDEA_FAIL=1 npm test`                | unused constant in `src/pricing.js`                      |
| `jasmine-app/`  | Node 22+, npm                                                   | —                                   | `npm test` (Jasmine) | `OPENIDEA_FAIL=1 npm test`                | unused constant in `src/cart.js`                         |
| `python-app/`    | Python 3.10+, pytest                                            | `python -m tasks.cli` (from `src/`) | `pytest`             | `OPENIDEA_FAIL=1 pytest`                  | unused imports in `models.py`                            |
| `go-app/`        | Go 1.22+                                                        | `go run ./cmd/server`               | `go test ./...`      | `OPENIDEA_FAIL=1 go test ./...`           | unused `fmt.Sprintf` result in `internal/store/store.go` |
| `kotlin-gradle/` | JDK 21, Gradle 8 (no wrapper)                                   | `gradle run`                        | `gradle test`        | `gradle test -PopenideaFail`              | unused variable in `App.kt`                              |
| `java-app/`      | JDK 21, Maven 3.9                                               | `mvn compile exec:java`             | `mvn test`           | `mvn test -DopenideaFail=true`            | unused variable in `App.java`                            |
| `java-linked-builds/` | JDK 21, Maven 3.9                                            | `mvn -q install` in both, library first | —                    | —                                         | —                                                        |
| `java-multimodule/` | JDK 21, Maven 3.9                                            | `mvn -q compile`                    | —                    | —                                         | —                                                        |
| `java-plain/`    | JDK 21, jdtls (no Maven or Gradle; jars in `lib`, see its README) | —                        | Gutter or JUnit configuration | JVM option `-DopenideaFail=true` | —                                              |
| `maven-workspace/` | JDK 17+, Maven 3.9 (two projects side by side, no aggregator POM) | `mvn -q install` in `core-lib/`, then `mvn -q compile exec:java -Dexec.mainClass=fixtures.workspace.app.ServerApp` in `server-app/` | — | — | — |
| `kotlin-gradle-multi/` | JDK 21, Gradle 8 (no wrapper)                             | `gradle :app:run`                   | —                    | —                                         | —                                                        |
| `android-app/`  | JDK 17+, Gradle 8.13–8.14 (no wrapper; AGP 8.13), Android SDK with `platforms;android-36` | `gradle :app:assembleFreeDebug` | `gradle :app:testFreeDebugUnitTest` | `gradle :app:testFreeDebugUnitTest -PopenideaFail` | unused variable in `MainActivity.kt` |
| `gradle-version-catalog/` | JDK 21, Gradle 8 (no wrapper)                          | —                                   | —                    | —                                     | — (version catalogs: Kotlin and Groovy scripts, an included build) |
| `spring-app/`    | JDK 21, Maven 3.9, Spring Framework 6.2, AspectJ 1.9    | `mvn compile exec:java -Dexec.mainClass=com.example.shop.AppConfig` | —  | —                                     | —                                                        |
| `c-app/`         | gcc / g++ 12+, make, GDB 14+                                    | `make all`                          | —                    | —                                     | —                                                        |
| `php-app/`       | PHP 8.5, Composer                                               | `composer quote`                    | `vendor/bin/pest`    | `OPENIDEA_FAIL=1 vendor/bin/pest`         | unused variable in `ThresholdCustoms.php`                |
| `unittest-app/`  | Python 3.10+ (standard library only)                            | —                                   | `python -m unittest`; doctests in `inventory/stock.py` | `OPENIDEA_FAIL=1 python -m unittest`  | unused import in `inventory/stock.py`                    |
| `django-app/`    | Python 3.10+, Django 5.2+                                       | `python manage.py runserver`        | `python manage.py test` | `OPENIDEA_FAIL=1 python manage.py test` | unused import in `shop/views.py`                         |
| `aspnet-app/`    | .NET 10 SDK (ASP.NET Core MVC and Razor Pages, no packages)    | `dotnet run`                        | —                    | —                                     | unused variable in `Controllers/ShowsController.cs`      |
| `aspire-app/`    | .NET 10 SDK, Aspire 17 (packages and the Aspire CLI from NuGet) | `dotnet run --project AppHost`      | —                    | —                                     | — (an Aspire AppHost that starts `Api/`)                 |
| `python-profiling/` | Python 3.10+ (standard library only)                      | `python cpu_heavy.py` (Run › Profile) | —                  | —                                     | —                                                        |
| `angular-app/`   | Node 22+, npm, Angular 22                                       | `npm start`                         | —                    | —                                     | — (inline template and styles in `product-card.ts`, external files for `order-summary`) |
| `tailwind-app/`  | Node 22+, pnpm/npm, Tailwind CSS 4, React                       | `pnpm dev`                          | —                    | —                                     | `flex` conflicting with `block` in `src/App.tsx`         |
| `zig-app/`       | Zig 0.17                                                        | `zig build run`                     | `zig build test`     | —                                     | —                                                        |
| `unity-app/`     | .NET 10 SDK (no Unity install: `UnityStubs/build.sh` builds stand-ins for its assemblies) | `UnityStubs/build.sh`, then `dotnet build unity-app.slnx` | — | —                          | unused variable in `Assets/Scripts/PlayerController.cs` |
| `dotnet-coverage/` | .NET 10 SDK                                                    | —                                   | `dotnet test Calc.slnx`                 | —                          | — (Run with Coverage; `mtp/` is Microsoft.Testing.Platform) |
| `dotnet-tests/`  | .NET 10 SDK                                                    | —                                   | `dotnet test <project>`; Unit Tests window (xUnit, NUnit, MSTest, MTP) | `CartTests+Discounts.KeepsSmallTotals` | — (`Broken.Tests` does not build, on purpose) |
| `swiftpm-app/`   | Swift 6+ (Xcode or a swift.org toolchain)                       | —                                   | `swift test` (XCTest and Swift Testing) | `OPENIDEA_FAIL=1 swift test` | —                                                        |
| `biome-app/`     | Node 22+, `@biomejs/biome` (`npm install`)                      | `npm start`                         | —                    | —                                     | `let` never reassigned, `==` and a duplicate CSS `color` (Biome) |
| `dprint-app/`    | Node 22+, `dprint` (`npm install`)                              | `npm start`                         | —                    | —                                     | unformatted `src/index.ts` / `src/data.json` (dprint); `README.md` keeps Prettier |
| `stylelint-app/` | Node 22+, `stylelint` (`npm install`)                           | —                                   | —                    | —                                     | long hex colour, unknown property, empty block, duplicate selector (Stylelint) |
| `fish-app/`      | fish 4+ (fish-lsp for code intelligence)                        | `fish --no-config -c 'source config.fish; note shopping milk; note shopping'` | — | — | unused variable in `functions/notes_path.fish` |
| `polyglot/`      | Go, TS, Python, C, shell, SQL, TOML/YAML/JSON, proto, Terraform | `make`                              | `make test`          | —                                     | unused variable in `native/hash.c`                       |

`python-app/notebooks/summary.ipynb` is a Jupyter notebook for the notebook editor (running it needs
`ipykernel` in the selected interpreter).

The fixtures are standalone: `rust-app` declares its own `[workspace]` and
`fixtures/eslint.config.js` keeps them out of the IDE's own lint run.

The language smoke test (`crates/ide-host/tests/language_smoke.rs`) runs completion,
navigation, diagnostics, quick fixes, formatting and rename on these projects with real
language servers, `smoke/run.test.ts` runs each project's run and test configurations
(the intentionally failing test included, then Rerun Failed Tests), and `smoke/debug.test.ts`
debugs its entry point from the "Set a breakpoint here" line: when you change a fixture, run
them for that language.

The two multi-module fixtures exercise project structure in `language_smoke.rs`: navigation
crosses from `app` into the other module and into a library, a rename edits both modules, and
the build tool still compiles the result. The same test file also covers server restart with an
unsaved edit open and external changes to an unmodified open file for TypeScript, Java and Kotlin.
Run one locally with its real server installed, for example:

```sh
cargo test -p ide-host --test language_smoke -- --ignored --exact java_multimodule
```

## Setup

Work on a **copy** so git and edits never touch this repository:

```sh
cp -R fixtures/rust-app /tmp/qa-rust && cd /tmp/qa-rust
git init -q && git add -A && git commit -qm "initial"   # for the VCS checks
```

Then open the folder with **File › Open…** (`⌘⇧⌥O`) or from the Welcome screen.
For `ts-app` / `playwright-app` / `mocha-app` / `polyglot/web` run `pnpm install` first (`npm install` for `biome-app`, `cypress-app`, `dprint-app` and `stylelint-app`); for `python-app` create a
venv (`python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'`; add `ipykernel` to run
`notebooks/variables.ipynb`, which exercises the Jupyter Variables tool window); for
`php-app` run `composer install` (debugging it needs Xdebug in the PHP on `PATH`).
For `aspnet-app`, its views need `roslyn-language-server` (May 2026 or newer)
and `vscode-langservers-extracted` for code insight in `.cshtml` and `.razor` files.

`unity-app` holds the `.slnx` and `.csproj` files as Unity's Visual Studio Editor package writes them, with
`HintPath`s into `UnityStubs/Managed` where a Unity install would be. Run `UnityStubs/build.sh` before opening it.

Missing language servers / debuggers can be installed from the IDE:
**Settings › Languages & Frameworks › Language Servers**, or from the
"… is not installed — Install" notification shown when a file is opened.

## QA checklist

Run each block on at least `rust-app` and one other fixture; tick `polyglot` for
language detection and highlighting.

### Open & workbench

- [ ] Opening the folder shows the project name in the title bar, the Project tool
      window (`⌘1`) on the left, stripes on both sides and the status bar.
- [ ] Indexing progress appears in the status bar and finishes.
- [ ] Closing and reopening the window restores open tabs and tool windows.

### Project tree

- [ ] Arrow keys move the selection; `→`/`←` expand/collapse; `Enter`/`F4` opens a file.
- [ ] Ignored folders (`target/`, `node_modules/`, `build/`, `vendor/`) appear dimmed.
- [ ] New file (`⌘N`), rename (`⇧F6`), delete (`⌫`) work and the tree updates.

### Search Everywhere & navigation

- [ ] Double `⇧` opens Search Everywhere; typing `parser` finds `src/parser.rs`.
- [ ] `⌘O` (classes) finds `Inventory` / `Cart` / `TaskList` / `Library` /
      `Shipment`.
- [ ] `⌘⇧O` (files) and `⌘⌥O` (symbols) find `format_price` / `formatMoney`.
- [ ] `⌘E` lists recent files; `⌘[` / `⌘]` navigate back/forward.
- [ ] `⌘B` on a call (`format_price` in `main.rs`, `cart.total()` in `index.ts`,
      `billableGrams` in `quote.php`) jumps to the declaration; `⌥F7` lists usages.
- [ ] `⌘F12` shows the file structure; `⌘L` goes to a line.

### Editing & code insight

- [ ] Typing in a file marks the tab modified; `⌘S` saves; external edits reload.
- [ ] `⌘F` opens the find bar (match case / words / regex); `⌘R` replaces.
- [ ] `⌘⇧F` finds `TODO` across the project and opens results.
- [ ] Completion (`⌃Space`) on `inventory.` / `cart.` / `tasks.` / `$parcel->` lists
      members.
- [ ] Hover / `F1` shows documentation; `⌘P` shows parameter info.
- [ ] Warnings: the intentional warning is underlined and listed in Problems (`⌘6`);
      `F2` jumps to it; `⌥Enter` offers a quick fix.
- [ ] Rename (`⇧F6`) `total_value` / `subtotal` / `pending` updates every usage
      (check the preview) and undo restores them.
- [ ] Reformat (`⌘⌥L`), comment line (`⌘/`), duplicate line (`⌘D`) and extend
      selection (`⌥↑`) behave like IDEA.

### Razor views (`aspnet-app`)

- [ ] `.cshtml` and `.razor` files open with the Razor file icon; markup, C# and `@` constructs
      are highlighted, and `tickets@example.com` / `@@cornerstage` in `Shows/Details.cshtml` stay text.
- [ ] Completion after `Model.` in `Shows/Details.cshtml` lists `Title`, `Venue`, …; HTML
      completion works in markup; hover on `Model.Price` shows its type.
- [ ] `<vc:seats-left>` and `<component>` are coloured as tag helpers; `asp-action` as an attribute.
- [ ] `⌘B` on `"_ShowCard"`, `"Book"` (`asp-action`), `"/About"` (`asp-page`), `"Dashboard"`
      (`asp-controller` with `asp-area`), `"_Layout"`, `View("Confirmation")` and
      `RedirectToAction("Index")` opens the partial, action, page, controller, layout, view and action.
- [ ] Navigate › Related Symbol on `ShowsController.Details` opens `Views/Shows/Details.cshtml`, and
      back; on the `POST` `Book` it offers `Book.cshtml` and `Confirmation.cshtml`, and from
      `Confirmation.cshtml` it goes to `Book`; on `Pages/About.cshtml` it offers the page model; on
      `Shows/Index.cshtml` the scoped CSS.
- [ ] Typing `<div>` inside the `@if` of `Shows/Index.cshtml` closes the tag; renaming an opening
      tag renames its closing tag; `@*` closes the comment; code blocks fold and indent.
- [ ] **New › Razor File** offers View, Partial View, Layout, Razor Page and Razor Component.

### TODO

- [ ] The TODO tool window lists every `TODO`/`FIXME` in the fixture and opens them.

### Run configurations & tests

- [ ] Run configurations are detected: cargo run/test (Rust), package.json scripts
      (TS), pytest (Python), `go test` / `go run` (Go), Gradle tasks (Kotlin),
      composer.json scripts and Pest (PHP).
- [ ] Gutter run icons appear next to `main` and test functions; running one opens
      the Run tool window (`⌘4`) with the output.
- [ ] The test tree shows passed tests; enabling the failing test (table above)
      shows it red with the assertion message and a link to the source line.
- [ ] `⌘F2` stops a running process (try `go run ./cmd/server`).

### Debugger

- [ ] Each fixture's entry point has a "Set a breakpoint here" comment: toggle a
      breakpoint there (`⌘F8`) and start debugging (`⌃D`).
- [ ] Execution stops on the line; Frames and Variables show `inventory` / `cart` /
      `tasks` / `library` / `$shipment`; inline values appear in the editor.
- [ ] Step over (`F8`), into (`F7`), out (`⇧F8`), resume (`⌘⌥R`) and evaluate (`⌥F8`).
- [ ] If the debug adapter is missing (CodeLLDB, debugpy, Delve, PHP Debug), the error
      offers the installer and debugging works after installing.

### Git

- [ ] Edited lines show gutter change markers; the tree and tabs colour modified files.
- [ ] Commit tool window (`⌘0` / `⌘K`) lists changes with a diff; partial staging works.
- [ ] Committing clears the changes; Git log (`⌘9`) shows the commit; blame works.
- [ ] Creating and switching branches from the status bar widget works.

### Terminal

- [ ] `⌥F12` opens the terminal in the project root; run the test command there.
- [ ] Several tabs, resize, copy/paste and `exit` behave; the shell's `PATH` includes
      tools installed by the IDE.

### Settings & installer

- [ ] `⌘,` opens Settings; search finds "Language Servers".
- [ ] Language Servers lists each tool with languages, status (Installed / On PATH /
      Missing) and version; Install streams progress and can be cancelled;
      Uninstall removes managed tools. Nothing downloads without clicking Install.
