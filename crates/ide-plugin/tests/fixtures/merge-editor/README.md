# Merge editor test fixture

Contributes a merge editor (`[[contributes.mergeEditor]]`, API 1.26) whose `open` command
marks the conflicted file it is given resolved with `vcs.mark-resolved` right away, and
answers with the path and the invocation's selected paths.

Used by `cargo test -p ide-host --test integration plugin_merge_editor` to exercise the
contribution and the host call. It is not a marketplace plugin.
