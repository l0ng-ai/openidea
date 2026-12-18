# C# and Unity benchmark

`pnpm perf:csharp` measures OpenIDEA's C# and Unity path against a real
`roslyn-language-server`, using the Unity fixture for correctness and a
deterministic generated large solution for timing.

```sh
pnpm perf:csharp
pnpm perf:csharp -- --target unity
pnpm perf:csharp -- --target large --large-projects 30 --large-files 40
pnpm perf:csharp -- --runs 8 --warmup 0 --settle-ms 3000
```

The first run installs `roslyn-language-server` (`dotnet tool install
--tool-path target/perf-csharp/tools/roslyn-language-server ... --prerelease`)
unless `--roslyn <path>` or `ROSLYN_LANGUAGE_SERVER` is set. The GUID
measurement uses a release `target/release/openidea-server` (built with
`cargo build --release -p ide-host --bin openidea-server`), or
`--openidea-server <path>` / `OPENIDEA_SERVER`. `--no-build` disables implicit
installation and building.

Requirements: .NET 10 SDK, Node 22 and the project's `node_modules`.

## What is measured

Every trial copies a fresh project, starts a fresh Roslyn server and a fresh
`openidea-server` for GUID navigation, and records:

| Metric                                          | Definition                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `firstCompletionMs`                             | Spawn of Roslyn to the first completion response containing the expected semantic item                              |
| `solutionReadyMs`                               | Spawn of Roslyn to its `workspace/projectInitializationComplete` notification                                       |
| `completionTypingMs`                            | Median of per-keystroke document changes plus completion requests after the project is ready                        |
| `completionTypingP95Ms`                         | Nearest-rank 95th percentile of those keystroke completion latencies                                                |
| `roslynPeakRssMb`, `roslynSettledRssMb`         | Peak and post-activity settled RSS summed over the Roslyn process tree; settled is sampled after `--settle-ms` idle |
| `guidDefinitionFirstMs`, `guidDefinitionWarmMs` | First and median follow-up `lsp_goto` on a Unity `guid:` reference through `openidea-server`                        |

`--runs` defaults to 5 and must be at least 5. `--warmup` defaults to 1 and is
reported separately. `--settle-ms` defaults to 2000. `--target` accepts `all`,
`unity` or `large`; `--large-projects` and `--large-files` (default 20 each)
size the generated solution. `--keep-work` leaves temporary project copies for
debugging. `--out` defaults to `target/perf-csharp`.

Every trial checks that the first completion contains the expected item, that
go-to-definition reaches the expected asset, and that the Unity GUID resolves
to the expected asset.

## Report format

`target/perf-csharp/report.json` and `report.md` contain:

- `meta`: date, git commit/dirty state, runs/warmup/settle settings, OS, CPU,
  cores, RAM, .NET SDK, Roslyn, Node and `openidea-server` versions, and the
  target descriptions.
- `targets[].metrics`: for each metric, `median`, `min`, `max` and `spread`
  across the measured runs; latency values are milliseconds and RSS values are
  MiB.
- `targets[].samples`: the raw per-run values for each metric.
- `targets[].trials`: every warmup and measured attempt, including per-keystroke
  and GUID latencies, correctness checks, status and errors.
- `status` and `errors`: any failed trial or infrastructure error makes the
  command exit nonzero and the status `failed`.

Compare before and after on the same machine with the same target sizes;
JSON `samples` retain the distribution behind each median.
