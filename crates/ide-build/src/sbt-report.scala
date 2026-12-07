import sbt._, Keys._, sbt.plugins.JvmPlugin

// The report plugin OpenIDEA adds to a build's definition (from a temporary folder, through
// `--addPluginSbtFile`) while an sbt import runs. The keys live in a package object so the
// command parser can resolve them. Every project gets a line (allRequirements), and the
// build-level `openideaReport` prints the lines of all projects of the build, aggregated by the
// root or not (as IntelliJ's structure extractor does), without compiling anything.
package object openidea {
  val openideaReportLine = taskKey[String]("this project's structure line")
  val openideaReport = taskKey[Unit]("report the structure of every project of the build")
}

object OpenIdeaReport extends AutoPlugin {
  import openidea._
  override def trigger = allRequirements
  override def requires = JvmPlugin

  private def quoted(text: String): String = "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
  private def json(dirs: Seq[File]): String = dirs.map(d => quoted(d.getAbsolutePath)).mkString("[", ",", "]")

  override def projectSettings = Seq(
    openideaReportLine := {
      val id = quoted(thisProject.value.id)
      val base = quoted(baseDirectory.value.getAbsolutePath)
      val mainSrc = json((Compile / unmanagedSourceDirectories).value)
      val testSrc = json((Test / unmanagedSourceDirectories).value)
      val mainRes = json((Compile / unmanagedResourceDirectories).value)
      val testRes = json((Test / unmanagedResourceDirectories).value)
      val tgt = quoted(target.value.getAbsolutePath)
      s"""@openidea-model\t{"id":$id,"base":$base,"mainSrc":$mainSrc,"testSrc":$testSrc,"mainRes":$mainRes,"testRes":$testRes,"target":$tgt}"""
    }
  )

  // Defined once for the build, so `openideaReport` on the command line resolves here and runs once.
  override def buildSettings = Seq(
    openideaReport := openideaReportLine.all(ScopeFilter(inAnyProject)).value.foreach(println)
  )
}
