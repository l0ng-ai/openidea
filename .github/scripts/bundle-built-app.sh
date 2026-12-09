#!/usr/bin/env bash
set -euo pipefail

# tauri-action invokes its runner with "build" and the target arguments.
# Compile in the preceding step, before the signing environment is available.
if [[ "${1:-}" != build ]]; then
  exit 2
fi
shift
exec pnpm exec tauri bundle "$@"
