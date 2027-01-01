import sbt._, Keys._, sbt.plugins.JvmPlugin
import sbt.librarymanagement.{Configuration, ModuleID, UpdateReport}

// The report plugin OpenIDEA adds to a build's definition (from a temporary folder, through
// `--addPluginSbtFile`) while an sbt import runs. The keys live in a package object so the
// command parser can resolve them. Every project gets a structure line and a dependency line
// (allRequirements), and the build-level `openideaReport` prints the lines of all projects of
// the build, aggregated by the root or not (as IntelliJ's structure extractor does), without
// compiling anything. The structure line also lists the project's configurations and scoped testOnly tasks.
package object openidea {
  val openideaReportLine = taskKey[String]("this project's structure line")
  val openideaDepsLine = taskKey[String]("this project's dependency line")
  val openideaReport = taskKey[Unit]("report the structure and dependencies of every project of the build")
}

object OpenIdeaReport extends AutoPlugin {
  import openidea._
  override def trigger = allRequirements
  override def requires = JvmPlugin

  private def quoted(text: String): String = "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
  private def json(dirs: Seq[File]): String = dirs.map(d => quoted(d.getAbsolutePath)).mkString("[", ",", "]")

  // The configurations making up the compile and test classpaths; `scala-tool` (the compiler)
  // and the publishing ones are not project dependencies.
  private val ClasspathConfigs =
    Set("compile", "runtime", "test", "provided", "optional", "compile-internal", "runtime-internal", "test-internal")

  // One entry per module of the classpaths in resolution order: a module on more than one
  // configuration (scala-library is on all of them) is listed once.
  private def classpathModules(report: UpdateReport): Seq[ModuleID] = {
    val seen = scala.collection.mutable.LinkedHashSet[(String, String)]()
    val out = scala.collection.mutable.ListBuffer.empty[ModuleID]
    for (rc <- report.configurations if ClasspathConfigs.contains(rc.configuration.name); m <- rc.modules)
      if (seen.add((m.module.organization, m.module.name))) out += m.module
    out
  }

  // A configuration is a test one when it is `test` or extends one (an IntegrationTest
  // configuration usually extends `test`); sbt's configuration graph is acyclic.
  private def isTestConfig(config: Configuration): Boolean =
    config.name == "test" || config.extendsConfigs.exists(isTestConfig)

  override def projectSettings = Seq(
    // sbt evaluates a task's key references in the scope the task is defined in, and defines
    // these keys' defaults only for the compile, runtime and test scopes, so a custom
    // configuration's folders cannot be read from one project-scoped task. Instead the
    // configurations and their folders are evaluated per configuration scope directly — the
    // three `.all` calls share one cached scope list, so their results align positionally.
    // `?` degrades a scope without folders to empty ones, and a scope without a configuration
    // is skipped, instead of failing the whole report.
    openideaReportLine := {
      val id = quoted(thisProject.value.id)
      val org = quoted(organization.value)
      val ver = quoted(version.value)
      val base = quoted(baseDirectory.value.getAbsolutePath)
      val mainSrc = json((Compile / unmanagedSourceDirectories).value)
      val testSrc = json((Test / unmanagedSourceDirectories).value)
      val mainRes = json((Compile / unmanagedResourceDirectories).value)
      val testRes = json((Test / unmanagedResourceDirectories).value)
      val tgt = quoted(target.value.getAbsolutePath)
      val configurations = configuration.?.all(ScopeFilter(configurations = inAnyConfiguration)).value
      val configs = configurations
        .zip(unmanagedSourceDirectories.?.all(ScopeFilter(configurations = inAnyConfiguration)).value)
        .zip(unmanagedResourceDirectories.?.all(ScopeFilter(configurations = inAnyConfiguration)).value)
        .collect { case ((Some(config), src), res) =>
          (config.name, src.getOrElse(Nil), res.getOrElse(Nil), isTestConfig(config))
        }
        .sortBy(_._1)
        .map { case (name, src, res, test) =>
          s"""{"name":${quoted(name)},"src":${json(src)},"res":${json(res)},"test":$test}"""
        }
        .mkString("[", ",", "]")
      // A configuration extending Test can delegate testOnly to Test. Inspect the exact
      // scope without running the task, including tasks installed on non-Test configurations.
      val data = settingsData.value
      val projectRef = thisProjectRef.value
      val testTasks = configurations
        .flatten
        .filter { c =>
          val scope = Scope(Select(projectRef), Select(ConfigKey(c.name)), Zero, Zero)
          data.getDirect(scope, testOnly.key).isDefined
        }
        .map(c => s"${c.id}/testOnly")
        .distinct
        .sorted
        .map(quoted)
        .mkString("[", ",", "]")
      s"""@openidea-model\t{"id":$id,"org":$org,"version":$ver,"base":$base,"mainSrc":$mainSrc,"testSrc":$testSrc,"mainRes":$mainRes,"testRes":$testRes,"configs":$configs,"testTasks":$testTasks,"target":$tgt}"""
    },
    // The update report holds every configuration of the project, so one resolution answers for
    // the compile and the test classpath. A project whose dependencies do not resolve still
    // reports its structure: the failure degrades to no dependency entries.
    openideaDepsLine := {
      val id = quoted(thisProject.value.id)
      val deps = scala.util.Try(classpathModules((Runtime / update).value)).getOrElse(Nil)
      val coords = deps.map(m => s"""{"group":${quoted(m.organization)},"name":${quoted(m.name)},"version":${quoted(m.revision)}}""")
      s"""@openidea-deps\t{"id":$id,"dependencies":[${coords.mkString(",")}]}"""
    }
  )

  // Defined once for the build, so `openideaReport` on the command line resolves here and runs once.
  override def buildSettings = Seq(
    openideaReport := {
      openideaReportLine.all(ScopeFilter(inAnyProject)).value.foreach(println)
      openideaDepsLine.all(ScopeFilter(inAnyProject)).value.foreach(println)
    }
  )
}
