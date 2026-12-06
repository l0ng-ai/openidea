"""Writes every OpenIDEA logo asset from branding/openidea-icon.svg.

Run from the repository root: python branding/apply.py
Then regenerate the raster icons (see branding/README.md).
"""
import re
from pathlib import Path

root = Path(__file__).resolve().parent.parent
master = (root / "branding" / "openidea-icon.svg").read_text(encoding="utf-8")
defs = re.search(r"<defs>.*?</defs>", master, re.S).group(0)
art = re.search(r"</defs>\s*(.*)\s*</svg>", master, re.S).group(1).strip()
GREY = '<filter id="oi-grey"><feColorMatrix type="saturate" values="0"/></filter>'


def icon(size, view_label="OpenIDEA", grey=False, scale=1.0):
    body = art
    d = defs
    if grey:
        d = d.replace("</defs>", GREY + "</defs>")
        body = f'<g filter="url(#oi-grey)">{body}</g>'
    if scale != 1.0:
        body = f'<g transform="translate(256 256) scale({scale}) translate(-256 -256)">{body}</g>'
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 512 512" '
        f'role="img" aria-label="{view_label}"><title>{view_label}</title>{d}{body}</svg>\n'
    )


def nested(x, y, w):
    return f'<svg x="{x}" y="{y}" width="{w}" height="{w}" viewBox="0 0 512 512">{defs}{art}</svg>'


src = root / "src-tauri" / "icons" / "source"
# macOS / Linux keep a margin around the mark; Windows icons use the full tile.
(src / "openidea.svg").write_text(icon(1024, scale=0.92), encoding="utf-8")
(src / "openidea-small.svg").write_text(icon(1024, scale=0.92), encoding="utf-8")
(src / "openidea-windows.svg").write_text(icon(1024), encoding="utf-8")
(src / "openidea-dogfood.svg").write_text(icon(1024, "OpenIDEA Dogfood", grey=True, scale=0.92), encoding="utf-8")
(src / "openidea-dogfood-windows.svg").write_text(icon(1024, "OpenIDEA Dogfood", grey=True), encoding="utf-8")
(src / "openidea-mark.svg").write_text(icon(64), encoding="utf-8")
(root / "docs" / "favicon.svg").write_text(icon(64), encoding="utf-8")

# Wordmarks: swap the embedded raster mark for the vector one, keep the lettering.
for path in [src / "openidea-wordmark.svg", src / "openidea-wordmark-dark.svg",
             root / "docs" / "logo" / "light.svg", root / "docs" / "logo" / "dark.svg"]:
    text = path.read_text(encoding="utf-8")
    text, n = re.subn(r'<image x="14" y="14" width="100" height="100" href="[^"]*"/>|<svg x="14" y="14".*?</svg>(?=<g )',
                      lambda _: nested(14, 14, 100), text, count=1, flags=re.S)
    assert n == 1, path
    path.write_text(text, encoding="utf-8")
print("ok")
