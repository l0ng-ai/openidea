#!/usr/bin/env bash
set -euo pipefail

snapshot=$1
catalog=docs/snippets/plugin-catalog.jsx
branch=automation/docs-plugin-catalog
title='docs(plugins): refresh the marketplace catalog'
bot='41898282+github-actions[bot]@users.noreply.github.com'

# Compare the generator's JSON as data. Ignore only the top-level snapshot date.
contents() {
  node -e '
    const text = require("node:fs").readFileSync(0, "utf8").trimEnd();
    const prefix = "export const pluginCatalog = ";
    const line = text.split("\n").at(-1);
    if (!line.startsWith(prefix) || !line.endsWith(";")) throw Error("Invalid generated catalog");
    const catalog = JSON.parse(line.slice(prefix.length, -1));
    if (!Array.isArray(catalog.plugins)) throw Error("Invalid plugin list");
    delete catalog.generatedAt;
    process.stdout.write(JSON.stringify(catalog));
  ' | git hash-object --stdin
}
generated=$(contents < "$snapshot")
git fetch --no-tags origin "refs/heads/$BASE"
base=$(git rev-parse FETCH_HEAD)
if [[ $(git rev-parse HEAD) != "$base" ]]; then
  echo "The base branch advanced during generation. Rerun the workflow." >&2
  exit 1
fi
current=$(git show "$base:$catalog" | contents)
pr=$(gh pr list --repo "$GITHUB_REPOSITORY" --base "$BASE" --head "$branch" --state open \
  --json number,isCrossRepository --jq '.[] | select(.isCrossRepository == false) | .number')
if [[ "$generated" == "$current" ]]; then
  if [[ -n "$pr" ]]; then
    echo "The catalog already matches $BASE. Review obsolete catalog PR #$pr before merging." >&2
    exit 1
  fi
  exit 0
fi

remote=$(git ls-remote --heads origin "refs/heads/$branch")
tip=${remote%%[[:space:]]*}
previous=
if [[ -n "$tip" ]]; then
  git fetch --no-tags origin "refs/heads/$branch"
  tip=$(git rev-parse FETCH_HEAD)
  # This branch holds one generated commit on a base revision. Stop for human edits.
  if [[ $(git show -s --format='%ce' "$tip") != "$bot" ||
        $(git show -s --format='%s' "$tip") != "$title" ||
        $(git diff-tree --no-commit-id --name-only -r "$tip") != "$catalog" ]] ||
     ! git merge-base --is-ancestor "$tip^" "$base"; then
    echo "Unexpected changes on $branch. Review the branch before retrying." >&2
    exit 1
  fi
  previous=$(git show "$tip:$catalog" | contents)
fi
# Reuse a pending commit, including after a push succeeded but PR creation failed.
if [[ "$previous" != "$generated" ]] || ! git diff --quiet "$tip^" "$base" -- "$catalog"; then
  cp "$snapshot" "$catalog"
  git add -- "$catalog"
  git -c user.name='github-actions[bot]' -c user.email="$bot" commit -m "$title"
  git push --force-with-lease="refs/heads/$branch:$tip" origin "HEAD:refs/heads/$branch"
fi
if [[ -z "$pr" ]]; then
  gh pr create --repo "$GITHUB_REPOSITORY" --base "$BASE" --head "$branch" --title "$title" --body "$(cat <<'BODY'
## What and why

Refresh the documentation's plugin catalog from the published marketplace index.

## How it was verified

The weekly workflow ran `node scripts/gen-plugin-catalog.ts` and compared the catalog with the default branch, ignoring the snapshot date.
BODY
)"
fi
