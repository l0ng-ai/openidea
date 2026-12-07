import sbt._, Keys._, sbt.plugins.JvmPlugin

// The report plugin OpenIDEA adds to a build's definition (from a temporary folder, through
// `--addPluginSbtFile`) while an sbt import runs. The task key lives in a package object so the
// command parser can resolve it; every project gets the task (allRequirements), and it prints one
// machine-readable line per evaluated project without compiling anything.
package object openidea {
  val openideaReport = taskKey[Unit]("report structure")
}

object OpenIdeaReport extends AutoPlugin {
  import openidea._
  override def trigger = allRequirements
  override def requires = JvmPlugin
  override def projectSettings = Seq(
    openideaReport := {
      def json(dirs: Seq[File]): String =
        dirs.map(d => "\"" + d.getAbsolutePath.replace("\\", "\\\\").replace("\"", "\\\"") + "\"").mkString("[", ",", "]")
      def quoted(path: String): String = "\"" + path.replace("\\", "\\\\") + "\""
      val id = thisProject.value.id
      val base = quoted(baseDirectory.value.getAbsolutePath)
      val mainSrc = json((Compile / unmanagedSourceDirectories).value)
      val testSrc = json((Test / unmanagedSourceDirectories).value)
      val mainRes = json((Compile / unmanagedResourceDirectories).value)
      val testRes = json((Test / unmanagedResourceDirectories).value)
      val tgt = quoted(target.value.getAbsolutePath)
      println(s"""@openidea-model\t{"id":"$id","base":$base,"mainSrc":$mainSrc,"testSrc":$testSrc,"mainRes":$mainRes,"testRes":$testRes,"target":$tgt}""")
    }
  )
}