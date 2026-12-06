# App icon

`openidea-icon.svg` is the single source for the OpenIDEA mark: three gradient blades turning
around a dark core with the "OI" monogram (the O, and the I drawn as a text caret). It is plain
vector (no embedded bitmaps), so every size is rendered from the same drawing.

To change the mark, edit `openidea-icon.svg`, then regenerate every asset:

```bash
python branding/apply.py                       # source SVGs, wordmarks, docs logo and favicon
pnpm tauri icon src-tauri/icons/source/openidea.svg -o "$TMP/icons"
#   copy 32x32.png, 128x128.png, 128x128@2x.png, icon.icns, icon.png into src-tauri/icons/
pnpm tauri icon src-tauri/icons/source/openidea.svg -o "$TMP/logo" -p 256
#   copy 256x256.png to src/assets/openidea-logo.png (splash screen and About dialog)
pnpm gen:windows-icons                         # icon.ico, StoreLogo.png, Square*Logo.png
```

`apply.py` keeps a margin around the mark for macOS and Linux (`openidea.svg`) and fills the tile
for Windows (`openidea-windows.svg`); the dogfood variants are the same mark in grey.
