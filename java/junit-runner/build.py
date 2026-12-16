"""Build the committed JUnit Platform runner (Java 8 bytecode), or test it: python3 build.py [--test].

Compiles against the JUnit jars of build-dependencies.sha256, taken from the local Maven
repository (MAVEN_REPO, default ~/.m2/repository; `mvn dependency:get` fetches a missing one).
--test runs tests/SampleTest.java through the runner and checks its service messages."""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile

root = Path(__file__).resolve().parent
repo = Path(os.environ.get("MAVEN_REPO", Path.home() / ".m2" / "repository"))
java_home = os.environ.get("JAVA_HOME")
test = "--test" in sys.argv[1:]


def tool(name):
    return str(Path(java_home) / "bin" / name) if java_home else name


jars = []
api = []
junit4 = []
for line in (root / "build-dependencies.sha256").read_text().splitlines():
    digest, path = line.split()
    jar = repo / path
    if hashlib.sha256(jar.read_bytes()).hexdigest() != digest:
        sys.exit(f"{jar}: SHA-256 mismatch")
    jars.append(str(jar))
    # Select by the pinned Maven path, independent of the local repository and OS.
    if path.startswith(("org/junit/platform/", "org/apiguardian/", "junit/junit/", "org/testng/")):
        api.append(str(jar))
    if path.startswith(("junit/junit/", "org/hamcrest/")):
        junit4.append(str(jar))

