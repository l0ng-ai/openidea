"""Copy the canonical brand mark into the asset generator's input."""
from pathlib import Path

root = Path(__file__).resolve().parent.parent
(root / "src" / "assets" / "openidea-logo.svg").write_text(
    (root / "branding" / "openidea-icon.svg").read_text(encoding="utf-8"),
    encoding="utf-8",
)
print("Updated src/assets/openidea-logo.svg")
