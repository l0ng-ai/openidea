"""Compile and run the agent's regressions with javac and the compiler shipped by JDT LS.

Usage: python3 java/lombok/tests/verify.py /path/to/jdtls /path/to/lombok.jar
Requires a JDK 21+ on PATH. All generated files stay in a temporary directory.
"""

import os
import pathlib
import subprocess
import sys
import tempfile

TESTS = pathlib.Path(__file__).parent
RUN = ["BuilderCompactConstructor", "SneakyThrowsInterfaceMethod"]
# Sources both compilers must reject, with the message they must report.
REJECT = {"SneakyThrowsAbstractMethod": "@SneakyThrows can only be used on concrete methods."}


def main():
    home, lombok = (pathlib.Path(p).resolve() for p in sys.argv[1:3])
    ecj, = (home / "plugins").glob("org.eclipse.jdt.core.compiler.batch_*.jar")
    with tempfile.TemporaryDirectory(prefix="openidea-lombok-") as tmp:
        for compiler in ("javac", "ecj"):
            if compiler == "javac":
                command = ["javac", "--release", "21", "-processorpath", str(lombok)]
            else:
                command = ["java", f"-javaagent:{lombok}", "-jar", str(ecj), "-21"]
            for name in RUN + list(REJECT):
                output = pathlib.Path(tmp) / compiler / name
                output.mkdir(parents=True)
                compiled = subprocess.run(command + ["-cp", str(lombok), "-d", str(output), str(TESTS / f"{name}.java")],
                                          capture_output=True, text=True)
                if name in REJECT:
                    if compiled.returncode == 0 or REJECT[name] not in compiled.stdout + compiled.stderr:
                        sys.exit(f"{compiler}: {name} must fail with {REJECT[name]!r}:\n{compiled.stdout}{compiled.stderr}")
                    continue
                if compiled.returncode != 0:
                    sys.exit(f"{compiler}: {name} failed to compile:\n{compiled.stdout}{compiled.stderr}")
                subprocess.run(["java", "-ea", "-cp", os.pathsep.join((str(output), str(lombok))), name], check=True)
            print(f"{compiler}: regression assertions passed", flush=True)


if __name__ == "__main__":
    main()
