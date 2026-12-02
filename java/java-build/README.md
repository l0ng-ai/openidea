# Java build

The IDE's own build of Maven and Gradle modules (`ide_build::jbuild`). The jar holds two parts:

- `ai.openidea.javac.Server` (`src/`): a resident javac. OpenIDEA starts one per JDK (and
  `.mvn/jvm.config`) as `java -cp openidea-java-build.jar ai.openidea.javac.Server` and keeps it
  running between builds. It reads one JSON request per line on stdin and answers on stdout:

  | Request                                                                  | Meaning                                         |
  | ------------------------------------------------------------------------ | ----------------------------------------------- |
  | `{"id":1,"op":"compile","options":[…],"sources":[…],"encoding":"UTF-8"}` | Compile with javac (`ToolProvider`), in process |
  | `{"op":"cancel","id":1}`                                                 | Stop that compilation at javac's next phase     |
  | `{"op":"exit"}`                                                          | Finish the queued requests, then exit           |

  Replies carry the request's `id`: `diagnostic` (1-based line, 0-based UTF-16 column),
  `output` (a class file and the source it came from), `generated` (a source an annotation
  processor wrote), `output-text`, then `done`. `ready` and `fatal` concern the server.

- `ai.openidea.javac.maven.BuildModel` (`maven/`): a Maven core extension, loaded with
  `-Dmaven.ext.class.path`. With `-Dopenidea.build.output=<dir>` it redirects every project's
  output to `<dir>/<groupId>.<artifactId>/classes|test-classes`, and resolves reactor
  projects to those folders. With `-Dopenidea.build.model=<file>` it writes, after the build,
  each project's source roots, classpaths, resources and the configuration maven-compiler-plugin's
  mojos get (including the resolved `annotationProcessorPaths`), as JSON.

OpenIDEA runs `mvn process-resources resources:testResources` with the extension when the POMs,
settings or generator inputs change, then compiles the launch's modules with the server.

### 项目级 Maven 编译目标忽略配置

如果项目在编译阶段绑定了本地运行无需执行的插件目标（例如只生成发布 JAR），可在项目的
`.openidea/settings.toml` 中显式指定：

```toml
[languages.java.maven]
delegateBuild = false
ignoredCompileGoals = ["org.apache.maven.plugins:maven-jar-plugin:jar"]
```

列表默认为空。每项按 `groupId:artifactId:goal` 精确匹配，不支持通配符，匹配该目标的所有
execution；不会匹配同一插件的其他目标。仅对 Maven 的 `compile`、`process-classes`、
`test-compile`、`process-test-classes` 阶段中被识别为额外编译步骤的执行生效。
配置表示这些目标在 IDE 自带 javac 构建时可以跳过，并不会执行它们。只有确认本地运行不依赖
其输出时才添加；依赖字节码增强、其他语言编译或生成代码的项目应保留相应步骤的回退行为。

设置在每次构建检查时读取，已缓存的项目模型同样适用；清空列表即可恢复默认判断。
配置沿用现有设置层级，项目列表覆盖全局列表，项目可用 `ignoredCompileGoals = []` 清空继承项。
它不影响 Gradle、JDT LS/m2e 构建、显式 Maven 委托或终端 Maven 命令，也不跳过依赖解析、
编译器配置、注解处理器和测试源码生成等其他检查。准备依赖与资源仍可能运行 Maven。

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
