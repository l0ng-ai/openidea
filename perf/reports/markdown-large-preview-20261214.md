# Large Markdown preview: implementation and verification

Validated on 2026-12-14/15 (Asia/Shanghai).

- Branch: `perf/markdown-large-preview-20261214`
- Base: `main` at `5166dcc68cd8fd4df8b3ed9e91563c2a0c147c61`
- Runtime: Windows, Node 22.22.2, pnpm 11.29.1, Microsoft Edge 159.0.4402.55.
- Browser measurements use the complete frontend workbench with its in-memory document backend. They are not measurements of a rebuilt or installed Tauri desktop binary.

## Implemented batches

| Batch                       | Implementation                                                                                                                                                                                                                                                                  | Behavior preserved                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1: parsing and first render | Conservatively select immutable parser variants when the complete input contains no block-math or footnote candidates. Send the first large render through the Worker. Coalesce requests, discard stale results, cancel downstream work, and expose retry after Worker failure. | Inline/block math, footnotes, fenced code, incremental edits, Mermaid deferral, and sanitized output semantics.                                                           |
| 2: layout and highlighting  | Apply content-visibility with estimated block sizes, use one coarse geometry entry per top-level block, refine only the selected table, and highlight code near the viewport with one cancellable job at a time.                                                                | Complete DOM text remains present for find, selection, copying, accessibility, and source mapping. Print styles restore ordinary layout.                                  |
| 3: staged work and lifetime | Sanitize independent blocks in bounded batches, prepare detached DOM in batches, publish complete content atomically, bound markup/parked-DOM caches, and release large preview DOM on close. Avoid unnecessary MathJax loading for ordinary GFM table backslashes.             | Small edits preserve unchanged block identity. Cache hits still prepare large DOM asynchronously. Cross-block HTML parser-state cases retain whole-document sanitization. |

Large-source asynchronous rendering starts above 64 Ki UTF-16 code units. Layout containment also considers complexity: at least 512 blocks or an estimated markup weight of 512 KiB. Markup caches have separate 6 MiB weights for each soft-break mode, with at most eight entries each. The small-preview DOM cache is bounded by 20,000 elements and four entries; large previews are not parked. These are cache accounting budgets, not promises about total process memory.

Explicit navigation observes both the temporary visible phase and the restored auto phase, for at most eight animation frames. Source navigation recomputes the intended line offset and retains an existing within-line position. Wheel, touch, pointer, or keyboard input cancels correction immediately. Split scrolling also observes delayed contained-layout changes.

## Reference document

The original user-supplied API document was read in place and was not added to this repository.

| Property                 |     Value |
| ------------------------ | --------: |
| UTF-8 bytes              | 2,016,880 |
| UTF-16 code units        | 1,720,564 |
| Source lines             |    63,719 |
| Top-level preview blocks |     6,058 |
| Headings                 |       496 |
| Tables                   |     1,153 |
| Table rows               |    23,844 |
| Table cells              |   108,358 |
| Code blocks              |       622 |

SHA-256 before and after validation:

```text
0a02e1009265504be5a8e0f6a81a0bb416a0c8f9cdc429e27625b43ee55ff2dd
```

## Same-machine rendering kernel comparison

Both versions rendered the same document in Edge, three fresh runs each, with a 1280 × 800 viewport and a 1100 × 720 preview. The baseline was a fixed snapshot of the rendering modules at the base commit. This isolated synchronous kernel comparison measures parse, sanitation, DOM construction, attachment, layout, and two animation frames. It does not measure the complete application Worker pipeline.

| Stage, median                  |      Base main |    Optimized |
| ------------------------------ | -------------: | -----------: |
| Parse                          |     1,426.4 ms |     151.2 ms |
| Sanitize                       |       210.9 ms |     211.6 ms |
| DOM construction and estimates |        90.2 ms |     169.4 ms |
| Attach                         |         6.5 ms |       7.9 ms |
| Layout                         |     1,219.6 ms |      33.4 ms |
| Two-frame wait                 |       188.7 ms |      46.3 ms |
| Total                          | **3,119.1 ms** | **612.0 ms** |

Total time decreased by **80.4%**. The three baseline totals were 3,213.7 / 3,119.1 / 3,117.2 ms; optimized totals were 612.0 / 602.9 / 645.2 ms. Stage medians need not sum exactly to the median total.

Across all six runs, structural counts and the SHA-256 digests of sanitized HTML, full text, heading IDs, and code text matched. Estimated offscreen heights are approximate; navigation regression tests explicitly wait for containment to return to auto and for the following layout frames.

## Complete frontend preview activation

Three fresh pages in the complete workbench loaded the reference document into Editor Only, then activated Preview Only. Timing starts at that activation; it excludes application startup and the earlier file/editor load. The real Worker, asynchronous sanitizer, DOM preparation, copy controls, and viewport highlighter were enabled. The viewport was 1400 × 900.

