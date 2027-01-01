# Try it without touching your own configuration:
#   fish --no-config -c 'source config.fish; note shopping milk; note shopping'
set -p fish_function_path (path resolve (status dirname))/functions
set -p fish_complete_path (path resolve (status dirname))/completions

set -q NOTES_DIR; or set -gx NOTES_DIR (path resolve (status dirname))/notes
