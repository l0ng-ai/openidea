# JUnit runner

`ai.openidea.junit.Runner` runs the JUnit tests named by its arguments
(`com.acme.OrderTest`, `com.acme.OrderTest#method`; a method selects every overload, so
parameterized tests run too; `--all`, `--package=com.acme` and `--pattern=*IT` select the
matching classes of the class folders on the classpath) and prints each test as the TeamCity service messages of
`src/features/run/gradleTests.gradle`, which the Run window's JVM parser already reads. It exits
with 1 when a test failed or none ran.

A test's stdout and stderr are reported with it (`testStdOut`, `testStdErr`), line by line as they
are written; a class's own output (static initializers, `@BeforeAll`) with the class, and output
outside any test, such as a thread the test started, is printed as is. Each line is printed once:
JUnit's own output capture, which also copies everything to the original stream, stays off.

JUnit Platform tests run on the Platform launcher. JUnit 4 and JUnit 3 tests run on JUnit 4's own
`JUnitCore` (`Junit4Runner`) when the classpath has no JUnit Platform, or one without the Vintage
engine, so a JUnit 4 project needs nothing beyond its `junit` dependency. TestNG classes run on
TestNG's own API (`TestngRunner`).

OpenIDEA starts it for the gutter's JUnit tests of Maven modules (Settings › Maven › Run tests
using: OpenIDEA), and for the JUnit and TestNG tests of projects without Maven, Gradle or sbt, as `java -ea -cp <test classpath>:<runner>[:<launcher>] ai.openidea.junit.Runner …`.
`ide_sdk::java::junit_launcher` picks `junit-platform-launcher` of the engine's version (none for
JUnit 4 alone), and `ide_build::surefire` reads the module's Surefire configuration for the JVM
(IDEA's `MavenJUnitPatcher`).

The jar is committed and embedded by `ide-sdk` (`junit_runner_jar`). Rebuild it after changing
the source, and check it against JUnit 5, JUnit 4 and TestNG with:

```sh
python3 build.py --test
python3 build.py
```
