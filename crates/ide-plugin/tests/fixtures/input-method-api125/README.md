# Frozen API 1.25 input-method event guest

This is the unmodified input-method fixture from OpenIDEA v0.1.62, commit
`71464ce92e6713074ac162894e904a314adae50c`, built against plugin API 1.25.
Its source and manifest are under `crates/ide-plugin/tests/fixtures/input-method`
at that commit. Keep the component frozen rather than rebuilding it with the
latest SDK: it exercises the released event ABI alongside the 1.26 snapshot.
The component SHA-256 is
`7bbdfebfebad83a1c17aa85f6e4553e00cdee031fde44a0b4b648d57ab7aa55c`.
