# Contributing to OpenIDEA

These rules apply to everyone, and to any coding agent working on their behalf.
Project layout, coding rules, commands, checks and the evidence a PR needs are in [AGENTS.md](AGENTS.md).

## Issues

- One problem or request per issue. Use the issue forms.
- Bugs: steps that reproduce the problem from a fresh start. A minimal sample
  project is the fastest way to get a fix.
- Features: state the problem and the acceptance criteria. A feature is ready to
  build once a maintainer labels it `planned`.
- Labels track status: `needs-info` waits on the reporter, `needs-decision` waits
  on a maintainer, `planned` is accepted, `needs-acceptance` has a fix waiting to be
  checked.

## Keeping a fork up to date

Keep your changes on topic branches. If your fork predates the **Sync fork** workflow,
sync `main` once from `l0ng-ai/openidea` to get it. Enable GitHub Actions in your fork.

- For one update, choose **Actions → Sync fork → Run workflow** on `main`. An authorized
  integration can also dispatch it with `gh workflow run sync-fork.yml -R OWNER/REPO --ref main`.
- For checks every five minutes, set the repository variable `OPENIDEA_SYNC_FORK` to `true`
  under **Settings → Secrets and variables → Actions → Variables**. Remove it to stop
  automatic checks. GitHub may delay runs or disable the schedule after 60 days of inactivity.

Sync only fast-forwards `main`. If your fork has its own commits, the workflow leaves them
alone. The built-in token skips push-triggered CI and may be unable to update workflow
files. In that case, use GitHub's **Sync fork** button or set the Actions secret
`OPENIDEA_SYNC_TOKEN` to a fine-grained token restricted to your fork with **Contents** and
**Workflows** write access. Updates with this token can trigger CI in your fork.

## Pull requests

- One problem per PR. If it resolves an issue, link it with `Closes #123`.
- Reproduce the problem first, or write a test that fails before the fix.
- Fix the cause, and check whether the same cause breaks anything nearby.
- Keep the diff focused. Unrelated refactors go in their own PR.
- Title: [Conventional Commits](https://www.conventionalcommits.org/), e.g.
  `fix(editor): keep the caret visible after folding`.
- Fill in the template. Keep the description short and in plain words. If it
  doesn't fit in a few sentences, the PR is probably too big.
- **How it was verified** is required: the commands you ran and their results,
  and what else the change could affect. Changes to what users see need before/after
  screenshots; multi-step interactions need a recording. UI that goes away with a removed
  feature, copy-only and non-visual changes don't; write "No visible change" and say what
  you checked instead. [AGENTS.md](AGENTS.md#issues--prs) lists the evidence for each kind of
  change (tests, smoke output, perf numbers, real-machine logs…).
- Changes to what users see follow [DESIGN.md](DESIGN.md) and the existing UI: tokens,
  `src/ui/` primitives, both themes, keyboard access. Restructuring a layout or navigation
  needs a maintainer's decision first.
- If a change needs a product decision you can't make, ask in the issue and stop
  rather than guessing.

Plugins: pull requests here change the plugin API, its SDK and the plugin host.
Plugins live in their authors' repositories and
are listed through [l0ng-ai/openidea-plugins](https://github.com/l0ng-ai/openidea-plugins);
see [`plugins/README.md`](plugins/README.md) § 8.1.

A check on each PR adds `needs-info` when the verification section is missing, or when the PR changes UI files and the section has neither a screenshot nor a recording nor "No visible change". It removes the label once that's fixed.
