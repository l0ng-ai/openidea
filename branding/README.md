# App icon

`openidea-icon.svg` is the single source for the OpenIDEA mark: three gradient blades turning
around a dark core with the "OI" monogram (the O, and the I drawn as a text caret). It is plain
vector (no embedded bitmaps), so every size is rendered from the same drawing.

To change the mark, edit `openidea-icon.svg`, then regenerate every asset:

```bash
python branding/apply.py
pnpm gen:icons
```

The generator rebuilds the app icons, docs favicon and logos, and splash/About logo from
`src/assets/openidea-logo.svg`. It keeps a margin around the mark on macOS and Linux, fills the
tile on Windows, and renders the dogfood variants in grey.