| Metric                                  |    Run 1 |    Run 2 |    Run 3 |
| --------------------------------------- | -------: | -------: | -------: |
| First preview feedback frame            |  20.2 ms |  21.0 ms |  21.6 ms |
| Readable complete preview               | 794.7 ms | 844.8 ms | 781.4 ms |
| Largest main-thread long task           |   205 ms |   219 ms |   201 ms |
| Largest frame gap                       | 212.4 ms | 232.2 ms | 213.5 ms |
| Highlighted code blocks at first screen |        1 |        1 |        1 |
| Page errors                             |        0 |        0 |        0 |

The median complete-preview time was **794.7 ms**, with feedback at **21.0 ms**. Every run contained all 6,058 blocks, 108,358 cells, and 622 code blocks. These application timings and the isolated kernel timings above are separate measurements and should not be combined into one speedup ratio.

## Resource lifetime

Four Preview Only → Editor Only cycles used the same page and unchanged CodeMirror Text. Each sample followed two explicit CDP garbage collections. No DOM handles were retained by the measurement script. DOM counters include text nodes and the rest of the workbench; JS heap is the main renderer's used JS heap, not OS working set or aggregate native-process memory.

| Sample          | CDP DOM nodes | Used JS heap |
| --------------- | ------------: | -----------: |
| Editor baseline |         1,937 |    43.43 MiB |
| Open 1          |       415,465 |    50.30 MiB |
| Close 1         |         1,951 |    45.05 MiB |
| Open 2          |       415,472 |    47.91 MiB |
| Close 2         |         1,953 |    45.20 MiB |
| Open 3          |       415,473 |    48.04 MiB |
| Close 3         |         1,953 |    45.38 MiB |
| Open 4          |       415,473 |    48.18 MiB |
| Close 4         |         1,953 |    45.49 MiB |

Every open was complete, and every close returned to 1,181 page elements. The samples show release of the complete preview DOM rather than per-cycle accumulation. Closed-state JS heap grew by approximately 0.44 MiB between the first and fourth cycles; this short run does not establish absence of all leaks. There were no page errors or unexpected navigations.

## Verification

- Final scoped Vitest run: **387 passed, 0 failed, 0 pending** across Markdown viewer and relevant editor rendering tests.
- Final navigation helper and split-scroll run: **20 passed**, included in the scoped total above.
- New large-document browser regression: **2 passed**. It checks complete content, viewport highlighting, distant anchors, tail search, native full selection, clipboard content, table/source mapping, three reopen cycles, width/font changes, and the 19th line of a 30-line code block.
- Existing preview layout/selection browser coverage: **19 distinct cases passed**. The initial run had 18 passes and one Windows CRLF clipboard comparison failure; only CRLF spelling was normalized in that assertion, retaining indentation, blank lines, and remaining whitespace. The affected case then passed on rerun.
- Full project typecheck, global lint, and knip passed during integration. Final affected-source/E2E type checks are included in the final build sequence.
- Final affected-source/E2E type checks, production build, and WebKit compatibility check: **passed**. The build emitted non-fatal boot/splash, PostCSS, bundle-size, and third-party MDX directive warnings.
- Final changed-file formatting/lint and Git whitespace checks: **passed**; 34 changed files checked, 30 code files linted with 0 warnings and 0 errors.

Relevant repeatable commands with the repository's Node/pnpm environment:

```sh
pnpm exec vitest run src/features/viewers/markdown src/editor/lsp/markdown.test.ts src/editor/lsp/markdownHighlight.test.ts src/editor/lsp/markdownMath.test.ts --maxWorkers=1
pnpm exec tsc -p e2e --noEmit
pnpm run build
pnpm exec playwright test e2e/markdownLargePreview.spec.ts e2e/markdownPreviewLayout.spec.ts e2e/markdownPreviewSelection.spec.ts --project=chromium --workers=1
```

The Windows browser run used the installed Edge executable with a local Playwright configuration and an already-running Vite server at port 1482. The raw local evidence files are `comparison.json`, `workbench-results.json`, `memory-results.json`, `markdown-unit-final.json`, `e2e-large-preview-final.json`, `e2e-layout-selection-initial.json`, and `e2e-clipboard-final.json` in the task's `openidea-md-implementation-baseline-20261214` temporary evidence directory.

## Remaining limits

Complete DOM publication still has a measurable main-thread cost, as shown by the 201–219 ms tasks above. A single very large code/HTML block cannot be arbitrarily split without preserving parser and sanitizer semantics; cross-block HTML fallback can still require synchronous whole-document sanitation. Complete document text remains in the DOM while the preview is open, so memory use still scales with document size.

These results validate the frontend on the tested Windows machine and browser engine. Native Tauri startup, a packaged desktop build, OS process working set, and runtime behavior on WebKit/Linux were not measured in this task. The installed desktop application does not automatically include this development branch.
