# Java without a build tool

A project with no Maven or Gradle: sources in `src` and `test`, libraries as jars in `lib`
(not committed). It has one test class each for JUnit 5, JUnit 4 and TestNG; the JUnit and TestNG
gutter icons and JUnit run configurations run them with OpenIDEA's runner.

Fill `lib` (the smoke test does the same) with:

```sh
for artifact in \
  org.junit.platform:junit-platform-console-standalone:1.11.4 \
  junit:junit:4.13.2 org.hamcrest:hamcrest-core:1.3 \
  org.testng:testng:7.5.1 com.beust:jcommander:1.78; do
  mvn -q dependency:copy -Dartifact="$artifact" -DoutputDirectory="$PWD/lib"
done
```

`CartTest.intentionallyFails` fails with the VM option `-DopenideaFail=true`.
