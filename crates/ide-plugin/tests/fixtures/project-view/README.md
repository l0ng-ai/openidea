# Project view fixture

Proves the `project-view-provider` export and the Git branch menu context. The
`grouped` pane puts every child named `mod_*` under a virtual `mod` folder and
leaves the rest unchanged; `{"plain": true}` settings keep the native children.
A `src` folder is inlined: its children show in its place. With `{"slow": true}`
that call never returns, so the IDE has to stop it.
The `branch` command answers with the menu's repositories and full ref, and
`compare` opens `repository|left|right` with `views.open-revision-comparison`.
