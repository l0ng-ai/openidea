"""Build the committed OpenIDEA Android Preview helper jar (Java 21 bytecode):
    python3 build.py [--engine-dir <dir>] [--fetch]

Verifies every jar listed in build-dependencies.sha256 against its pinned SHA-256
(downloading missing jars from Google Maven / Maven Central when --fetch is passed),
compiles src/ targeting --release 21, and writes deterministic openidea-android-preview.jar.
"""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_dependencies() -> list[tuple[str, str, str]]:
    deps = []
    for raw in (ROOT / "build-dependencies.sha256").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) != 3:
            sys.exit(f"Malformed dependency line: {raw}")
        deps.append((parts[0], parts[1], parts[2]))
    return deps


def resolve_tool(name: str) -> str:
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        exe = Path(java_home) / "bin" / (name + (".exe" if os.name == "nt" else ""))
        if exe.is_file():
            return str(exe)
    return name


def main() -> None:
    parser = argparse.ArgumentParser(description="Build openidea-android-preview.jar")
    parser.add_argument(
        "--engine-dir",
        type=Path,
        default=Path(os.environ.get("OPENIDEA_ANDROID_PREVIEW_ENGINE", ROOT / ".engine")),
        help="Directory holding the pinned engine jars (or its jars/ subdirectory)",
    )
    parser.add_argument("--fetch", action="store_true", help="Download missing jars into --engine-dir")
    args = parser.parse_args()

    jars_dir = args.engine_dir / "jars" if (args.engine_dir / "jars").is_dir() else args.engine_dir
    if args.fetch:
        jars_dir.mkdir(parents=True, exist_ok=True)

    compile_cp: list[str] = []
    for expected_sha, filename, url in parse_dependencies():
        jar = jars_dir / filename
        if not jar.is_file():
            if not args.fetch:
                sys.exit(f"Missing dependency: {jar} (re-run with --fetch or set --engine-dir)")
            print(f"Downloading {filename} ...")
            tmp = jar.with_suffix(".jar.tmp")
            urllib.request.urlretrieve(url, tmp)
            tmp.replace(jar)
        actual_sha = sha256_file(jar)
        if actual_sha != expected_sha:
            sys.exit(f"SHA-256 mismatch for {jar}: expected {expected_sha}, got {actual_sha}")
        if not filename.startswith("layoutlib-resources-"):
            compile_cp.append(str(jar))

    sources = sorted((ROOT / "src").rglob("*.java"))
    if not sources:
        sys.exit("No Java sources found under src/")

    with tempfile.TemporaryDirectory() as scratch:
        classes = Path(scratch) / "classes"
        classes.mkdir()
        cmd = [
            resolve_tool("javac"),
            "--release",
            "21",
            "-encoding",
            "UTF-8",
            "-g",
            "-proc:none",
            "-cp",
            os.pathsep.join(compile_cp),
            "-d",
            str(classes),
            *map(str, sources),
        ]
        subprocess.run(cmd, check=True)

        staged = ROOT / "openidea-android-preview.jar.pending"
        with zipfile.ZipFile(staged, "w", zipfile.ZIP_DEFLATED) as out:
            manifest = b"Manifest-Version: 1.0\nMain-Class: ai.openidea.android.preview.Main\n\n"
            out.writestr(zipfile.ZipInfo("META-INF/MANIFEST.MF", (2026, 1, 1, 0, 0, 0)), manifest)
            for path in sorted(classes.rglob("*.class")):
                rel = path.relative_to(classes).as_posix()
                out.writestr(zipfile.ZipInfo(rel, (2026, 1, 1, 0, 0, 0)), path.read_bytes())
        staged.replace(ROOT / "openidea-android-preview.jar")
        print(f"Built {ROOT / 'openidea-android-preview.jar'}")


if __name__ == "__main__":
    main()
