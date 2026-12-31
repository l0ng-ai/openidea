# Java build

The IDE's own build of Maven and Gradle modules (`ide_build::jbuild`). The jar holds two parts:

- `ai.openidea.javac.Server` (`src/`): a resident javac. OpenIDEA starts one per JDK (and
  `.mvn/jvm.config`) as `java -cp openidea-java-build.jar ai.openidea.javac.Server` and keeps it
  running between builds. It reads one JSON request per line on stdin and answers on stdout:

  | Request                                                                  | Meaning                                         |
  | ------------------------------------------------------------------------ | ----------------------------------------------- |
  | `{"id":1,"op":"compile","options":[…],"sources":[…],"encoding":"UTF-8"}` | Compile with javac (`ToolProvider`), in process |
  | `{"id":2,"op":"inspect","options":[…],"packages":[…],"libraries":[…]}`   | Fingerprint packages of the class path          |
  | `{"op":"cancel","id":1}`                                                 | Stop that compilation at javac's next phase     |
  | `{"op":"exit"}`                                                          | Finish the queued requests, then exit           |

  Replies carry the request's `id`: `diagnostic` (1-based line, 0-based UTF-16 column),
  `output` (a class file and the source it came from), `generated` (a source an annotation
  processor wrote, with the source of its originating element when there is one), `imports` (what
  a source imports), `lookups` (the packages javac listed on the class path), `output-text`,
  then `done`. `inspect` answers with `libraries`: a changed library recompiles a module only when
  a package its compilation listed now holds other classes (`Libraries.java`). Requests run in
  parallel, but only as many compilations as the heap holds (`HeapGate.java`). `ready` and `fatal` concern the server. On JDKs before 18, whose javac drops
  originating elements, the server wraps the annotation processors' `Filer` to find that source
  (`Origins.java`); Lombok's processors stay unwrapped, as Lombok before 1.18.2 generates
  nothing when its environment is not javac's own. `-Dopenidea.javac.recordOrigins=false` in `.mvn/jvm.config` turns that off;
  `=true` turns it on for a newer JDK.
  On Windows, javac 8 resolves the canonical path of each package it looks for in every class path
  folder, even where the package doesn't exist, and asks the system twice about every class of a package
  it lists; there the server lists the class path folders itself, reading each directory once per compilation
  (`PackageFolders.java`, `-Dopenidea.javac.packageFolders=false` turns it off).

- `ai.openidea.javac.maven.BuildModel` (`maven/`): a Maven core extension, loaded with
  `-Dmaven.ext.class.path`. `-Dopenidea.build.output=<dir>` marks the IDE's runs, which write
  to the projects' own output folders and resolve reactor projects to them. A project whose
  folders can't be shared gets `<dir>/<groupId>.<artifactId>/classes|test-classes`: another
  source set writes the same folder or one inside it, the folder holds the project or its
  sources, or the project has an Eclipse `.project` file (jdtls compiles such a project in
  place). With `-Dopenidea.build.model=<file>` it writes, after the build,
  each project's source roots, classpaths, resources and the configuration maven-compiler-plugin's
  mojos get (including the resolved `annotationProcessorPaths`), as JSON.
  Next to that file, `poms/<groupId>.<artifactId>.pom` holds each project's dependencies as the
  session resolved its model (profiles and properties applied). With
  `-Dopenidea.build.workspace=<file>` (one line per linked project of another reactor:
  `groupId:artifactId:version`, that POM, its classes and test classes folders, tab-separated),
  those projects resolve from that POM and their output folders instead of the local repository,
  so Maven mediates the classpath as it would in one reactor. The last column is empty when the
  IDE doesn't build the project's tests (their tests jar stays installed). A line without folders
  is a parent POM that Maven doesn't look for in the project, used only when Maven's local
  repository doesn't have it; its last column names the parent whose parent it is. A run that
  uses such a line leaves `<file>.used`. The reader is Maven's `ide` workspace reader (`LinkedWorkspace`), so
  Maven's own resolution (plugins that resolve dependencies, imported BOMs) sees the linked projects
  too.
  For delegated Maven launches, the IDE packages upstream reactors first. With
  `-Dopenidea.launch.record=<file>`, the extension records each packaged artifact's coordinates,
  extension, classifier and path. The consuming build and classpath probe read these files with
  `-Dopenidea.launch.artifacts=<file>`, so a custom final name or attached jar resolves without
  installing the project in the local repository.
  The reactor's own projects that aren't installed resolve to their output folders as well, for a
  goal that makes Maven resolve dependencies before the compile phase (the Apache parent POM's
  `maven-remote-resources-plugin:process`). The prepare run compiles nothing, so those folders are
  empty or old: they are used only when no goal of the run uses the classes
  (`BuildModel.resolvingProjects`). Otherwise the prepare run fails, and Maven builds the launch.
  It also fails when the IDE would leave the build to Maven anyway (`BuildModel.leavesToMaven`):
  `-Dopenidea.build.target=<kind>:<folder>` (`main`, `test`, `module` or `project`) says what is
  built, and `-Dopenidea.build.ignored=<goals>` which compile goals the user lets the IDE skip.
  `-Dopenidea.build.shadedJars=true` is for the builds Maven does itself. A module without sources
  whose jar holds relocated dependencies (`maven-shade-plugin`) has nothing in its output folder
  for the others, so it also runs `jar:jar` and `shade:shade`; nothing else runs `package`.

OpenIDEA runs `mvn process-resources org.apache.maven.plugins:maven-resources-plugin:testResources`
with the extension when the POMs, settings or generator inputs change, then compiles the launch's
modules with the server. Each module keeps its own resources plugin version. Aggregators without
a version reuse one from the reactor so the build can run without repository metadata.
Maven builds outside the IDE use the same folders. Each build of the IDE compares the classes and
copied resources with what it left there: what `mvn clean` removed or another build changed is
built again, identical files stay, and classes of sources that are gone are removed. Classes
other plugins put there (`dependency:unpack`) stay.
On incremental runs the extension sets the resources plugin's `overwrite` option unless the
project already sets it. This lets older plugins copy changes that keep or backdate a timestamp.

### Ignoring Maven goals during IDE compilation

When the project binds a goal to a compile phase and local runs can skip its output, add the
goal to the project's `.openidea/settings.toml`. For example, local runs may not need a release JAR.

```toml
[languages.java.maven]
delegateBuild = false
ignoredCompileGoals = ["org.apache.maven.plugins:maven-jar-plugin:jar"]
```

The list defaults to empty. Each entry matches all executions of exactly one `groupId:artifactId:goal`
in `compile`, `process-classes`, `test-compile` or `process-test-classes`. The IDE's javac build skips
those executions. Leave out goals whose output local runs require, including bytecode enhancement,
compilation of another language and source generation.

The IDE reads the list on every build, including builds that use a cached model. The project list
overrides the global list. Set `ignoredCompileGoals = []` to clear inherited entries. This applies
only to the IDE's Maven javac build. Dependency and resource preparation can still invoke Maven.

Gradle builds get the same model from an init script instead
(`crates/ide-build/src/jbuild/gradle-build.init.gradle`, task `openideaBuildModel`, with
`-Popenidea.build.output` and `-Popenidea.build.model`), when Settings › Gradle › Build and run
using is set to the IDE.

The jar is committed and embedded by `ide-sdk` (`java_build_jar`). It is built with `--release 8`
against Maven 3.9.11, whose files `build-dependencies.sha256` pins. Rebuild it after changing
the source:

```sh
JAVA_HOME=<JDK 11+> python3 build.py <apache-maven-3.9.11 folder>
```