with tempfile.TemporaryDirectory() as scratch:
    classes = Path(scratch) / "classes"
    sources = sorted((root / "src").rglob("*.java"))
    subprocess.run([tool("javac"), "--release", "8", "-encoding", "UTF-8", "-g", "-Xlint:-options",
                    "-cp", os.pathsep.join(api), "-d", str(classes), *map(str, sources)], check=True)
    if test:
        sample = Path(scratch) / "sample"
        cp = os.pathsep.join(jars)
        subprocess.run([tool("javac"), "-encoding", "UTF-8", "-cp", cp, "-d", str(sample),
                        *(str(root / "tests" / t) for t in ("SampleTest.java", "Junit4SampleTest.java", "ParallelSampleTest.java",
                                                                 "Junit4LiveTest.java", "PlatformLiveTest.java",
                                                                 "TestngSampleTest.java"))], check=True)
        run = subprocess.run([tool("java"), "-cp", os.pathsep.join([str(classes), str(sample), cp]),
                              "ai.openidea.junit.Runner", "sample.SampleTest"], capture_output=True)
        out = run.stdout.decode("utf-8")
        print(out)
        message_eol = os.linesep.replace("\r", "|r").replace("\n", "|n")
        expected = [
            "##teamcity[testStarted name='passes' className='sample.SampleTest']",
            f"##teamcity[testStdOut name='passes' className='sample.SampleTest' out='hello |[ünï|]{message_eol}']",
            "##teamcity[testFailed name='fails' className='sample.SampleTest' message='org.opentest4j.AssertionFailedError: it|'s wrong ==> expected: <1> but was: <2>'",
            "##teamcity[testIgnored name='disabled' className='sample.SampleTest'",
            "##teamcity[testIgnored name='aborted' className='sample.SampleTest']",
            "##teamcity[testStarted name='parameterized' className='sample.SampleTest' invocation='|[1|] 1']",
            "##teamcity[testFailed name='parameterized' className='sample.SampleTest' invocation='|[2|] 2'",
            "##teamcity[testFinished name='nested' className='sample.SampleTest$Inner' duration=",
            "7 tests completed, 2 failed, 2 skipped",
        ]
        missing = [e for e in expected if e not in out]
        assert not missing, missing
        assert run.returncode == 1, run.returncode
        # Each line once: a test's output only in its messages, a thread outside any test's as is.
        assert f"##teamcity[testStdErr name='passes' className='sample.SampleTest' out='to stderr{message_eol}']" in out, out
        assert f"##teamcity[testStdOut className='sample.SampleTest' out='class set-up{message_eol}']" in out, out
        assert all(out.count(text) == 1 for text in ("hello", "to stderr", "loaded", "class set-up")), out
        assert "from a thread" in out.splitlines() and out.count("from a thread") == 1, out
        method = subprocess.run([tool("java"), "-cp", os.pathsep.join([str(classes), str(sample), cp]),
                                 "ai.openidea.junit.Runner", "sample.SampleTest#parameterized"], capture_output=True)
        assert method.stdout.decode().count("testStarted") == 2, method.stdout
        # Tests JUnit runs in parallel report from several threads at once: none may be lost.
        parallel = subprocess.run([tool("java"), "-Djunit.jupiter.execution.parallel.enabled=true",
                                   "-Djunit.jupiter.execution.parallel.mode.default=concurrent",
                                   "-cp", os.pathsep.join([str(classes), str(sample), cp]),
                                   "ai.openidea.junit.Runner", "sample.ParallelSampleTest"], capture_output=True)
        # A running test's output is reported as it is flushed, not when the test ends (#9145).
        live = subprocess.run([tool("java"), "-cp", os.pathsep.join([str(classes), str(sample), cp]),
                               "ai.openidea.junit.Runner", "sample.PlatformLiveTest"], capture_output=True)
        assert "##teamcity[testStdOut name='prompts' className='sample.PlatformLiveTest' out='Input: ']" in live.stdout.decode(), live.stdout
        summary = parallel.stdout.decode().splitlines()[-1]
        assert summary == "4000 tests completed, 2000 failed", summary
        assert parallel.returncode == 1, parallel.returncode
        # JUnit 4 runs on JUnitCore, with the JUnit Platform on the classpath (no Vintage engine) and without it.
        for classpath in (cp, os.pathsep.join(junit4)):
            run4 = lambda *tests: subprocess.run([tool("java"), "-cp", os.pathsep.join([str(classes), str(sample), classpath]),
                                                  "ai.openidea.junit.Runner", *tests], capture_output=True)
            four = run4("sample.Junit4SampleTest", "sample.Junit4SampleTest$Params", "sample.Junit4SampleTest$Broken")
            out = four.stdout.decode("utf-8")
            print(out)
            expected = [
                "##teamcity[testStarted name='passes' className='sample.Junit4SampleTest']",
                f"##teamcity[testStdOut name='passes' className='sample.Junit4SampleTest' out='hello |[ünï|]{message_eol}']",
                "##teamcity[testFailed name='fails' className='sample.Junit4SampleTest' message='java.lang.AssertionError: it|'s wrong expected:<1> but was:<2>'",
                "##teamcity[testIgnored name='ignored' className='sample.Junit4SampleTest' message='later']",
                "##teamcity[testIgnored name='assumed' className='sample.Junit4SampleTest'",
                "##teamcity[testFailed name='parameterized|[1|]' className='sample.Junit4SampleTest$Params'",
                "##teamcity[testFailed name='initializationError' className='sample.Junit4SampleTest$Broken' message='java.lang.IllegalStateException: no database'",
                "9 tests completed, 3 failed, 2 skipped",
            ]
            missing = [e for e in expected if e not in out]
            assert not missing, missing
            assert "at ai.openidea.junit." not in out, out
            assert four.returncode == 1, four.returncode
            method = run4("sample.Junit4SampleTest$Params#parameterized").stdout.decode()
            assert method.count("testStarted") == 2 and "other" not in method, method
            live = run4("sample.Junit4LiveTest").stdout.decode("utf-8")
            assert f"##teamcity[testStdOut name='printsWhileRunning' className='sample.Junit4LiveTest' out='step 1: started{message_eol}']" in live, live
            single = run4("sample.Junit4SampleTest#passes")
            assert single.returncode == 0 and "1 test completed" in single.stdout.decode(), single.stdout
        testng_cp = os.pathsep.join(j for j in jars if "testng" in j or "jcommander" in j)
        def scan(classpath, *args):
            return subprocess.run([tool("java"), "-cp", os.pathsep.join([str(classes), str(sample), classpath]),
                                   "ai.openidea.junit.Runner", *args], capture_output=True, cwd=scratch)
        # TestNG alone: data providers per invocation, a failed set-up reported, output with its test.
        ng = scan(testng_cp, "sample.TestngSampleTest", "sample.TestngSampleTest$BrokenSetUp")
        out = ng.stdout.decode("utf-8")
        print(out)
        expected = [
            "##teamcity[testStarted name='passes' className='sample.TestngSampleTest']",
            f"##teamcity[testStdOut name='passes' className='sample.TestngSampleTest' out='hello testng{message_eol}']",
            "##teamcity[testFailed name='fails' className='sample.TestngSampleTest' message='java.lang.AssertionError: boom",
            "##teamcity[testStarted name='provided' className='sample.TestngSampleTest' invocation='|[1|] a']",
            "##teamcity[testFailed name='provided' className='sample.TestngSampleTest' invocation='|[2|] b'",
            "##teamcity[testFailed name='setUp' className='sample.TestngSampleTest$BrokenSetUp'",
            "##teamcity[testIgnored name='never' className='sample.TestngSampleTest$BrokenSetUp'",
        ]
        missing = [e for e in expected if e not in out]
        assert not missing, missing
        assert ng.returncode == 1, ng.returncode
        assert not (Path(scratch) / "test-output").exists()
        assert "Total tests run" not in out, out
        one = scan(testng_cp, "sample.TestngSampleTest#passes")
        assert one.returncode == 0 and "1 test completed" in one.stdout.decode(), one.stdout
        gone = scan(testng_cp, "sample.Missing")
        assert gone.returncode == 1 and "initializationError" in gone.stdout.decode(), gone.stdout
        # --package / --pattern / --all scan the class folders, never the libraries, and run each framework's own classes.
        everything = os.pathsep.join([cp, testng_cp])
        def classes_run(*args):
            out = scan(everything, *args).stdout.decode("utf-8")
            return sorted(set(re.findall(r"className='sample\.(\w+)", out))), out
        ran, out = classes_run("--pattern=*SampleTest")
        assert ran == ["Junit4SampleTest", "ParallelSampleTest", "SampleTest", "TestngSampleTest"], (ran, out[-2000:])
        ran, _ = classes_run("--pattern=sample.Junit4S*,sample.TestngSample?est")
        assert ran == ["Junit4SampleTest", "TestngSampleTest"], ran
        for classpath in (os.pathsep.join(junit4), testng_cp):
            out = scan(classpath, "--package=nothing.here").stdout.decode()
            assert out.splitlines()[-1] == "0 tests completed", out
        for live in (sample / "sample").glob("*LiveTest.class"):
            live.unlink()  # they stop the JVM on purpose
        ran, out = classes_run("--package=sample")
        assert "ParallelSampleTest" in ran and "TestngSampleTest" in ran and "initializationError' className='sample.SampleTest" not in out, (ran, out[-2000:])
        # A scan with JUnit 4 alone runs only JUnit 4 classes, not every class as a test.
        only4 = scan(os.pathsep.join(junit4), "--pattern=*Junit4S*").stdout.decode()
        assert "No runnable methods" not in only4, only4
        print("ok")
        sys.exit(0)
    with zipfile.ZipFile(root / "openidea-junit-runner.jar", "w") as jar:
        for path in sorted(classes.rglob("*.class")):
            entry = zipfile.ZipInfo(path.relative_to(classes).as_posix(), (2026, 1, 1, 0, 0, 0))
            jar.writestr(entry, path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
