//! JetBrains run configuration import. The fixtures are synthetic: they follow the structure
//! PyCharm and WebStorm write (`.run/*.run.xml`, `.idea/workspace.xml`), with invented names and values.

use ide_run::import::{RunImport, RunImportSource, SkipReason, available, import};
use ide_run::{BeforeLaunchTask, BuildPolicy, RunConfig};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// IDEA joins `ENV_FILES` with `File.pathSeparator`.
const SEP: char = if cfg!(windows) { ';' } else { ':' };
const VENV_PYTHON: &str = if cfg!(windows) { ".venv/Scripts/python.exe" } else { ".venv/bin/python" };

fn env() -> BTreeMap<String, String> {
    BTreeMap::from([("HOME".into(), "/home/me".into()), ("USERPROFILE".into(), "/home/me".into())])
}

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn run_file(name: &str, body: &str) -> String {
    format!(
        "<component name=\"ProjectRunConfigurationManager\">\n  {}\n</component>\n",
        body.replace("name=\"NAME\"", &format!("name=\"{name}\""))
    )
}

fn workspace(configs: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<project version=\"4\">\n  <component name=\"ChangeListManager\" />\n  \
         <component name=\"RunManager\" selected=\"Python.App\">\n{configs}\n    <list>\n      <item itemvalue=\"Python.App\" />\n    \
         </list>\n  </component>\n</project>\n"
    )
}

fn import_from(root: &Path, existing: &[RunConfig]) -> RunImport {
    import(root, RunImportSource::Jetbrains, existing, &env()).unwrap()
}

fn get<'a>(r: &'a RunImport, name: &str) -> &'a RunConfig {
    &r.imported.iter().find(|c| c.config.name == name).unwrap_or_else(|| panic!("{name} not imported: {r:#?}")).config
}

fn ignored<'a>(r: &'a RunImport, name: &str) -> &'a [String] {
    &r.imported.iter().find(|c| c.config.name == name).unwrap().ignored
}

fn reason<'a>(r: &'a RunImport, name: &str) -> &'a SkipReason {
    &r.skipped.iter().find(|s| s.name == name).unwrap_or_else(|| panic!("{name} not skipped: {r:#?}")).reason
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|a| (*a).to_owned()).collect()
}

fn cwd(c: &RunConfig) -> Option<PathBuf> {
    c.cwd.as_ref().map(|p| p.as_ref().to_path_buf())
}

const DOCKERFILE: &str = r#"<configuration name="NAME" type="docker-deploy" factoryName="dockerfile" server-name="Remote Docker">
  <deployment type="dockerfile"><settings>
    <option name="imageTag" value="sample/app:latest" />
    <option name="containerName" value="sample-container" />
    <option name="sourceFilePath" value="$PROJECT_DIR$/docker files/Dockerfile" />
  </settings></deployment>
  <method v="2" />
</configuration>"#;

#[test]
fn imports_dockerfile_parameters_from_every_configuration_location() {
    for location in [".run/Docker.run.xml", ".idea/runConfigurations/Docker.xml", ".idea/workspace.xml"] {
        let dir = tempfile::tempdir().unwrap();
        let xml = if location.ends_with("workspace.xml") {
            workspace(&DOCKERFILE.replace("NAME", "Docker"))
        } else {
            run_file("Docker", DOCKERFILE)
        };
        write(dir.path(), location, &xml);
        let r = import_from(dir.path(), &[]);
        let c = get(&r, "Docker");
        assert_eq!(c.kind, "docker-dockerfile");
        assert_eq!(c.extras.params["dockerfile"], "docker files/Dockerfile");
        assert_eq!(c.extras.params["tag"], "sample/app:latest");
        assert_eq!(c.extras.params["containerName"], "sample-container");
        assert_eq!(c.extras.params["serverName"], "Remote Docker");
        assert_eq!(c.extras.params["runImage"], "true");
        assert!(c.extras.local);
        assert!(ignored(&r, "Docker").is_empty());
        let again = import_from(dir.path(), std::slice::from_ref(c));
        assert_eq!(reason(&again, "Docker"), &SkipReason::NameTaken);
    }
}

#[test]
fn dockerfile_import_reports_unmapped_settings_and_rejects_other_deployments() {
    let dir = tempfile::tempdir().unwrap();
    let extra = DOCKERFILE.replace("</settings>", r#"<option name="unknownOption" value="keep-me" /></settings>"#);
    let image = DOCKERFILE.replace("dockerfile", "image");
    let missing =
        DOCKERFILE.replace(r#"<option name="sourceFilePath" value="$PROJECT_DIR$/docker files/Dockerfile" />"#, "");
    write(dir.path(), ".run/Extra.run.xml", &run_file("Extra", &extra));
    write(dir.path(), ".run/Image.run.xml", &run_file("Image", &image));
    write(dir.path(), ".run/Missing.run.xml", &run_file("Missing", &missing));
    let r = import_from(dir.path(), &[]);
    assert_eq!(ignored(&r, "Extra"), ["unknownOption"]);
    assert!(matches!(reason(&r, "Image"), SkipReason::UnsupportedType { .. }));
    assert_eq!(reason(&r, "Missing"), &SkipReason::NothingToRun);
}

#[test]
fn discovers_nested_run_and_idea_run_configuration_subdirectories() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let build_only = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="dockerfile" folderName="东山" server-name="东山-Docker">
  <deployment type="dockerfile">
    <settings>
      <option name="imageTag" value="uav/uav-algorithm:2.5.9" />
      <option name="buildOnly" value="true" />
      <option name="containerName" value="" />
      <option name="sourceFilePath" value="ruoyi-modules/uav-algorithm/Dockerfile" />
    </settings>
  </deployment>
  <method v="2" />
</configuration>"#;
    write(
        root,
        ".run/dongshan/dongshan-build-uav-algorithm.run.xml",
        &run_file("dongshan-build-uav-algorithm", build_only),
    );
    write(root, ".idea/runConfigurations/team/nested/Docker.xml", &run_file("Nested Idea", DOCKERFILE));
    // Hidden subdirectories inside `.run` are skipped.
    write(root, ".run/.hidden/Skipped.run.xml", &run_file("Hidden", DOCKERFILE));

    assert_eq!(available(root), vec![RunImportSource::Jetbrains]);
    let r = import_from(root, &[]);
    assert_eq!(r.imported.len(), 2, "{r:#?}");

    let alg = get(&r, "dongshan-build-uav-algorithm");
    assert_eq!(alg.kind, "docker-dockerfile");
    assert_eq!(alg.extras.folder.as_deref(), Some("东山"));
    assert_eq!(alg.extras.params["dockerfile"], "ruoyi-modules/uav-algorithm/Dockerfile");
    assert_eq!(alg.extras.params["tag"], "uav/uav-algorithm:2.5.9");
    assert_eq!(alg.extras.params["runImage"], "false");
    assert_eq!(alg.extras.params["serverName"], "东山-Docker");
    assert!(!alg.extras.params.contains_key("containerName"));
    assert!(ignored(&r, "dongshan-build-uav-algorithm").is_empty());

    assert_eq!(get(&r, "Nested Idea").kind, "docker-dockerfile");
}

#[test]
fn imports_dockerfile_build_and_run_options_and_nested_project_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let full = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="dockerfile" server-name="Docker">
  <deployment type="dockerfile">
    <settings>
      <option name="imageTag" value="acme/app:dev" />
      <option name="containerName" value="acme-dev" />
      <option name="contextFolderPath" value="." />
      <option name="sourceFilePath" value="docker/Dockerfile" />
      <option name="buildCliOptions" value="--target debug --no-cache" />
      <option name="buildArgs">
        <list>
          <DockerEnvVarImpl>
            <option name="name" value="VERSION" />
            <option name="value" value="1.2.3" />
          </DockerEnvVarImpl>
          <DockerEnvVarImpl>
            <option name="name" value="CONN" />
            <option name="value" value="a=1;b=2" />
          </DockerEnvVarImpl>
        </list>
      </option>
      <option name="portBindings">
        <list>
          <DockerPortBindingImpl>
            <option name="hostIp" value="127.0.0.1" />
            <option name="hostPort" value="8080" />
            <option name="containerPort" value="80" />
          </DockerPortBindingImpl>
          <DockerPortBindingImpl>
            <option name="hostPort" value="25565" />
            <option name="containerPort" value="25565" />
            <option name="protocol" value="udp" />
          </DockerPortBindingImpl>
        </list>
      </option>
      <option name="volumeBindings">
        <list>
          <DockerVolumeBindingImpl>
            <option name="hostPath" value="$PROJECT_DIR$/data/" />
            <option name="containerPath" value="/app/data" />
            <option name="readOnly" value="true" />
          </DockerVolumeBindingImpl>
          <DockerVolumeBindingImpl>
            <option name="hostPath" value="app-cache" />
            <option name="containerPath" value="/cache" />
          </DockerVolumeBindingImpl>
        </list>
      </option>
      <option name="envVars">
        <list>
          <DockerEnvVarImpl>
            <option name="name" value="LOG_LEVEL" />
            <option name="value" value="debug" />
          </DockerEnvVarImpl>
          <DockerEnvVarImpl>
            <option name="name" value="EMPTY_VAL" />
            <option name="value" value="" />
          </DockerEnvVarImpl>
        </list>
      </option>
      <option name="entrypoint" value="/bin/sh" />
      <option name="commandLineOptions" value="--network host" />
      <option name="command" value="-c 'echo hi'" />
      <option name="showCommandPreview" value="true" />
    </settings>
  </deployment>
  <method v="2" />
</configuration>"#;
    write(&root, "svc/.run/docker/App.run.xml", &run_file("App", full));
    let r = import_from(&root, &[]);
    let c = get(&r, "App");
    assert_eq!(c.kind, "docker-dockerfile");
    assert_eq!(c.extras.params["dockerfile"], "svc/docker/Dockerfile");
    assert_eq!(c.extras.params["context"], "svc");
    assert_eq!(c.extras.params["tag"], "acme/app:dev");
    assert_eq!(c.extras.params["target"], "debug");
    assert_eq!(c.extras.params["buildArgs"], "VERSION=1.2.3");
    assert_eq!(c.extras.params["buildOptions"], "--no-cache --build-arg CONN=a=1;b=2");
    assert_eq!(c.extras.params["runImage"], "true");
    assert_eq!(c.extras.params["containerName"], "acme-dev");
    assert_eq!(c.extras.params["ports"], "127.0.0.1:8080:80, 25565:25565/udp");
    let data_dir = root.join("svc/data").to_string_lossy().replace('\\', "/");
    assert_eq!(c.extras.params["volumes"], format!("{data_dir}:/app/data:ro; app-cache:/cache"));
    assert_eq!(c.extras.params["containerEnv"], "LOG_LEVEL=debug; EMPTY_VAL=");
    assert_eq!(c.extras.params["runOptions"], "--network host --entrypoint /bin/sh");
    assert_eq!(c.extras.params["command"], "-c 'echo hi'");
    assert!(ignored(&r, "App").is_empty(), "{:?}", ignored(&r, "App"));
}

#[test]
fn imports_docker_image_and_docker_compose_configurations() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let image_xml = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="docker-image" server-name="Docker">
  <deployment type="docker-image">
    <settings>
      <option name="imageTag" value="postgres:16" />
      <option name="containerName" value="dev-db" />
      <option name="pullImage" value="ALWAYS" />
      <option name="portBindings">
        <list>
          <DockerPortBindingImpl>
            <option name="hostPort" value="5432" />
            <option name="containerPort" value="5432" />
          </DockerPortBindingImpl>
        </list>
      </option>
      <option name="envVars">
        <list>
          <DockerEnvVarImpl>
            <option name="name" value="POSTGRES_PASSWORD" />
            <option name="value" value="secret" />
          </DockerEnvVarImpl>
        </list>
      </option>
      <option name="commandLineOptions" value="--rm" />
      <option name="command" value="-c max_connections=200" />
    </settings>
  </deployment>
  <method v="2" />
</configuration>"#;
    let compose_xml = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="docker-compose.yml" server-name="Docker">
  <deployment type="docker-compose.yml">
    <settings>
      <option name="composeProjectName" value="acme-dev" />
      <option name="sourceFilePath" value="docker-compose.yml" />
      <option name="secondarySourceFiles">
        <list>
          <option value="docker-compose.override.yml" />
        </list>
      </option>
      <option name="services">
        <list>
          <option value="postgres" />
          <option value="redis" />
        </list>
      </option>
      <option name="envFilePath" value="$PROJECT_DIR$/.env" />
      <option name="envFilePaths">
        <list>
          <option value="$PROJECT_DIR$/.env" />
          <option value=".env.local" />
        </list>
      </option>
      <option name="envVars">
        <list>
          <DockerEnvVarImpl>
            <option name="name" value="COMPOSE_PROFILES" />
            <option name="value" value="dev" />
          </DockerEnvVarImpl>
        </list>
      </option>
      <option name="commandLineOptions" value="--build --quiet-pull" />
      <option name="upForceRecreate" value="true" />
      <option name="upRemoveOrphans" value="true" />
      <option name="upDetach" value="false" />
    </settings>
  </deployment>
  <method v="2" />
</configuration>"#;
    write(&root, ".run/docker/Postgres.run.xml", &run_file("Postgres", image_xml));
    write(&root, ".run/docker/Stack.run.xml", &run_file("Stack", compose_xml));
    let r = import_from(&root, &[]);

    let img = get(&r, "Postgres");
    assert_eq!(img.kind, "docker-image");
    assert_eq!(img.extras.params["image"], "postgres:16");
    assert_eq!(img.extras.params["containerName"], "dev-db");
    assert_eq!(img.extras.params["pull"], "true");
    assert_eq!(img.extras.params["ports"], "5432:5432");
    assert_eq!(img.extras.params["containerEnv"], "POSTGRES_PASSWORD=secret");
    assert_eq!(img.extras.params["runOptions"], "--rm");
    assert_eq!(img.extras.params["command"], "-c max_connections=200");
    assert_eq!(img.extras.params["serverName"], "Docker");
    assert!(img.extras.local);
    assert!(ignored(&r, "Postgres").is_empty());

    let cmp = get(&r, "Stack");
    assert_eq!(cmp.kind, "docker-compose");
    assert_eq!(cmp.extras.params["project"], "acme-dev");
    assert_eq!(cmp.extras.params["files"], "docker-compose.yml; docker-compose.override.yml");
    assert_eq!(cmp.extras.params["services"], "postgres redis");
    assert_eq!(cmp.extras.params["build"], "true");
    assert_eq!(cmp.extras.params["detach"], "false");
    assert_eq!(cmp.extras.params["upOptions"], "--quiet-pull --force-recreate --remove-orphans");
    assert_eq!(cmp.extras.params["serverName"], "Docker");
    assert_eq!(cmp.env, BTreeMap::from([("COMPOSE_PROFILES".into(), "dev".into())]));
    assert_eq!(cmp.extras.params["envFiles"], ".env; .env.local");
    assert!(cmp.extras.env_files.is_empty());
    assert!(cmp.extras.local);
    assert!(ignored(&r, "Stack").is_empty());
}

#[test]
fn docker_import_handles_single_quoted_cli_options_cross_platform_paths_pull_never_and_whitespace() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let df_xml = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="dockerfile" server-name="Docker">
  <deployment type="dockerfile">
    <settings>
      <option name="sourceFilePath" value="..\shared\Dockerfile" />
      <option name="buildCliOptions" value="--label 'org.opencontainers.image.title=My App' --build-arg FMT=$A$B" />
      <option name="buildArgs">
        <list>
          <DockerEnvVarImpl>
            <option name="name" value="SEP" />
            <option name="value" value=", " />
          </DockerEnvVarImpl>
        </list>
      </option>
      <option name="volumeBindings">
        <list>
          <DockerVolumeBindingImpl>
            <option name="hostPath" value="/etc/localtime" />
            <option name="containerPath" value="/etc/localtime" />
            <option name="readOnly" value="true" />
          </DockerVolumeBindingImpl>
          <DockerVolumeBindingImpl>
            <option name="hostPath" value="C:\data\models" />
            <option name="containerPath" value="/models" />
          </DockerVolumeBindingImpl>
          <DockerVolumeBindingImpl>
            <option name="hostPath" value="" />
            <option name="containerPath" value="/anon" />
            <option name="readOnly" value="true" />
          </DockerVolumeBindingImpl>
        </list>
      </option>
      <option name="envVars">
        <list>
          <DockerEnvVarImpl>
            <option name="name" value="INDENT" />
            <option name="value" value="  " />
          </DockerEnvVarImpl>
        </list>
      </option>
      <option name="commandLineOptions" value="--label 'hello world'" />
      <option name="command" value="sh -c 'echo $HOST$PORT'" />
    </settings>
  </deployment>
</configuration>"#;
    let img_never = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="docker-image" server-name="Docker">
  <deployment type="docker-image">
    <settings>
      <option name="imageTag" value="local/app:1" />
      <option name="pullImage" value="NEVER" />
    </settings>
  </deployment>
</configuration>"#;
    write(&root, "svc/.run/Quoting.run.xml", &run_file("Quoting", df_xml));
    write(&root, "svc/.run/Offline.run.xml", &run_file("Offline", img_never));

    let r = import_from(&root, &[]);
    let q = get(&r, "Quoting");
    assert_eq!(q.extras.params["dockerfile"], "shared/Dockerfile");
    assert_eq!(
        q.extras.params["buildOptions"],
        "--label 'org.opencontainers.image.title=My App' --build-arg 'FMT=$A$B' --build-arg 'SEP=, '"
    );
    assert!(!q.extras.params.contains_key("buildArgs"));
    assert_eq!(q.extras.params["volumes"], "/etc/localtime:/etc/localtime:ro; C:/data/models:/models; /anon");
    assert!(!q.extras.params.contains_key("containerEnv"));
    assert_eq!(q.extras.params["runOptions"], "--label 'hello world' -e 'INDENT=  '");
    assert_eq!(q.extras.params["command"], "sh -c 'echo $HOST$PORT'");
    assert!(ignored(&r, "Quoting").is_empty());

    let off = get(&r, "Offline");
    assert_eq!(off.extras.params["runOptions"], "--pull never");
    assert!(!off.extras.params.contains_key("pull"));
    assert!(ignored(&r, "Offline").is_empty());

    // Explicit CLI flags override conflicting XML checkboxes (no duplicate `--pull` or `--build` + `--no-build`).
    let conflict_img = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="docker-image" server-name="Docker">
  <deployment type="docker-image">
    <settings>
      <option name="imageTag" value="postgres:16" />
      <option name="pullImage" value="ALWAYS" />
      <option name="commandLineOptions" value="--pull never" />
    </settings>
  </deployment>
</configuration>"#;
    let conflict_compose_build = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="docker-compose.yml" server-name="Docker">
  <deployment type="docker-compose.yml">
    <settings>
      <option name="sourceFilePath" value="docker-compose.yml" />
      <option name="upNoBuild" value="true" />
      <option name="commandLineOptions" value="--build" />
    </settings>
  </deployment>
</configuration>"#;
    let conflict_compose_nobuild = r#"<configuration default="false" name="NAME" type="docker-deploy" factoryName="docker-compose.yml" server-name="Docker">
  <deployment type="docker-compose.yml">
    <settings>
      <option name="sourceFilePath" value="docker-compose.yml" />
      <option name="upForceBuild" value="true" />
      <option name="commandLineOptions" value="--no-build" />
    </settings>
  </deployment>
</configuration>"#;
    write(&root, ".run/ConflictImg.run.xml", &run_file("ConflictImg", conflict_img));
    write(&root, ".run/ConflictBuild.run.xml", &run_file("ConflictBuild", conflict_compose_build));
    write(&root, ".run/ConflictNoBuild.run.xml", &run_file("ConflictNoBuild", conflict_compose_nobuild));
    let r2 = import_from(&root, &[]);
    let ci = get(&r2, "ConflictImg");
    assert!(!ci.extras.params.contains_key("pull"));
    assert_eq!(ci.extras.params["runOptions"], "--pull never");
    let cb = get(&r2, "ConflictBuild");
    assert_eq!(cb.extras.params.get("build").map(String::as_str), Some("true"));
    assert!(!cb.extras.params.contains_key("upOptions"));
    let cnb = get(&r2, "ConflictNoBuild");
    assert!(!cnb.extras.params.contains_key("build"));
    assert_eq!(cnb.extras.params["upOptions"], "--no-build");
}

// JarApplicationConfiguration.writeExternal serializes its bean as options and its environment as envs:
// https://github.com/JetBrains/intellij-community/blob/master/java/execution/impl/src/com/intellij/execution/jar/JarApplicationConfiguration.java
const JAR: &str = r#"<configuration default="false" name="NAME" type="JarApplication">
    <option name="JAR_PATH" value="$PROJECT_DIR$/dist/server app.jar" />
    <option name="VM_PARAMETERS" value="-Xmx1g -Dname=&quot;My Server&quot;" />
    <option name="PROGRAM_PARAMETERS" value="--config &quot;$PROJECT_DIR$/server config.yml&quot; &quot;&quot;" />
    <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/server" />
    <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
    <option name="ALTERNATIVE_JRE_PATH" value="$PROJECT_DIR$/jdk" />
    <option name="PASS_PARENT_ENVS" value="false" />
    <envs><env name="MODE" value="production" /></envs>
    <method v="2" />
  </configuration>"#;

#[test]
fn jar_applications_from_every_configuration_location() {
    for location in [".run/Server.run.xml", ".idea/runConfigurations/Server.xml", ".idea/workspace.xml"] {
        let dir = tempfile::tempdir().unwrap();
        let xml = if location.ends_with("workspace.xml") {
            workspace(&JAR.replace("NAME", "Server"))
        } else {
            run_file("Server", JAR)
        };
        write(dir.path(), location, &xml);
        let r = import_from(dir.path(), &[]);
        let jar = get(&r, "Server");
        let root = dir.path().to_string_lossy().replace('\\', "/");
        assert_eq!(jar.kind, "jar-application");
        let java = if cfg!(windows) { "java.exe" } else { "java" };
        assert_eq!(jar.command, format!("{root}/jdk/bin/{java}"));
        assert_eq!(
            jar.args,
            s(&[
                "-Xmx1g",
                "-Dname=My Server",
                "-jar",
                "../dist/server app.jar",
                "--config",
                &format!("{}/server config.yml", dir.path().to_string_lossy()),
                ""
            ])
        );
        assert_eq!(cwd(jar), Some(PathBuf::from("server")));
        assert_eq!(jar.debug_adapter.as_deref(), Some("java-debug"));
        assert_eq!(jar.env["MODE"], "production");
        assert!(!jar.extras.include_system_env);
        assert_eq!(jar.extras.params["jarPath"], "../dist/server app.jar");
        assert_eq!(jar.extras.params["jre"], format!("{root}/jdk"));
        assert!(ignored(&r, "Server").is_empty());
    }
}

#[test]
fn jar_application_defaults_and_invalid_targets() {
    let dir = tempfile::tempdir().unwrap();
    for (name, xml) in [
        ("Default", JAR.replace("value=\"true\"", "value=\"false\"")),
        ("Named", JAR.replace("$PROJECT_DIR$/jdk", "temurin-21")),
        ("NoJar", JAR.replace("$PROJECT_DIR$/dist/server app.jar", "")),
        ("UnknownMacro", JAR.replace("$PROJECT_DIR$/dist", "$JAR_HOME$")),
    ] {
        write(dir.path(), &format!(".run/{name}.run.xml"), &run_file(name, &xml));
    }
    let r = import_from(dir.path(), &[]);
    assert_eq!(get(&r, "Default").command, "java");
    assert!(!get(&r, "Default").extras.params.contains_key("jre"));
    assert_eq!(get(&r, "Named").command, "java");
    assert_eq!(ignored(&r, "Named"), ["JRE temurin-21"]);
    assert_eq!(reason(&r, "NoJar"), &SkipReason::NothingToRun);
    assert_eq!(reason(&r, "UnknownMacro"), &SkipReason::PathVariable { variable: "$JAR_HOME$".into() });
}

/// A Django project in `src/` with a root virtualenv.
fn django_project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "src/manage.py", "");
    write(dir.path(), VENV_PYTHON, "");
    dir
}

const PY_COMMON: &str = r#"<module name="shop" />
    <option name="ENV_FILES" value="" />
    <option name="INTERPRETER_OPTIONS" value="" />
    <option name="PARENT_ENVS" value="true" />
    <option name="SDK_HOME" value="" />
    <option name="IS_MODULE_SDK" value="true" />
    <option name="ADD_CONTENT_ROOTS" value="true" />
    <option name="ADD_SOURCE_ROOTS" value="true" />"#;

#[test]
fn django_server_and_tests_from_shared_run_files() {
    let dir = django_project();
    write(
        dir.path(),
        ".run/Server.run.xml",
        &run_file(
            "Server",
            &format!(
                r#"<configuration default="false" name="NAME" type="Python.DjangoServer" factoryName="Django server">
    {PY_COMMON}
    <envs>
      <env name="PYTHONUNBUFFERED" value="1" />
      <env name="DJANGO_SETTINGS_MODULE" value="shop.settings.dev" />
    </envs>
    <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/src" />
    <option name="launchJavascriptDebuger" value="false" />
    <option name="port" value="8001" />
    <option name="host" value="0.0.0.0" />
    <option name="additionalOptions" value="--insecure" />
    <option name="browserUrl" value="" />
    <option name="runTestServer" value="false" />
    <option name="runNoReload" value="true" />
    <option name="useCustomRunCommand" value="true" />
    <option name="customRunCommand" value="runserver_plus" />
    <method v="2" />
  </configuration>"#
            ),
        ),
    );
    write(
        dir.path(),
        ".run/Tests.run.xml",
        &run_file(
            "Tests",
            &format!(
                r#"<configuration default="false" name="NAME" type="DjangoTestsConfigurationType">
    {PY_COMMON}
    <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/src" />
    <EXTENSION ID="PythonCoverageRunConfigurationExtension" runner="coverage.py" />
    <option name="TARGET" value="orders.tests catalog" />
    <option name="SETTINGS_FILE" value="$PROJECT_DIR$/src/shop/settings/test.py" />
    <option name="CUSTOM_SETTINGS" value="true" />
    <option name="USE_OPTIONS" value="false" />
    <option name="OPTIONS" value="--keepdb" />
    <method v="2" />
  </configuration>"#
            ),
        ),
    );
    let r = import_from(dir.path(), &[]);
    assert!(r.skipped.is_empty(), "{r:#?}");
    assert_eq!(r.file, ".run, .idea");

    let server = get(&r, "Server");
    assert_eq!(server.kind, "python");
    assert_eq!(server.command, format!("../{VENV_PYTHON}"));
    assert_eq!(server.args, s(&["manage.py", "runserver_plus", "0.0.0.0:8001", "--noreload", "--insecure"]));
    assert_eq!(cwd(server), Some(PathBuf::from("src")));
    assert_eq!(server.env["DJANGO_SETTINGS_MODULE"], "shop.settings.dev");
    assert_eq!(server.debug_adapter.as_deref(), Some("debugpy"));
    assert!(server.extras.include_system_env && !server.extras.local);

    let tests = get(&r, "Tests");
    assert_eq!(tests.kind, "django-test");
    assert!(tests.is_test);
    // OPTIONS count only with USE_OPTIONS, as in PyCharm; the settings file becomes its module.
    assert_eq!(tests.args, s(&["manage.py", "test", "orders.tests", "catalog", "--settings", "shop.settings.test"]));
}

#[test]
fn plain_django_server_configuration_is_a_django_configuration() {
    let dir = django_project();
    write(
        dir.path(),
        ".run/Server.run.xml",
        &run_file(
            "Server",
            &format!(
                r#"<configuration default="false" name="NAME" type="Python.DjangoServer" factoryName="Django server">
    {PY_COMMON}
    <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/src" />
    <option name="port" value="8001" />
    <option name="host" value="0.0.0.0" />
    <option name="additionalOptions" value="--insecure" />
    <option name="runNoReload" value="true" />
    <option name="useCustomRunCommand" value="false" />
    <method v="2" />
  </configuration>"#
            ),
        ),
    );
    let r = import_from(dir.path(), &[]);
    assert!(r.skipped.is_empty(), "{r:#?}");
    let server = get(&r, "Server");
    assert_eq!(server.kind, "django");
    assert!(!server.is_test);
    assert_eq!(server.command, format!("../{VENV_PYTHON}"));
    assert_eq!(server.args, s(&["manage.py", "runserver", "0.0.0.0:8001", "--noreload", "--insecure"]));
    assert_eq!(cwd(server), Some(PathBuf::from("src")));
}

#[test]
fn workspace_run_manager_skips_templates_and_imports_temporary_configurations() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "web/package.json", r#"{ "name": "web", "scripts": { "dev": "vite", "test": "vitest" } }"#);
    write(dir.path(), "web/pnpm-lock.yaml", "");
    write(dir.path(), "tests/__init__.py", "");
    write(dir.path(), "tests/test_money.py", "");
    write(
        dir.path(),
        ".idea/workspace.xml",
        &workspace(&format!(
            r#"    <configuration default="true" type="PythonConfigurationType" factoryName="Python">
      {PY_COMMON}
      <option name="SCRIPT_NAME" value="" />
      <method v="2" />
    </configuration>
    <configuration name="build" type="js.build_tools.npm" temporary="true" nameIsGenerated="true">
      <package-json value="$PROJECT_DIR$/web/package.json" />
      <command value="run" />
      <scripts><script value="build" /></scripts>
      <node-interpreter value="project" />
      <envs />
      <method v="2" />
    </configuration>
    <configuration name="App" type="PythonConfigurationType" factoryName="Python" folderName="Tools" singleton="false">
      <module name="shop" />
      <option name="ENV_FILES" value="$PROJECT_DIR$/.env{SEP}$PROJECT_DIR$/.env.local" />
      <option name="INTERPRETER_OPTIONS" value="-X dev" />
      <option name="PARENT_ENVS" value="false" />
      <envs><env name="LOG_LEVEL" value="debug" /></envs>
      <option name="SDK_HOME" value="$USER_HOME$/.virtualenvs/shop/bin/python" />
      <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$" />
      <option name="IS_MODULE_SDK" value="false" />
      <option name="RUN_TOOL" value="" />
      <option name="SCRIPT_NAME" value="shop.tools.sync" />
      <option name="PARAMETERS" value="--since 2024-01-01 --out $PROJECT_DIR$/out" />
      <option name="SHOW_COMMAND_LINE" value="false" />
      <option name="EMULATE_TERMINAL" value="true" />
      <option name="MODULE_MODE" value="true" />
      <option name="REDIRECT_INPUT" value="false" />
      <option name="INPUT_FILE" value="" />
      <method v="2">
        <option name="RunConfigurationTask" enabled="true" run_configuration_name="Migrate" run_configuration_type="PythonConfigurationType" />
      </method>
    </configuration>
    <configuration name="Unit" type="tests" factoryName="py.test">
      {PY_COMMON}
      <option name="WORKING_DIRECTORY" value="" />
      <option name="_new_keywords" value="&quot;not slow&quot;" />
      <option name="_new_parameters" value="&quot;&quot;" />
      <option name="_new_additionalArguments" value="&quot;-x --tb=short&quot;" />
      <option name="_new_target" value="&quot;$PROJECT_DIR$/tests/test_orders.py&quot;" />
      <option name="_new_targetType" value="&quot;PATH&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="Case" type="tests" factoryName="py.test">
      {PY_COMMON}
      <option name="_new_parameters" value="&quot;eur-2&quot;" />
      <option name="_new_target" value="&quot;tests.test_money.test_round&quot;" />
      <option name="_new_targetType" value="&quot;PYTHON&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="Path params" type="tests" factoryName="py.test">
      {PY_COMMON}
      <option name="_new_keywords" value="&quot;'slow or fast'&quot;" />
      <option name="_new_parameters" value="&quot;eur-2&quot;" />
      <option name="_new_target" value="&quot;$PROJECT_DIR$/tests/test_money.py&quot;" />
      <option name="_new_targetType" value="&quot;PATH&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="Custom" type="tests" factoryName="py.test">
      {PY_COMMON}
      <option name="_new_keywords" value="&quot;slow&quot;" />
      <option name="_new_additionalArguments" value="&quot;tests/a.py --maxfail=2&quot;" />
      <option name="_new_target" value="&quot;&quot;" />
      <option name="_new_targetType" value="&quot;CUSTOM&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="Unittests in tests" type="tests" factoryName="Unittests">
      {PY_COMMON}
      <option name="_new_pattern" value="&quot;check_*.py&quot;" />
      <option name="_new_target" value="&quot;$PROJECT_DIR$/tests&quot;" />
      <option name="_new_targetType" value="&quot;PATH&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="Doctests" type="tests" factoryName="Doctests">
      {PY_COMMON}
      <option name="_new_additionalArguments" value="&quot;-o ELLIPSIS&quot;" />
      <option name="_new_target" value="&quot;$PROJECT_DIR$/shop/money.py&quot;" />
      <option name="_new_targetType" value="&quot;PATH&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="Unittest case" type="tests" factoryName="Unittests">
      {PY_COMMON}
      <option name="_new_additionalArguments" value="&quot;-f&quot;" />
      <option name="_new_target" value="&quot;tests.test_money.RoundTests&quot;" />
      <option name="_new_targetType" value="&quot;PYTHON&quot;" />
      <method v="2" />
    </configuration>
    <configuration name="dev" type="js.build_tools.npm">
      <package-json value="$PROJECT_DIR$/web/package.json" />
      <command value="run" />
      <scripts><script value="dev" /><script value="test" /></scripts>
      <arguments value="--host 0.0.0.0" />
      <node-interpreter value="/opt/node22/bin/node" />
      <envs><env name="VITE_API" value="http://localhost:8000" /></envs>
      <method v="2" />
    </configuration>
    <configuration name="Main" type="JUnit" factoryName="JUnit">
      <option name="MAIN_CLASS_NAME" value="shop.MainTest" />
      <method v="2" />
    </configuration>"#
        )),
    );
    let r = import_from(dir.path(), &[]);
    let names: Vec<&str> = r.imported.iter().map(|c| c.config.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "build",
            "App",
            "Unit",
            "Case",
            "Path params",
            "Custom",
            "Unittests in tests",
            "Doctests",
            "Unittest case",
            "dev",
            "Main"
        ]
    );

    // The temporary `build` IDEA wrote is imported now, with its package dir.
    let build = get(&r, "build");
    assert_eq!((build.kind.as_str(), build.command.as_str()), ("npm", "pnpm"));
    assert_eq!(build.args, s(&["run", "build"]));
    assert_eq!(cwd(build), Some(PathBuf::from("web")));

    let app = get(&r, "App");
    // `$USER_HOME$` is this machine's: the configuration goes to run.local.toml.
    assert!(app.extras.local);
    assert_eq!(app.command, "/home/me/.virtualenvs/shop/bin/python");
    assert_eq!(app.args, s(&["-X", "dev", "-m", "shop.tools.sync", "--since", "2024-01-01", "--out", "out"]));
    assert_eq!(app.extras.env_files, s(&[".env", ".env.local"]));
    assert!(!app.extras.include_system_env && app.extras.emulate_terminal && app.allow_parallel);
    assert_eq!(app.extras.folder.as_deref(), Some("Tools"));
    // "Migrate" isn't among the configurations.
    assert_eq!(ignored(&r, "App"), ["before launch ('Migrate')"]);

    let unit = get(&r, "Unit");
    assert_eq!(unit.kind, "pytest");
    assert!(unit.is_test);
    let py = if cfg!(windows) { "python" } else { "python3" };
    assert_eq!(unit.command, py);
    assert_eq!(unit.args, s(&["-m", "pytest", "tests/test_orders.py", "-k", "not slow", "-x", "--tb=short"]));
    // intellij-community PyTest.kt: parameters follow only a Python target; keywords lose their
    // quotes and are left out for a custom target; additional arguments split like a command line.
    assert_eq!(get(&r, "Case").args, s(&["-m", "pytest", "tests/test_money.py::test_round[eur-2]"]));
    assert_eq!(get(&r, "Path params").args, s(&["-m", "pytest", "tests/test_money.py", "-k", "slow or fast"]));
    assert_eq!(get(&r, "Custom").args, s(&["-m", "pytest", "tests/a.py", "--maxfail=2"]));

    let unittests = get(&r, "Unittests in tests");
    assert_eq!(unittests.kind, "unittest");
    assert!(unittests.is_test);
    assert_eq!(unittests.args, s(&["-m", "unittest", "discover", "-s", "tests", "-p", "check_*.py"]));
    assert_eq!(get(&r, "Unittest case").args, s(&["-m", "unittest", "tests.test_money.RoundTests", "-f"]));
    let doctests = get(&r, "Doctests");
    assert_eq!(doctests.kind, "doctest");
    assert_eq!(doctests.args, s(&["-m", "doctest", "-o", "ELLIPSIS", "shop/money.py"]));

    let main = get(&r, "Main");
    assert_eq!((main.kind.as_str(), main.is_test), ("junit", true));
    assert_eq!(main.extras.params["testKind"], "class");
    assert_eq!(main.extras.params["className"], "shop.MainTest");
    assert_eq!(main.extras.params["module"], ".");

    let dev = get(&r, "dev");
    assert_eq!((dev.kind.as_str(), dev.command.as_str()), ("npm", "pnpm"));
    assert_eq!(dev.args, s(&["run", "dev", "--host", "0.0.0.0"]));
    assert_eq!(cwd(dev), Some(PathBuf::from("web")));
    assert_eq!(dev.env["VITE_API"], "http://localhost:8000");
    // The configuration's Node interpreter goes to the npm form, with the fields it shows.
    let params: Vec<(&str, &str)> = dev.extras.params.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    assert_eq!(
        params,
        [
            ("arguments", "--host 0.0.0.0"),
            ("command", "run"),
            ("nodeInterpreter", "/opt/node22/bin/node"),
            ("packageDir", "web"),
            ("packageManager", "pnpm"),
            ("script", "dev"),
        ]
    );
    assert_eq!(ignored(&r, "dev"), ["scripts"]);
    // Only the template is absent: it is not skipped, just filtered out before parsing.
    assert!(r.skipped.is_empty());
}

#[test]
fn javascript_tests_node_shell_and_compounds() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        ".idea/workspace.xml",
        &workspace(
            r#"    <configuration name="cart total" type="JavaScriptTestRunnerVitest">
      <node-interpreter value="project" />
      <vitest-package value="$PROJECT_DIR$/web/node_modules/vitest" />
      <working-dir value="$PROJECT_DIR$/web" />
      <vitest-options value="--reporter verbose" />
      <envs />
      <scope-kind value="TEST" />
      <test-file value="$PROJECT_DIR$/web/src/cart.test.ts" />
      <test-names>
        <test-name value="cart" />
        <test-name value="total (with tax)" />
      </test-names>
      <method v="2" />
    </configuration>
    <configuration name="api tests" type="JavaScriptTestRunnerJest">
      <node-interpreter value="project" />
      <jest-package value="$PROJECT_DIR$/node_modules/jest" />
      <working-dir value="$PROJECT_DIR$" />
      <jest-options value="--runInBand" />
      <config-file value="$PROJECT_DIR$/jest.config.js" />
      <envs><env name="NODE_ENV" value="test" /></envs>
      <scope-kind value="DIRECTORY" />
      <test-directory value="$PROJECT_DIR$/api/__tests__" />
      <method v="2" />
    </configuration>
    <configuration name="server.js" type="NodeJSConfigurationType" path-to-js-file="server/index.js" working-dir="$PROJECT_DIR$" node-parameters="--enable-source-maps" application-parameters="--port 3000">
      <envs><env name="PORT" value="3000" /></envs>
      <method v="2" />
    </configuration>
    <configuration name="seed" type="ShConfigurationType">
      <option name="SCRIPT_TEXT" value="" />
      <option name="INDEPENDENT_SCRIPT_PATH" value="true" />
      <option name="SCRIPT_PATH" value="$PROJECT_DIR$/scripts/seed.sh" />
      <option name="SCRIPT_OPTIONS" value="--small" />
      <option name="INDEPENDENT_SCRIPT_WORKING_DIRECTORY" value="true" />
      <option name="SCRIPT_WORKING_DIRECTORY" value="$PROJECT_DIR$" />
      <option name="INDEPENDENT_INTERPRETER_PATH" value="true" />
      <option name="INTERPRETER_PATH" value="/bin/bash" />
      <option name="INTERPRETER_OPTIONS" value="-e" />
      <option name="EXECUTE_IN_TERMINAL" value="true" />
      <option name="EXECUTE_SCRIPT_FILE" value="true" />
      <envs />
      <method v="2" />
    </configuration>
    <configuration name="clean" type="ShConfigurationType">
      <option name="SCRIPT_TEXT" value="cd $PROJECT_DIR$/web &amp;&amp; npm run dev &amp;&amp; echo $HOME$PATH $1 $HOME" />
      <option name="EXECUTE_IN_TERMINAL" value="false" />
      <option name="EXECUTE_SCRIPT_FILE" value="false" />
      <envs />
      <method v="2" />
    </configuration>
    <configuration name="Stack" type="CompoundRunConfigurationType">
      <toRun name="server.js" type="NodeJSConfigurationType" />
      <toRun name="seed" type="ShConfigurationType" />
      <method v="2" />
    </configuration>
    <configuration name="Broken" type="CompoundRunConfigurationType">
      <toRun name="Gone" type="NodeJSConfigurationType" />
      <method v="2" />
    </configuration>"#,
        ),
    );
    let r = import_from(dir.path(), &[]);

    let vitest = get(&r, "cart total");
    assert_eq!((vitest.kind.as_str(), vitest.command.as_str()), ("node", "npx"));
    assert_eq!(
        vitest.args,
        s(&["vitest", "run", "--reporter", "verbose", "src/cart.test.ts", "-t", r"^cart (?:> )?total \(with tax\)$"])
    );
    assert_eq!(cwd(vitest), Some(PathBuf::from("web")));
    assert!(vitest.is_test);

    let jest = get(&r, "api tests");
    assert_eq!(jest.args, s(&["jest", "--config", "jest.config.js", "--runInBand", "api/__tests__"]));
    assert_eq!(jest.env["NODE_ENV"], "test");

    let node = get(&r, "server.js");
    assert_eq!((node.kind.as_str(), node.command.as_str()), ("node", "node"));
    assert_eq!(node.args, s(&["--enable-source-maps", "server/index.js", "--port", "3000"]));
    assert_eq!(node.debug_adapter.as_deref(), Some("js-debug"));

    let seed = get(&r, "seed");
    assert_eq!((seed.kind.as_str(), seed.command.as_str()), ("shell", "/bin/bash"));
    assert_eq!(seed.args, s(&["-e", "scripts/seed.sh", "--small"]));
    assert_eq!(seed.extras.params["mode"], "file");
    assert_eq!(seed.extras.params["path"], "scripts/seed.sh");
    assert!(seed.extras.emulate_terminal);

    // Script text is the shell's own: `$HOME$` there is not a macro.
    let clean = get(&r, "clean");
    // IDEA writes `$PROJECT_DIR$` into script text too; the shell's own `$HOME`, `$1`, `$HOME$PATH` stay.
    let root = dir.path().to_string_lossy();
    let line = format!("cd {root}/web && npm run dev && echo $HOME$PATH $1 $HOME");
    assert_eq!(clean.command, line);
    assert_eq!(clean.extras.params["script"], line);
    assert_eq!(clean.extras.params["mode"], "text");
    assert!(!clean.extras.local);

    let stack = get(&r, "Stack");
    assert_eq!(stack.kind, "compound");
    assert_eq!(stack.extras.compound, s(&["user:server-js", "user:seed"]));
    assert_eq!(reason(&r, "Broken"), &SkipReason::MissingMember { member: "Gone".into() });
}

#[test]
fn shared_files_win_and_reimport_adds_nothing() {
    let dir = django_project();
    let tests = |name: &str, target: &str| {
        run_file(
            name,
            &format!(
                r#"<configuration name="NAME" type="DjangoTestsConfigurationType">
    {PY_COMMON}
    <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/src" />
    <option name="TARGET" value="{target}" />
    <method v="2" />
  </configuration>"#
            ),
        )
    };
    write(dir.path(), ".run/Tests.run.xml", &tests("Tests", "shared"));
    write(dir.path(), ".idea/runConfigurations/Other.xml", &tests("Other", "other"));
    let mine = tests("Tests", "mine").replace("ProjectRunConfigurationManager", "RunManager");
    write(dir.path(), ".idea/workspace.xml", &format!("<project version=\"4\">{mine}</project>"));
    write(dir.path(), ".run/Broken.run.xml", "<component name=\"ProjectRunConfigurationManager\"><configuration");

    let r = import_from(dir.path(), &[]);
    assert_eq!(get(&r, "Tests").args.last().map(String::as_str), Some("shared"));
    assert_eq!(get(&r, "Other").args.last().map(String::as_str), Some("other"));
    assert_eq!(reason(&r, "Tests"), &SkipReason::NameTaken);
    // The parser's message says where the file breaks.
    assert!(matches!(reason(&r, ".run/Broken.run.xml"), SkipReason::InvalidFile { detail } if !detail.is_empty()));

    let existing: Vec<RunConfig> = r.imported.iter().map(|c| c.config.clone()).collect();
    assert!(import_from(dir.path(), &existing).imported.is_empty());
}

#[test]
fn macros_env_files_and_missing_manage_py() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        ".run/Sync.run.xml",
        &run_file(
            "Sync",
            &format!(
                r#"<configuration name="NAME" type="PythonConfigurationType" factoryName="Python">
    {PY_COMMON}
    <option name="WORKING_DIRECTORY" value="$MODULE_DIR$/jobs" />
    <option name="SCRIPT_NAME" value="$MODULE_WORKING_DIR$/jobs/sync.py" />
    <option name="PARAMETERS" value="" />
    <extension name="net.ashald.envfile">
      <option name="IS_ENABLED" value="true" />
      <option name="IS_SUBST" value="false" />
      <ENTRIES>
        <ENTRY IS_ENABLED="true" PARSER="runconfig" IS_EXECUTABLE="false" />
        <ENTRY IS_ENABLED="true" PARSER="env" IS_EXECUTABLE="false" PATH=".env" />
        <ENTRY IS_ENABLED="false" PARSER="env" IS_EXECUTABLE="false" PATH=".env.off" />
        <ENTRY IS_ENABLED="true" PARSER="yaml" IS_EXECUTABLE="false" PATH="secrets.yml" />
      </ENTRIES>
    </extension>
    <method v="2" />
  </configuration>"#
            ),
        ),
    );
    write(
        dir.path(),
        ".run/Repo.run.xml",
        &run_file(
            "Repo",
            &format!(
                r#"<configuration name="NAME" type="PythonConfigurationType" factoryName="Python">
    {PY_COMMON}
    <option name="SCRIPT_NAME" value="$MAVEN_REPOSITORY$/tool.py" />
    <method v="2" />
  </configuration>"#
            ),
        ),
    );
    write(
        dir.path(),
        ".run/Server.run.xml",
        &run_file(
            "Server",
            &format!(
                r#"<configuration name="NAME" type="Python.DjangoServer" factoryName="Django server">
    {PY_COMMON}
    <method v="2" />
  </configuration>"#
            ),
        ),
    );
    let r = import_from(dir.path(), &[]);
    let sync = get(&r, "Sync");
    assert_eq!(cwd(sync), Some(PathBuf::from("jobs")));
    assert_eq!(sync.args, s(&["sync.py"]));
    assert_eq!(sync.extras.env_files, s(&[".env"]));
    assert_eq!(ignored(&r, "Sync"), ["EnvFile secrets.yml"]);
    assert!(!sync.extras.local);
    assert_eq!(reason(&r, "Repo"), &SkipReason::PathVariable { variable: "$MAVEN_REPOSITORY$".into() });
    assert_eq!(reason(&r, "Server"), &SkipReason::MissingFile { file: "manage.py".into() });
}

#[test]
fn sources_are_offered_when_their_files_exist() {
    let dir = tempfile::tempdir().unwrap();
    assert!(available(dir.path()).is_empty());
    assert!(import(dir.path(), RunImportSource::Jetbrains, &[], &env()).is_err());
    // IDEA writes a workspace.xml everywhere: without configurations to import there's nothing to offer.
    write(dir.path(), ".idea/workspace.xml", &workspace(""));
    assert!(available(dir.path()).is_empty());
    write(
        dir.path(),
        ".idea/workspace.xml",
        &workspace(r#"<configuration default="true" type="PythonConfigurationType" factoryName="Python" />"#),
    );
    assert!(available(dir.path()).is_empty());
    // A temporary configuration is imported too, even without any project to run.
    write(
        dir.path(),
        ".idea/workspace.xml",
        &workspace(
            r#"<configuration default="true" type="PythonConfigurationType" factoryName="Python" />
    <configuration name="once" type="js.build_tools.npm" temporary="true" />"#,
        ),
    );
    assert_eq!(available(dir.path()), [RunImportSource::Jetbrains]);
    assert_eq!(reason(&import_from(dir.path(), &[]), "once"), &SkipReason::NothingToRun);
    write(dir.path(), ".idea/workspace.xml", &workspace(r#"<configuration name="App" type="UnknownType" />"#));
    assert_eq!(available(dir.path()), [RunImportSource::Jetbrains]);
    write(dir.path(), ".vscode/launch.json", "{}");
    assert_eq!(available(dir.path()), [RunImportSource::Vscode, RunImportSource::Jetbrains]);
    assert_eq!(
        reason(&import_from(dir.path(), &[]), "App"),
        &SkipReason::UnsupportedType { type_: "UnknownType".into() }
    );
}

#[test]
fn imported_configurations_round_trip_through_run_toml() {
    let dir = django_project();
    write(
        dir.path(),
        ".run/Seed.run.xml",
        &run_file(
            "Seed",
            r#"<configuration name="NAME" type="ShConfigurationType" folderName="Data">
    <option name="SCRIPT_PATH" value="$PROJECT_DIR$/scripts/seed.sh" />
    <option name="INTERPRETER_PATH" value="" />
    <option name="EXECUTE_SCRIPT_FILE" value="true" />
    <envs />
    <method v="2" />
  </configuration>"#,
        ),
    );
    let r = import_from(dir.path(), &[]);
    let configs: Vec<RunConfig> = r.imported.iter().map(|c| c.config.clone()).collect();
    assert_eq!(configs[0].command, "./scripts/seed.sh");
    ide_run::save_user_configs(dir.path(), &configs).unwrap();
    assert_eq!(ide_run::load_user_configs(dir.path()).unwrap(), configs);
}

#[test]
fn module_macros_need_a_single_module_project() {
    let launch = |root: &Path| {
        write(
            root,
            ".run/Job.run.xml",
            &run_file(
                "Job",
                &format!(
                    r#"<configuration name="NAME" type="PythonConfigurationType" factoryName="Python">
    {PY_COMMON}
    <option name="SCRIPT_NAME" value="$MODULE_DIR$/job.py" />
    <method v="2" />
  </configuration>"#
                ),
            ),
        )
    };
    let modules = |names: &[&str]| {
        let items: String = names
            .iter()
            .map(|n| format!("<module fileurl=\"file://$PROJECT_DIR$/{n}.iml\" filepath=\"$PROJECT_DIR$/{n}.iml\" />"))
            .collect();
        format!(
            "<project version=\"4\"><component name=\"ProjectModuleManager\"><modules>{items}</modules></component></project>"
        )
    };
    let one = tempfile::tempdir().unwrap();
    launch(one.path());
    write(one.path(), ".idea/modules.xml", &modules(&["shop"]));
    assert_eq!(get(&import_from(one.path(), &[]), "Job").args, s(&["job.py"]));

    let two = tempfile::tempdir().unwrap();
    launch(two.path());
    write(two.path(), ".idea/modules.xml", &modules(&["shop", "worker"]));
    let r = import_from(two.path(), &[]);
    assert_eq!(reason(&r, "Job"), &SkipReason::SeveralModules { variable: "$MODULE_DIR$".into() });
}

#[test]
fn pytest_python_targets_become_node_ids() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "tests/__init__.py", "");
    write(dir.path(), "tests/test_money.py", "");
    write(dir.path(), "api/tests/test_views.py", "");
    write(dir.path(), "pkg/sub/__init__.py", "");
    let case = |name: &str, target: &str, params: &str, wd: &str| {
        format!(
            r#"<configuration name="{name}" type="tests" factoryName="py.test">
      {PY_COMMON}
      <option name="WORKING_DIRECTORY" value="{wd}" />
      <option name="_new_parameters" value="&quot;{params}&quot;" />
      <option name="_new_target" value="&quot;{target}&quot;" />
      <option name="_new_targetType" value="&quot;PYTHON&quot;" />
      <method v="2" />
    </configuration>"#
        )
    };
    let configs = [
        case("Function", "tests.test_money.test_round", "", ""),
        case("Method", "tests.test_money.TestRound.test_eur", "", ""),
        case("Parametrized", "tests.test_money.TestRound.test_eur", "eur-2", ""),
        case("Module", "tests.test_money", "", ""),
        case("Package", "pkg.sub", "", ""),
        case("From api", "tests.test_views.test_list", "", "$PROJECT_DIR$/api"),
        case("Root from api", "tests.test_money.test_round", "", "$PROJECT_DIR$/api/tests"),
        case("Installed", "somelib.tests.test_core", "x", ""),
    ];
    write(dir.path(), ".idea/workspace.xml", &workspace(&configs.join("\n")));
    let r = import_from(dir.path(), &[]);
    let target = |name: &str| get(&r, name).args[2..].to_vec();
    assert_eq!(target("Function"), s(&["tests/test_money.py::test_round"]));
    assert_eq!(target("Method"), s(&["tests/test_money.py::TestRound::test_eur"]));
    assert_eq!(target("Parametrized"), s(&["tests/test_money.py::TestRound::test_eur[eur-2]"]));
    assert_eq!(target("Module"), s(&["tests/test_money.py"]));
    assert_eq!(target("Package"), s(&["pkg/sub"]));
    // From the working directory first, then the project root (relative to the working directory).
    assert_eq!(target("From api"), s(&["tests/test_views.py::test_list"]));
    assert_eq!(target("Root from api"), s(&["../../tests/test_money.py::test_round"]));
    // Not in the project: pytest looks the module up by name; the parameters can't follow it.
    assert_eq!(target("Installed"), s(&["--pyargs", "somelib.tests.test_core"]));
    assert_eq!(ignored(&r, "Installed"), ["_new_parameters"]);
}

#[test]
fn flags_defaults_inherited_variables_and_nested_django_tests() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "backend/manage.py", "");
    write(
        dir.path(),
        ".idea/workspace.xml",
        &workspace(&format!(
            r#"    <configuration name="Old script" type="ShConfigurationType">
      <option name="SCRIPT_PATH" value="$PROJECT_DIR$/run.sh" />
      <option name="INTERPRETER_PATH" value="" />
      <envs><env name="PYTHONPATH" value="$PYTHONPATH$:src" /><env name="TAG" value="$NOT_SET$" /></envs>
      <method v="2" />
    </configuration>
    <configuration name="Tool off" type="PythonConfigurationType" factoryName="Python">
      {PY_COMMON}
      <option name="RUN_TOOL" value="false" />
      <option name="SCRIPT_NAME" value="app.py" />
      <method v="2" />
    </configuration>
    <configuration name="Tool on" type="PythonConfigurationType" factoryName="Python">
      {PY_COMMON}
      <option name="RUN_TOOL" value="true" />
      <option name="SCRIPT_NAME" value="app.py" />
      <method v="2" />
    </configuration>
    <configuration name="Backend tests" type="DjangoTestsConfigurationType">
      {PY_COMMON}
      <option name="WORKING_DIRECTORY" value="" />
      <option name="TARGET" value="orders" />
      <method v="2" />
    </configuration>"#
        )),
    );
    let mut env = env();
    env.insert("PYTHONPATH".into(), "/opt/lib".into());
    let r = import(dir.path(), RunImportSource::Jetbrains, &[], &env).unwrap();

    // Written before EXECUTE_SCRIPT_FILE / EXECUTE_IN_TERMINAL existed: both default to true.
    let old = get(&r, "Old script");
    // Run directly: `./run.sh`, not a `run.sh` looked up on the PATH.
    assert_eq!(old.command, "./run.sh");
    assert_eq!(old.extras.params["path"], "./run.sh");
    assert!(old.extras.emulate_terminal);
    // Environment values as written, as the Shell and Python types pass them: `$NAME$` isn't inlined,
    // even for a variable runs inherit, and doesn't make the configuration this machine's.
    assert_eq!(old.env["PYTHONPATH"], "$PYTHONPATH$:src");
    assert_eq!(old.env["TAG"], "$NOT_SET$");
    assert!(!old.extras.local);

    assert!(ignored(&r, "Tool off").is_empty());
    assert_eq!(ignored(&r, "Tool on"), ["RUN_TOOL"]);

    // `backend/manage.py test` from the root: a Python run, still a test configuration.
    let tests = get(&r, "Backend tests");
    assert_eq!((tests.kind.as_str(), tests.is_test), ("python", true));
    assert_eq!(tests.args[..3], s(&["backend/manage.py", "test", "orders"]));
}

/// IDEA's "Shorten command line" becomes the form's: `@argfile`, a JAR manifest or none,
/// also from the `shortenClasspath` element older IDEA versions write.
#[test]
fn java_applications_keep_how_they_shorten_the_command_line() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(
        &root,
        ".idea/workspace.xml",
        &workspace(
            r#"    <configuration name="Boot" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <option name="SHORTEN_COMMAND_LINE" value="ARGS_FILE" />
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.Boot" />
    </configuration>
    <configuration name="Manifest" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Main" />
      <option name="SHORTEN_COMMAND_LINE" value="MANIFEST" />
    </configuration>
    <configuration name="Plain" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Main" />
      <option name="SHORTEN_COMMAND_LINE" value="NONE" />
    </configuration>
    <configuration name="Old" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Main" />
      <shortenClasspath name="ARGS_FILE" />
    </configuration>
    <configuration name="ClasspathFile" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Main" />
      <option name="SHORTEN_COMMAND_LINE" value="CLASSPATH_FILE" />
    </configuration>
    <configuration name="Unset" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Main" />
    </configuration>"#,
        ),
    );

    let r = import_from(&root, &[]);

    let shortening = |name: &str| get(&r, name).extras.params.get("shortenCommandLine").cloned();
    assert_eq!(shortening("Boot").as_deref(), Some("argfile"));
    assert_eq!(shortening("Manifest").as_deref(), Some("jarmanifest"));
    assert_eq!(shortening("Plain").as_deref(), Some("none"));
    assert_eq!(shortening("Old").as_deref(), Some("argfile"));
    // IDEA's own classpath-file launcher has no counterpart: the run shortens automatically.
    assert_eq!(shortening("ClasspathFile"), None);
    assert_eq!(ignored(&r, "ClasspathFile"), ["shorten command line (classpath file)"]);
    assert_eq!(shortening("Unset"), None);
    assert!(ignored(&r, "Unset").is_empty());

    // The dialog edits the stored params: the main class and classpath come with the shortening.
    let manifest = get(&r, "Manifest");
    assert_eq!(manifest.extras.params["mainClass"], "com.example.Main");
    assert_eq!(manifest.extras.params["classpath"], "${classpath}");
    assert_eq!(manifest.extras.params.len(), 3);
}

#[test]
fn java_applications_and_spring_boot_keep_their_module() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "pom.xml", "<project><artifactId>shop</artifactId><packaging>pom</packaging></project>");
    write(
        &root,
        "example-service/pom.xml",
        "<project><parent><artifactId>shop</artifactId></parent><artifactId>example-service</artifactId></project>",
    );
    // IDEA names a Maven module after its artifactId, which needn't be its folder.
    write(
        &root,
        "services/api/pom.xml",
        "<project><parent><artifactId>shop</artifactId></parent><artifactId>api-service</artifactId></project>",
    );
    write(
        &root,
        ".idea/workspace.xml",
        &workspace(
            r#"    <configuration name="ExampleApplication" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <module name="example-service" />
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.ExampleApplication" />
      <option name="ACTIVE_PROFILES" value="dev,local" />
      <option name="VM_PARAMETERS" value="-Xmx512m -Dfile.encoding=UTF-8" />
      <option name="PROGRAM_PARAMETERS" value="--server.port=8081" />
      <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/example-service" />
      <option name="HIDE_BANNER" value="true" />
      <envs>
        <env name="TZ" value="UTC" />
      </envs>
      <method v="2">
        <option name="Make" enabled="true" />
      </method>
    </configuration>
    <configuration name="Api" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.api.Main" />
      <module name="api-service" />
      <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
      <option name="ALTERNATIVE_JRE_PATH" value="17" />
      <method v="2" />
    </configuration>
    <configuration name="Gone" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="Gone" />
      <module name="removed-module" />
    </configuration>
    <configuration name="NoMain" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <module name="example-service" />
    </configuration>"#,
        ),
    );

    let r = import_from(&root, &[]);

    let boot = get(&r, "ExampleApplication");
    assert_eq!(boot.kind, "spring-boot");
    assert_eq!(boot.command, "java");
    assert_eq!(
        boot.args,
        s(&[
            "-Xmx512m",
            "-Dfile.encoding=UTF-8",
            "-cp",
            "${classpath}",
            "com.example.ExampleApplication",
            "--spring.profiles.active=dev,local",
            "--server.port=8081",
        ])
    );
    assert_eq!(boot.extras.module.as_deref(), Some("example-service"));
    assert_eq!(cwd(boot), Some(PathBuf::from("example-service")));
    assert_eq!(boot.env.get("TZ").map(String::as_str), Some("UTC"));
    assert_eq!(boot.debug_adapter.as_deref(), Some("java-debug"));
    assert_eq!(ignored(&r, "ExampleApplication"), ["hide banner"]);
    // The form's params, so the dialog shows every field of the configuration.
    let boot_params: Vec<(&str, &str)> = boot.extras.params.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    assert_eq!(
        boot_params,
        [
            ("activeProfiles", "dev,local"),
            ("classpath", "${classpath}"),
            ("mainClass", "com.example.ExampleApplication"),
            ("module", "example-service"),
            ("onDeactivation", "none"),
            ("onUpdate", "ask"),
            ("programArgs", "--server.port=8081"),
            ("vmOptions", "-Xmx512m -Dfile.encoding=UTF-8"),
        ]
    );

    let api = get(&r, "Api");
    assert_eq!(api.kind, "application");
    assert_eq!(api.args, s(&["-cp", "${classpath}", "com.example.api.Main"]));
    assert_eq!(api.extras.module.as_deref(), Some("services/api"));
    assert_eq!(ignored(&r, "Api"), ["JRE"]);
    let api_params: Vec<(&str, &str)> = api.extras.params.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    assert_eq!(
        api_params,
        [("classpath", "${classpath}"), ("mainClass", "com.example.api.Main"), ("module", "services/api"),]
    );

    // A module that isn't here any more: the form finds it by the main class.
    let gone = get(&r, "Gone");
    assert_eq!(gone.extras.module, None);
    assert!(!gone.extras.params.contains_key("module"));
    assert_eq!(gone.extras.params["mainClass"], "Gone");
    assert_eq!(ignored(&r, "Gone"), ["module removed-module"]);

    assert_eq!(reason(&r, "NoMain"), &SkipReason::NothingToRun);
}

#[test]
fn junit_configurations_become_junit_tests() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "pom.xml", "<project><artifactId>shop</artifactId><packaging>pom</packaging></project>");
    write(
        &root,
        "services/api/pom.xml",
        "<project><parent><artifactId>shop</artifactId></parent><artifactId>api-service</artifactId></project>",
    );
    write(
        &root,
        ".idea/workspace.xml",
        &workspace(
            r#"    <configuration name="OrderTest" type="JUnit" factoryName="JUnit">
      <module name="shop" />
      <shortenClasspath name="MANIFEST" />
      <option name="PACKAGE_NAME" value="com.example.orders" />
      <option name="MAIN_CLASS_NAME" value="com.example.orders.OrderTest" />
      <option name="METHOD_NAME" value="" />
      <option name="TEST_OBJECT" value="class" />
      <option name="VM_PARAMETERS" value="-Xmx512m -Dname=&quot;two words&quot;" />
      <envs><env name="ENV" value="uat" /></envs>
      <method v="2"><option name="Make" enabled="true" /></method>
    </configuration>
    <configuration name="OrderTest.ships" type="JUnit" factoryName="JUnit" nameIsGenerated="true">
      <module name="api-service" />
      <option name="PACKAGE_NAME" value="com.example.orders" />
      <option name="MAIN_CLASS_NAME" value="com.example.orders.OrderTest" />
      <option name="METHOD_NAME" value="ships" />
      <option name="TEST_OBJECT" value="method" />
      <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/services/api" />
      <method v="2" />
    </configuration>
    <configuration name="Package tests" type="JUnit" factoryName="JUnit">
      <option name="PACKAGE_NAME" value="com.example.orders" />
      <option name="TEST_OBJECT" value="package" />
    </configuration>
    <configuration name="Pattern tests" type="JUnit" factoryName="JUnit">
      <option name="TEST_OBJECT" value="pattern" />
      <patterns>
        <pattern testClass="*IT" />
        <pattern testClass="com.example.*Test" />
        <pattern testClass="com.example.CaseTest,ships" />
      </patterns>
    </configuration>
    <configuration name="No class" type="JUnit" factoryName="JUnit">
      <option name="PACKAGE_NAME" value="com.example.orders" />
    </configuration>
    <configuration name="Method fallback" type="JUnit" factoryName="JUnit">
      <option name="MAIN_CLASS_NAME" value="com.example.CaseTest" />
      <option name="TEST_OBJECT" value="method" />
    </configuration>
    <configuration name="Directory tests" type="JUnit" factoryName="JUnit">
      <option name="TEST_OBJECT" value="directory" />
    </configuration>
    <configuration name="No target" type="JUnit" factoryName="JUnit">
      <option name="TEST_OBJECT" value="class" />
    </configuration>"#,
        ),
    );

    let r = import_from(&root, &[]);

    let class = get(&r, "OrderTest");
    assert_eq!((class.kind.as_str(), class.is_test), ("junit", true));
    // The UI derives the build's command line from the params (`junitCommandLine`).
    assert_eq!(class.command, "");
    assert_eq!(class.extras.params["testKind"], "class");
    assert_eq!(class.extras.params["className"], "com.example.orders.OrderTest");
    assert_eq!(class.extras.params["module"], ".");
    assert_eq!(class.extras.params["vmOptions"], "-Xmx512m '-Dname=two words'");
    assert_eq!(class.env["ENV"], "uat");
    assert!(ignored(&r, "OrderTest").is_empty());
    assert_eq!(class.extras.before_launch.iter().map(|t| t.kind.as_str()).collect::<Vec<_>>(), ["build"]);

    let method = get(&r, "OrderTest.ships");
    assert_eq!(method.extras.params["testKind"], "method");
    assert_eq!(method.extras.params["className"], "com.example.orders.OrderTest");
    assert_eq!(method.extras.params["methodName"], "ships");
    assert_eq!(method.extras.params["module"], "services/api");
    assert_eq!(ignored(&r, "OrderTest.ships"), ["working directory"]);

    let package = get(&r, "Package tests");
    assert_eq!(package.extras.params["testKind"], "package");
    assert_eq!(package.extras.params["packageName"], "com.example.orders");
    assert!(!package.extras.params.contains_key("className"));

    let pattern = get(&r, "Pattern tests");
    assert_eq!(pattern.extras.params["testKind"], "pattern");
    assert_eq!(pattern.extras.params["pattern"], "*IT,com.example.*Test");
    assert_eq!(ignored(&r, "Pattern tests"), ["pattern com.example.CaseTest,ships"]);

    // A method test without a method name runs the class.
    let fallback = get(&r, "Method fallback");
    assert_eq!(fallback.extras.params["testKind"], "class");
    assert_eq!(fallback.extras.params["className"], "com.example.CaseTest");
    assert!(!fallback.extras.params.contains_key("methodName"));

    assert_eq!(reason(&r, "Directory tests"), &SkipReason::UnsupportedType { type_: "JUnit (directory)".into() });
    assert_eq!(reason(&r, "No target"), &SkipReason::NothingToRun);
    // The package alone is where the class was, not what to run.
    assert_eq!(reason(&r, "No class"), &SkipReason::NothingToRun);
}

#[test]
fn imported_spring_boot_configurations_override_the_detected_ones_they_match() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "acm-admin/pom.xml", "<project><artifactId>acm-admin</artifactId></project>");
    write(
        &root,
        ".idea/workspace.xml",
        &workspace(
            r#"    <configuration name="AcmAdminApplication" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <module name="acm-admin" />
      <option name="ALTERNATIVE_JRE_PATH" value="1.8" />
      <option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true" />
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.AcmAdminApplication" />
      <option name="VM_PARAMETERS" value="-Xmx512m -Denv=uat" />
      <envs><env name="ENV" value="uat" /></envs>
      <method v="2"><option name="Make" enabled="true" /></method>
    </configuration>
    <configuration name="Worker" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Worker" />
    </configuration>"#,
        ),
    );
    let detected = |id: &str, name: &str, kind: &str, main: &str| RunConfig {
        id: id.into(),
        name: name.into(),
        kind: kind.into(),
        command: "java".into(),
        args: s(&["-cp", "${classpath}", main]),
        cwd: None,
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: Some("java-debug".into()),
        allow_parallel: false,
        extras: Default::default(),
    };
    let existing = [
        detected(
            "application:acm-admin:com.example.AcmAdminApplication",
            "AcmAdminApplication",
            "spring-boot",
            "com.example.AcmAdminApplication",
        ),
        detected("application:com.example.Worker", "Worker", "application", "com.example.Other"),
    ];

    let r = import_from(&root, &existing);

    // The Spring Boot application the build scan found is replaced by the imported settings.
    let boot = get(&r, "AcmAdminApplication");
    assert_eq!(boot.id, "application:acm-admin:com.example.AcmAdminApplication");
    assert!(!boot.detected);
    assert_eq!(boot.args, s(&["-Xmx512m", "-Denv=uat", "-cp", "${classpath}", "com.example.AcmAdminApplication"]));
    assert_eq!(boot.extras.module.as_deref(), Some("acm-admin"));
    assert_eq!(boot.env["ENV"], "uat");
    assert_eq!(ignored(&r, "AcmAdminApplication"), ["JRE"]);

    // A detected configuration for another main class keeps its name.
    assert_eq!(reason(&r, "Worker"), &SkipReason::NameTaken);
}

/// A checkout folder named like a child module's artifactId: IDEA's module is the child.
#[test]
fn maven_module_artifact_wins_over_a_folder_of_the_same_name() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap().join("demo-service");
    write(
        &root,
        "pom.xml",
        "<project><artifactId>demo-service-parent</artifactId><packaging>pom</packaging></project>",
    );
    write(
        &root,
        "app-web/pom.xml",
        "<project><parent><artifactId>demo-service-parent</artifactId></parent><artifactId>demo-service</artifactId></project>",
    );
    write(
        &root,
        ".run/Demo.run.xml",
        &run_file(
            "Demo",
            r#"<configuration name="Demo" type="Application" factoryName="Application">
    <module name="demo-service" />
    <option name="MAIN_CLASS_NAME" value="com.example.Demo" />
  </configuration>"#,
        ),
    );

    let r = import_from(&root, &[]);

    assert_eq!(get(&r, "Demo").extras.module.as_deref(), Some("app-web"));
}

/// IDEA writes the working directory as a URL. On Windows `file://$PROJECT_DIR$`
/// expands to `file://C:/project`, where the drive letter sits where the authority
/// belongs; read as a path that is `C:project`, which resolves against the project
/// directory instead of replacing it and the launch fails on the doubled path.
#[test]
fn file_url_working_directories_stay_inside_the_project() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "pom.xml", "<project><artifactId>shop</artifactId><packaging>pom</packaging></project>");
    write(
        &root,
        "gateway/pom.xml",
        "<project><parent><artifactId>shop</artifactId></parent><artifactId>gateway</artifactId></project>",
    );
    write(
        &root,
        ".run/Gateway.run.xml",
        &run_file(
            "Gateway",
            r#"<configuration name="NAME" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <module name="gateway" />
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.GatewayApplication" />
      <option name="WORKING_DIRECTORY" value="file://$PROJECT_DIR$" />
      <option name="ACTIVE_PROFILES" value="dev,local" />
      <option name="VM_PARAMETERS" value="-Xmx512m" />
      <option name="PROGRAM_PARAMETERS" value="--server.port=8081" />
      <envs><env name="TZ" value="UTC" /></envs>
      <method v="2"><option name="Make" enabled="true" /></method>
    </configuration>"#,
        ),
    );
    write(
        &root,
        ".run/Sub.run.xml",
        &run_file(
            "Sub",
            r#"<configuration name="NAME" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
      <module name="gateway" />
      <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.SubApplication" />
      <option name="WORKING_DIRECTORY" value="file://$PROJECT_DIR$/gateway" />
      <method v="2" />
    </configuration>"#,
        ),
    );

    let local_root = root.to_string_lossy().replace('\\', "/");
    for (name, working_directory) in [
        ("Literal", "file://$PROJECT_DIR$/gateway é".to_owned()),
        ("Localhost", format!("file://localhost/{}", local_root.trim_start_matches('/'))),
    ] {
        write(
            &root,
            &format!(".run/{name}.run.xml"),
            &run_file(
                name,
                &format!(
                    r#"
          <configuration name="NAME" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
            <module name="gateway" />
            <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.GatewayApplication" />
            <option name="WORKING_DIRECTORY" value="{working_directory}" />
          </configuration>"#
                ),
            ),
        );
    }
    let r = import_from(&root, &[]);
    let boot = get(&r, "Gateway");
    assert_eq!(boot.kind, "spring-boot");
    assert_eq!(boot.extras.module.as_deref(), Some("gateway"));
    assert_eq!(
        boot.args,
        s(&[
            "-Xmx512m",
            "-cp",
            "${classpath}",
            "com.example.GatewayApplication",
            "--spring.profiles.active=dev,local",
            "--server.port=8081"
        ])
    );
    assert_eq!(boot.env["TZ"], "UTC");
    assert_eq!(cwd(get(&r, "Literal")), Some(PathBuf::from("gateway é")));
    assert_eq!(cwd(get(&r, "Localhost")), None);

    // The project directory itself: no `cwd` to store.
    assert_eq!(cwd(get(&r, "Gateway")), None);
    assert_eq!(cwd(get(&r, "Sub")), Some(PathBuf::from("gateway")));
}

#[test]
fn file_urls_work_in_all_imported_path_fields() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let cases = [
        (
            "Python",
            r#"<configuration name="NAME" type="PythonConfigurationType">
          <option name="WORKING_DIRECTORY" value="{base}/jobs 中" />
          <option name="SDK_HOME" value="{base}/bin/python" />
          <option name="SCRIPT_NAME" value="{base}/jobs 中/run me.py" />
          <option name="PARAMETERS" value="&quot;{base}/data file&quot; unchanged%20arg" />
          <option name="ENV_FILES" value="{base}/.env dev{sep}{base}/.env local" />
          <extension name="net.ashald.envfile">
            <option name="IS_ENABLED" value="true" />
            <ENTRIES><ENTRY PATH="{base}/.env plugin" PARSER="env" /></ENTRIES>
          </extension>
        </configuration>"#,
        ),
        (
            "Django",
            r#"<configuration name="NAME" type="DjangoTestsConfigurationType">
          <option name="CUSTOM_SETTINGS" value="true" />
          <option name="SETTINGS_FILE" value="{base}/settings/dev.py" />
        </configuration>"#,
        ),
        (
            "Pytest",
            r#"<configuration name="NAME" type="tests" factoryName="pytest">
          <option name="_new_targetType" value="&quot;PATH&quot;" />
          <option name="_new_target" value="&quot;{base}/test file.py&quot;" />
          <option name="_new_additionalArguments" value="&quot;'{base}/data file'&quot;" />
        </configuration>"#,
        ),
        (
            "Npm",
            r#"<configuration name="NAME" type="js.build_tools.npm">
          <package-json value="{base}/web app/package.json" />
          <package-manager value="{base}/bin/pnpm" />
          <node-interpreter value="{base}/bin/node" />
          <command value="run" /><scripts><script value="start" /></scripts>
        </configuration>"#,
        ),
        (
            "Jest",
            r#"<configuration name="NAME" type="JavaScriptTestRunnerJest">
          <working-dir value="{base}/web app" />
          <config-file value="{base}/web app/jest config.js" />
          <scope-kind value="TEST_FILE" /><test-file value="{base}/web app/test file.js" />
        </configuration>"#,
        ),
        (
            "Vitest",
            r#"<configuration name="NAME" type="JavaScriptTestRunnerVitest">
          <scope-kind value="DIRECTORY" /><test-directory value="{base}/test dir" />
        </configuration>"#,
        ),
        (
            "Node",
            r#"<configuration name="NAME" type="NodeJSConfigurationType"
          working-dir="{base}/web app" path-to-js-file="{base}/web app/main file.js"
          application-parameters="&quot;{base}/data file&quot;" />"#,
        ),
        (
            "Shell",
            r#"<configuration name="NAME" type="ShConfigurationType">
          <option name="SCRIPT_WORKING_DIRECTORY" value="{base}/jobs 中" />
          <option name="SCRIPT_PATH" value="{base}/jobs 中/run me.sh" />
          <option name="INTERPRETER_PATH" value="{base}/bin/sh" />
        </configuration>"#,
        ),
    ];
    write(&root, "manage.py", "");
    for (name, body) in cases {
        write(
            &root,
            &format!(".run/{name}.run.xml"),
            &run_file(name, &body.replace("{base}", "file://$PROJECT_DIR$").replace("{sep}", &SEP.to_string())),
        );
    }
    let r = import_from(&root, &[]);
    assert!(r.skipped.is_empty(), "{r:#?}");
    let python = get(&r, "Python");
    assert_eq!(cwd(python), Some(PathBuf::from("jobs 中")));
    assert_eq!(python.command, "../bin/python");
    assert_eq!(python.args, s(&["run me.py", "../data file", "unchanged%20arg"]));
    assert_eq!(python.extras.env_files, s(&[".env dev", ".env local", ".env plugin"]));
    assert_eq!(get(&r, "Django").args, s(&["manage.py", "test", "--settings", "settings.dev"]));
    assert_eq!(get(&r, "Pytest").args, s(&["-m", "pytest", "test file.py", "data file"]));
    let npm = get(&r, "Npm");
    assert_eq!(cwd(npm), Some(PathBuf::from("web app")));
    assert_eq!(npm.command, "pnpm");
    assert_eq!(Path::new(&npm.extras.params["nodeInterpreter"]), root.join("bin/node"));
    assert_eq!(get(&r, "Jest").args, s(&["jest", "--config", "jest config.js", "test file.js"]));
    assert_eq!(get(&r, "Vitest").args, s(&["vitest", "run", "test dir"]));
    assert_eq!(get(&r, "Node").args, s(&["main file.js", "../data file"]));
    let shell = get(&r, "Shell");
    assert_eq!(shell.command, "../bin/sh");
    assert_eq!(shell.args, s(&["run me.sh"]));
    assert_eq!(shell.extras.params["path"], "run me.sh");
}

#[test]
fn file_urls_expand_module_and_home_macros() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(
        &root,
        ".run/Home.run.xml",
        &run_file(
            "Home",
            r#"<configuration name="NAME" type="PythonConfigurationType">
          <option name="WORKING_DIRECTORY" value="file://$MODULE_DIR$/jobs dir" />
          <option name="SCRIPT_NAME" value="file://$MODULE_WORKING_DIR$/jobs dir/main.py" />
          <option name="SDK_HOME" value="file://$USER_HOME$/bin/python" />
        </configuration>"#,
        ),
    );
    let mut environment = env();
    let home = root.join("home").to_string_lossy().into_owned();
    environment.insert("HOME".into(), home.clone());
    environment.insert("USERPROFILE".into(), home);
    let r = import(&root, RunImportSource::Jetbrains, &[], &environment).unwrap();
    let home = get(&r, "Home");
    assert_eq!(home.command, "../home/bin/python");
    assert_eq!(home.args, s(&["main.py"]));
    assert_eq!(cwd(home), Some(PathBuf::from("jobs dir")));
    assert!(home.extras.local);
}

#[test]
fn imports_go_application_and_test_configurations() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        ".run/build-linux-amd64.run.xml",
        &run_file(
            "build-linux-amd64",
            r#"<configuration default="false" name="NAME" type="GoApplicationRunConfiguration" factoryName="Go Application" folderName="go-build">
    <module name="goproject" />
    <working_directory value="$PROJECT_DIR$" />
    <go_parameters value="-ldflags &quot;-s -w&quot; -o bin/goproject.linux-amd64" />
    <envs>
      <env name="CGO_ENABLED" value="0" />
      <env name="GOARCH" value="amd64" />
      <env name="GOOS" value="linux" />
    </envs>
    <kind value="PACKAGE" />
    <package value="goproject" />
    <directory value="$PROJECT_DIR$" />
    <filePath value="$PROJECT_DIR$/main.go" />
    <output_directory value="$PROJECT_DIR$/bin" />
    <option name="run" value="false" />
    <method v="2" />
  </configuration>"#,
        ),
    );
    write(
        dir.path(),
        ".run/Test.run.xml",
        &run_file(
            "Run tests",
            r#"<configuration default="false" name="NAME" type="GoTestRunConfiguration" factoryName="Go Test">
    <module name="goproject" />
    <working_directory value="$PROJECT_DIR$/pkg" />
    <go_parameters value="-tags integration" />
    <kind value="PACKAGE" />
    <package value="example.com/pkg" />
    <pattern value="TestLogin" />
    <parameters value="-v -count=1" />
    <method v="2" />
  </configuration>"#,
        ),
    );
    let r = import_from(dir.path(), &[]);

    let app = get(&r, "build-linux-amd64");
    assert_eq!(app.kind, "go");
    assert_eq!(app.command, "go");
    assert_eq!(app.args, s(&["build", "-ldflags", "-s -w", "-o", "bin/goproject.linux-amd64", "goproject"]));
    assert_eq!(app.env["GOOS"], "linux");
    assert_eq!(app.extras.params["goKind"], "build");
    assert_eq!(app.extras.params["scope"], "package");
    assert_eq!(app.extras.params["target"], "goproject");
    assert_eq!(app.extras.params["outputDir"], "bin");
    assert_eq!(app.extras.params["runAfterBuild"], "false");
    assert_eq!(app.extras.folder.as_deref(), Some("go-build"));

    let test = get(&r, "Run tests");
    assert!(test.is_test);
    assert_eq!(test.kind, "go");
    assert_eq!(
        test.args,
        s(&["test", "-tags", "integration", "-run", "TestLogin", "example.com/pkg", "-args", "-v", "-count=1"])
    );
    assert_eq!(cwd(test), Some(PathBuf::from("pkg")));
    assert_eq!(test.extras.params["goKind"], "test");
    assert_eq!(test.extras.params["pattern"], "TestLogin");
    assert_eq!(test.extras.params["module"], "pkg");
}

// What `flutter create` writes to `.idea/runConfigurations/main_dart.xml`; the Flutter plugin's
// `SdkFields` serializes `filePath`, `additionalArgs`, `buildFlavor`, `attachArgs` and `envs` as options:
// https://github.com/flutter/flutter-intellij/blob/main/src/io/flutter/run/SdkFields.java
const FLUTTER_MAIN: &str = r#"<configuration default="false" name="NAME" type="FlutterRunConfigurationType" factoryName="Flutter">
    <option name="filePath" value="$PROJECT_DIR$/lib/main.dart" />
    <method v="2" />
  </configuration>"#;

const PUBSPEC_FLUTTER: &str = "name: my_app\ndependencies:\n  flutter:\n    sdk: flutter\n";

#[test]
fn flutter_main_dart_from_flutter_create_is_the_detected_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "pubspec.yaml", PUBSPEC_FLUTTER);
    write(root, "lib/main.dart", "void main() {}\n");
    write(root, ".idea/runConfigurations/main_dart.xml", &run_file("main.dart", FLUTTER_MAIN));

    let alone = import_from(root, &[]);
    let c = get(&alone, "main.dart");
    assert_eq!((c.kind.as_str(), c.command.as_str()), ("flutter", "flutter"));
    assert_eq!(c.args, s(&["run", "-t", "lib/main.dart"]));
    assert_eq!((cwd(c), c.debug_adapter.as_deref()), (None, Some("dart")));

    // Next to the detected `flutter run`, the same run is not listed twice.
    let r = import_from(root, &ide_run::detect(root));
    assert!(r.imported.is_empty(), "{r:#?}");
    assert_eq!(reason(&r, "main.dart"), &SkipReason::SameAs { existing: "flutter run".into() });
}

#[test]
fn flutter_flavors_entry_points_arguments_and_envs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "app/pubspec.yaml", PUBSPEC_FLUTTER);
    write(root, "app/lib/main_dev.dart", "void main() {}\n");
    let dev = r#"<configuration name="Dev" type="FlutterRunConfigurationType" factoryName="Flutter">
      <option name="additionalArgs" value="--dart-define=API=&quot;https://dev.example&quot; --verbose" />
      <option name="attachArgs" value="--debug-port 9000" />
      <option name="buildFlavor" value="dev" />
      <option name="envs"><map><entry key="FLUTTER_LOG" value="1" /></map></option>
      <option name="filePath" value="$PROJECT_DIR$/app/lib/main_dev.dart" />
      <method v="2" />
    </configuration>
    <configuration name="Gone" type="FlutterRunConfigurationType" factoryName="Flutter">
      <option name="filePath" value="$PROJECT_DIR$/elsewhere/main.dart" />
    </configuration>
    <configuration name="No entry" type="FlutterRunConfigurationType" factoryName="Flutter" />"#;
    write(root, ".idea/workspace.xml", &workspace(dev));

    let r = import_from(root, &ide_run::detect(root));
    let c = get(&r, "Dev");
    assert_eq!(c.kind, "flutter");
    assert_eq!(
        c.args,
        s(&["run", "-t", "lib/main_dev.dart", "--flavor=dev", "--dart-define=API=https://dev.example", "--verbose"])
    );
    assert_eq!(cwd(c), Some(PathBuf::from("app")));
    assert_eq!(c.env, BTreeMap::from([("FLUTTER_LOG".into(), "1".into())]));
    // The Flutter form's fields, Additional attach args among them.
    let params = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    assert_eq!(
        c.extras.params,
        params(&[
            ("entry", "lib/main_dev.dart"),
            ("flavor", "dev"),
            ("arguments", r#"--dart-define=API="https://dev.example" --verbose"#),
            ("attachArgs", "--debug-port 9000"),
        ])
    );
    assert!(ignored(&r, "Dev").is_empty());
    assert_eq!(reason(&r, "Gone"), &SkipReason::MissingFile { file: "pubspec.yaml".into() });
    assert_eq!(reason(&r, "No entry"), &SkipReason::NothingToRun);
}

#[test]
fn reads_the_idea_projects_inside_the_opened_folder() {
    // A folder of repositories without a build file of its own, each opened in IDEA by itself.
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "aaa/pom.xml", "<project><artifactId>aaa</artifactId></project>");
    write(
        &root,
        "aaa/.run/dev1.run.xml",
        &run_file(
            "aaa-dev1",
            r#"<configuration name="NAME" type="SpringBootApplicationConfigurationType" factoryName="Spring Boot">
    <module name="aaa" />
    <option name="SPRING_BOOT_MAIN_CLASS" value="com.example.AaaApplication" />
    <option name="ACTIVE_PROFILES" value="dev1" />
    <option name="VM_PARAMETERS" value="-Dlogging.config=$PROJECT_DIR$/conf/logback.xml" />
    <method v="2" />
  </configuration>"#,
        ),
    );
    write(&root, "group/bbb/pom.xml", "<project><artifactId>bbb-app</artifactId></project>");
    write(
        &root,
        "group/bbb/.idea/workspace.xml",
        &workspace(
            r#"    <configuration name="bbb" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="com.example.Bbb" />
      <module name="bbb-app" />
      <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$/run" />
    </configuration>"#,
        ),
    );
    // Dependencies and hidden folders are not searched.
    write(&root, "node_modules/pkg/.run/Pkg.run.xml", &run_file("Pkg", DOCKERFILE));
    write(&root, ".cache/x/.run/Cached.run.xml", &run_file("Cached", DOCKERFILE));

    assert_eq!(available(&root), vec![RunImportSource::Jetbrains]);
    let r = import_from(&root, &[]);
    assert_eq!(r.imported.len(), 2, "{r:#?}");

    let aaa = get(&r, "aaa-dev1");
    assert_eq!(aaa.kind, "spring-boot");
    assert_eq!(aaa.extras.module.as_deref(), Some("aaa"));
    // `$PROJECT_DIR$` and the default working directory are the repository's own folder.
    assert_eq!(cwd(aaa), Some(PathBuf::from("aaa")));
    let logging = root.join("aaa/conf/logback.xml");
    assert!(aaa.args.contains(&format!("-Dlogging.config={}", logging.display())), "{:?}", aaa.args);

    let bbb = get(&r, "bbb");
    assert_eq!(bbb.extras.module.as_deref(), Some("group/bbb"));
    assert_eq!(cwd(bbb), Some(PathBuf::from("group/bbb/run")));
}

/// Goals, profiles, working directory and environment, and the options IDEA passes to Maven for the
/// configuration's own Maven and runner settings.
#[test]
fn maven_configurations_are_converted() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "api/pom.xml", "<project/>");
    write(
        &root,
        ".idea/runConfigurations/deploy.xml",
        r#"<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="deploy" type="MavenRunConfiguration" factoryName="Maven">
    <MavenSettings>
      <option name="myGeneralSettings" />
      <option name="myRunnerSettings" />
      <option name="myRunnerParameters">
        <MavenRunnerParameters>
          <option name="cmdOptions" />
          <option name="profiles"><set /></option>
          <option name="goals"><list><option value="clean" /><option value="deploy" /></list></option>
          <option name="pomFileName" value="pom.xml" />
          <option name="profilesMap">
            <map><entry key="snapshot" value="true" /><entry key="dev" value="false" /></map>
          </option>
          <option name="workingDirPath" value="$PROJECT_DIR$" />
        </MavenRunnerParameters>
      </option>
    </MavenSettings>
    <method v="2" />
  </configuration>
</component>"#,
    );
    write(
        &root,
        ".idea/workspace.xml",
        &workspace(
            r#"    <configuration name="api" type="MavenRunConfiguration" factoryName="Maven">
      <MavenSettings>
        <option name="myGeneralSettings">
          <MavenGeneralSettings>
            <option name="workOffline" value="true" />
            <option name="outputLevel" value="INFO" />
            <option name="threads" value="2C" />
            <option name="userSettingsFile" value="$PROJECT_DIR$/ci/settings.xml" />
          </MavenGeneralSettings>
        </option>
        <option name="myRunnerSettings">
          <MavenRunnerSettings>
            <option name="environmentProperties"><map><entry key="STAGE" value="$HOME and more" /></map></option>
            <option name="jreName" value="17" />
            <option name="mavenProperties"><map><entry key="revision" value="1.2" /></map></option>
            <option name="skipTests" value="true" />
            <option name="vmOptions" value="-Xmx2g" />
          </MavenRunnerSettings>
        </option>
        <option name="myRunnerParameters">
          <MavenRunnerParameters>
            <option name="cmdOptions" value="-am &quot;-Dtitle=a b&quot;" />
            <option name="projectsCmdOptionValues"><list><option value="core" /><option value="web" /></list></option>
            <option name="profiles"><set><option value="ci" /></set></option>
            <option name="goals"><list><option value="package" /></list></option>
            <option name="pomFileName" value="pom-ci.xml" />
            <option name="workingDirPath" value="$PROJECT_DIR$/api/pom.xml" />
          </MavenRunnerParameters>
        </option>
      </MavenSettings>
    </configuration>
    <configuration name="empty" type="MavenRunConfiguration" factoryName="Maven">
      <MavenSettings>
        <option name="myRunnerParameters"><MavenRunnerParameters /></option>
      </MavenSettings>
    </configuration>"#,
        ),
    );

    let r = import_from(&root, &[]);

    let deploy = get(&r, "deploy");
    assert_eq!((deploy.kind.as_str(), deploy.command.as_str()), ("maven", "mvn"));
    assert_eq!(deploy.args, s(&["clean", "deploy", "-P", "snapshot,!dev"]));
    assert_eq!(deploy.cwd, None);
    assert!(ignored(&r, "deploy").is_empty());

    let api = get(&r, "api");
    assert_eq!(
        api.args,
        s(&[
            "package",
            "-f",
            "pom-ci.xml",
            "-pl",
            "core,web",
            "-am",
            "-Dtitle=a b",
            "-P",
            "ci",
            "-DskipTests=true",
            "-Drevision=1.2",
            "--offline",
            "-T",
            "2C",
            "-s",
            "../ci/settings.xml",
        ])
    );
    assert_eq!(api.env["STAGE"], "$HOME and more");
    assert_eq!(api.env["MAVEN_OPTS"], "-Xmx2g");
    assert_eq!(ignored(&r, "api"), ["JRE"]);
    assert!(r.imported.iter().all(|c| c.config.name != "empty"));
}

/// A Gradle configuration as IDEA writes it.
fn gradle_config(name: &str, project: &str, tasks: &[&str], options: &str) -> String {
    let tasks: String = tasks.iter().map(|t| format!("<option value=\"{t}\" />")).collect();
    format!(
        r#"    <configuration name="{name}" type="GradleRunConfiguration" factoryName="Gradle">
      <ExternalSystemSettings>
        <option name="executionName" />
        <option name="externalProjectPath" value="{project}" />
        <option name="externalSystemIdString" value="GRADLE" />
        <option name="taskDescriptions"><list /></option>
        <option name="taskNames"><list>{tasks}</list></option>
        {options}
      </ExternalSystemSettings>
      <ExternalSystemDebugServerProcess>true</ExternalSystemDebugServerProcess>
      <ExternalSystemReattachDebugProcess>true</ExternalSystemReattachDebugProcess>
      <DebugAllEnabled>false</DebugAllEnabled>
      <RunAsTest>false</RunAsTest>
      <method v="2" />
    </configuration>
"#
    )
}

const GRADLEW: &str = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };

/// The wrapper in the run's own folder, as detection writes it.
fn own_gradlew() -> String {
    if cfg!(windows) { GRADLEW.to_owned() } else { format!("./{GRADLEW}") }
}

#[test]
fn gradle_configurations_are_converted() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    for file in ["settings.gradle.kts", GRADLEW, "app/build.gradle.kts", "tools/settings.gradle"] {
        write(&root, file, "");
    }
    let configs = [
        gradle_config(
            "shop [bootRun]",
            "$PROJECT_DIR$",
            &["clean", ":app:bootRun"],
            r#"<option name="env"><map><entry key="STAGE" value="$HOME dev" /></map></option>
        <option name="passParentEnvs" value="false" />
        <option name="scriptParameters" value="--offline -I $PROJECT_DIR$/ci/init.gradle &quot;-Ptitle=a b&quot;" />
        <option name="vmOptions" value="" />"#,
        ),
        gradle_config("app [lint]", "$PROJECT_DIR$/app", &["lint"], r#"<option name="vmOptions" value="-Xmx2g" />"#),
        gradle_config("tools [jar]", "$PROJECT_DIR$/tools", &["jar"], r#"<option name="scriptParameters" />"#),
        gradle_config("defaults", "$PROJECT_DIR$", &[], r#"<option name="scriptParameters" value="" />"#),
    ];
    write(&root, ".idea/workspace.xml", &workspace(&configs.concat()));

    let r = import_from(&root, &[]);

    let boot = get(&r, "shop [bootRun]");
    assert_eq!((boot.kind.as_str(), boot.command.as_str()), ("gradle", own_gradlew().as_str()));
    assert_eq!(boot.args, s(&["clean", ":app:bootRun", "--offline", "-I", "ci/init.gradle", "-Ptitle=a b"]));
    assert_eq!(boot.cwd, None);
    assert_eq!(boot.env, BTreeMap::from([("STAGE".to_owned(), "$HOME dev".to_owned())]));
    assert!(!boot.extras.include_system_env && !boot.extras.local && !boot.is_test);
    assert!(ignored(&r, "shop [bootRun]").is_empty());

    // A subproject runs from its build, where the wrapper is.
    let lint = get(&r, "app [lint]");
    assert_eq!((lint.command.as_str(), cwd(lint)), (own_gradlew().as_str(), None));
    assert_eq!(lint.args, s(&["--project-dir=app", "lint"]));
    assert!(lint.extras.include_system_env);
    assert_eq!(ignored(&r, "app [lint]"), ["VM options"]);

    // A build of its own, with the wrapper of the project around it.
    let jar = get(&r, "tools [jar]");
    assert_eq!((jar.command.as_str(), cwd(jar)), (format!("../{GRADLEW}").as_str(), Some("tools".into())));
    assert_eq!(jar.args, s(&["jar"]));

    assert_eq!(*reason(&r, "defaults"), SkipReason::NothingToRun);
}

/// A folder with a wrapper is a build even without a settings file, and a build script may stand for its folder.
#[test]
fn gradle_configurations_run_with_the_wrapper_of_their_build() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "settings.gradle", "");
    write(&root, &format!("legacy/{GRADLEW}"), "");
    let configs = [
        gradle_config("legacy", "$PROJECT_DIR$/legacy/build.gradle", &["jar"], ""),
        gradle_config("root", "$PROJECT_DIR$", &["jar"], ""),
        gradle_config("script", "$PROJECT_DIR$/ci.gradle", &["jar"], ""),
        gradle_config("outside", "$PROJECT_DIR$/../other", &["jar"], ""),
    ];
    write(&root, ".idea/workspace.xml", &workspace(&configs.concat()));

    let r = import_from(&root, &[]);

    let legacy = get(&r, "legacy");
    assert_eq!((legacy.command.as_str(), cwd(legacy)), (own_gradlew().as_str(), Some("legacy".into())));
    assert_eq!(legacy.args, s(&["jar"]));
    assert_eq!((get(&r, "root").command.as_str(), cwd(get(&r, "root"))), ("gradle", None));
    assert!(ignored(&r, "legacy").is_empty());
    assert_eq!(ignored(&r, "script"), ["build script ci.gradle"]);
    assert!(get(&r, "outside").extras.local && !legacy.extras.local);
}

#[test]
fn gradle_test_filters_keep_their_text() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let nested = r#"<option name="scriptParameters" value="--tests &quot;shop.Outer$Middle$Inner&quot;" />"#;
    let filters = [
        ("quoted", vec![":test", "--tests", "&quot;shop.CartTest.adds an item&quot;"], ""),
        ("unquoted", vec![":test", "--tests", "shop.CartTest.adds an item"], ""),
        ("apostrophe", vec![":test", "--tests", "shop.CartTest.doesn't add"], ""),
        ("equals", vec![":test", "--tests=&quot;shop.Cart Test&quot;"], ""),
        ("escaped", vec!["run", "--args", r#"&quot;--name \&quot;A B\&quot;&quot;"#], ""),
        ("nested", vec![":test"], nested),
    ];
    let configs: String = filters.iter().map(|(n, tasks, o)| gradle_config(n, "$PROJECT_DIR$", tasks, o)).collect();
    write(&root, ".idea/workspace.xml", &workspace(&configs));

    let r = import_from(&root, &[]);

    assert_eq!(get(&r, "quoted").args, s(&[":test", "--tests", "shop.CartTest.adds an item"]));
    assert_eq!(get(&r, "unquoted").args, get(&r, "quoted").args);
    assert_eq!(get(&r, "apostrophe").args, s(&[":test", "--tests", "shop.CartTest.doesn't add"]));
    assert_eq!(get(&r, "equals").args, s(&[":test", "--tests=shop.Cart Test"]));
    assert_eq!(get(&r, "escaped").args, s(&["run", "--args", r#"--name "A B""#]));
    assert_eq!(get(&r, "nested").args, s(&[":test", "--tests", "shop.Outer$Middle$Inner"]));
    // Test files run with the configuration of all tests, not with one of these.
    assert!(r.imported.iter().all(|c| !c.config.is_test && !c.config.extras.local));
}

/// Gradle reads its own path options from the project directory; what a task gets keeps the full path.
#[test]
fn paths_in_gradle_arguments_and_variables() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "settings.gradle", "");
    // As written after the variable, on Windows too.
    let input = format!("{}/data/in.txt", root.display());
    let configs = [
        gradle_config(
            "relative",
            "$PROJECT_DIR$/app",
            &["jar"],
            r#"<option name="scriptParameters" value="-I init.gradle --include-build $PROJECT_DIR$/tools" />"#,
        ),
        gradle_config("args", "$PROJECT_DIR$", &["run", "--args", "&quot;$PROJECT_DIR$/data/in.txt&quot;"], ""),
        gradle_config(
            "env",
            "$PROJECT_DIR$",
            &["run"],
            r#"<option name="env"><map><entry key="INPUT" value="$PROJECT_DIR$/data/in.txt" /></map></option>"#,
        ),
        gradle_config(
            "variable",
            "$PROJECT_DIR$",
            &["jar"],
            r#"<option name="scriptParameters" value="-I $CI_SCRIPTS$/init.gradle" />"#,
        ),
    ];
    write(&root, ".idea/workspace.xml", &workspace(&configs.concat()));

    let r = import_from(&root, &[]);

    let relative = get(&r, "relative");
    assert_eq!(relative.args, s(&["--project-dir=app", "jar", "-I", "init.gradle", "--include-build", "../tools"]));
    assert!(!relative.extras.local);
    // The folder of this machine stays out of the shared file.
    let args = get(&r, "args");
    assert_eq!((args.args.last(), args.extras.local), (Some(&input), true));
    let env = get(&r, "env");
    assert_eq!((env.env.get("INPUT"), env.extras.local), (Some(&input), true));
    assert_eq!(*reason(&r, "variable"), SkipReason::PathVariable { variable: "$CI_SCRIPTS$".into() });
}

#[test]
fn a_gradle_configuration_running_a_detected_task_is_not_added() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "build.gradle", "plugins { id 'java' }");
    write(&root, GRADLEW, "");
    let isolated = r#"<option name="passParentEnvs" value="false" />"#;
    let configs = [
        gradle_config("shop [test]", "$PROJECT_DIR$", &["test"], ""),
        gradle_config("shop [build]", "$PROJECT_DIR$", &["build"], ""),
        gradle_config("isolated", "$PROJECT_DIR$", &["test"], isolated),
        gradle_config("offline", "$PROJECT_DIR$", &["test", "--offline"], ""),
    ];
    write(&root, ".idea/workspace.xml", &workspace(&configs.concat()));

    let r = import_from(&root, &ide_run::detect(&root));

    assert_eq!(*reason(&r, "shop [test]"), SkipReason::SameAs { existing: "gradle test".into() });
    assert_eq!(*reason(&r, "shop [build]"), SkipReason::SameAs { existing: "gradle build".into() });
    assert!(get(&r, "isolated").is_test);
    assert_eq!(get(&r, "offline").args, s(&["test", "--offline"]));
}

fn step(kind: &str, target: &str, project_dir: Option<&str>) -> BeforeLaunchTask {
    BeforeLaunchTask { kind: kind.into(), target: target.into(), project_dir: project_dir.map(Into::into) }
}

/// Imports the Application "App" of module `api` with `method`, next to the shell script
/// "Migrate" and the compound "All".
fn with_method(method: &str) -> RunImport {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "api/pom.xml", "<project><artifactId>api</artifactId></project>");
    write(
        &root,
        ".idea/workspace.xml",
        &workspace(&format!(
            r#"    <configuration name="App" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="shop.Main" />
      <module name="api" />
      {method}
    </configuration>
    <configuration name="Migrate" type="ShConfigurationType">
      <option name="SCRIPT_TEXT" value="./migrate.sh" />
      <option name="EXECUTE_SCRIPT_FILE" value="false" />
      <method v="2" />
    </configuration>
    <configuration name="All" type="CompoundRunConfigurationType">
      <toRun name="Migrate" type="ShConfigurationType" />
      <method v="2" />
    </configuration>"#
        )),
    );
    import_from(&root, &[])
}

#[test]
fn before_launch_steps_are_imported_in_order() {
    let r = with_method(
        r#"<method v="2">
        <option name="Gradle.BeforeRunTask" enabled="true" tasks="generate :api:classes" externalProjectPath="$PROJECT_DIR$/tools" vmOptions="" scriptParameters="--offline -Pname=&quot;a b&quot;" />
        <option name="Maven.BeforeRunTask" enabled="true" file="$PROJECT_DIR$/pom.xml" goal="clean install -s $PROJECT_DIR$/settings.xml" />
        <option name="Maven.BeforeRunTask" enabled="true" file="$PROJECT_DIR$/api/pom-ci.xml" goal="verify" />
        <option name="RunConfigurationTask" enabled="true" run_configuration_name="Migrate" run_configuration_type="ShConfigurationType" />
        <option name="MakeProject" enabled="true" />
        <option name="Make" enabled="true" />
      </method>"#,
    );
    let app = get(&r, "App");
    assert_eq!(
        app.extras.before_launch,
        [
            step("gradle", "generate :api:classes --offline '-Pname=a b'", Some("tools")),
            step("maven", "clean install -s settings.xml", Some(".")),
            step("maven", "verify -f pom-ci.xml", Some("api")),
            step("run", &get(&r, "Migrate").id, None),
            step("build", "", None),
        ]
    );
    assert!(!app.extras.local);
    // The launch itself does the last one.
    assert_eq!(app.extras.build_policy, None);
    assert!(ignored(&r, "App").is_empty());
}

#[test]
fn the_build_of_a_java_application_follows_its_make_step() {
    let migrate = r#"<option name="RunConfigurationTask" enabled="true" run_configuration_name="Migrate" />"#;
    let gone = r#"<option name="RunConfigurationTask" enabled="true" run_configuration_name="Gone" />"#;
    let make = r#"<option name="Make" enabled="true" />"#;
    let off = r#"<option name="Make" enabled="false" />"#;
    let lenient = r#"<option name="MakeNoErrorCheck" enabled="true" />"#;
    let no_build = Some(BuildPolicy::NoBuild);
    for (method, policy, steps) in [
        (String::new(), None, &[][..]),
        (r#"<method v="2" />"#.to_owned(), no_build, &[]),
        (format!(r#"<method v="2">{migrate}</method>"#), no_build, &["run"]),
        (format!(r#"<method v="2">{off}</method>"#), no_build, &[]),
        (format!(r#"<method v="2">{make}</method>"#), None, &[]),
        (format!(r#"<method v="2">{lenient}</method>"#), Some(BuildPolicy::MakeAndContinueOnErrors), &[]),
        // The script may need the classes: they are built before it as well.
        (format!(r#"<method v="2">{make}{migrate}</method>"#), None, &["build", "run"]),
        // Another build before the script would stop the launch on errors.
        (format!(r#"<method v="2">{lenient}{migrate}</method>"#), Some(BuildPolicy::MakeAndContinueOnErrors), &["run"]),
        // The one that is switched off says nothing about the other.
        (format!(r#"<method v="2">{lenient}{off}</method>"#), Some(BuildPolicy::MakeAndContinueOnErrors), &[]),
        (format!(r#"<method v="2">{off}{make}</method>"#), None, &[]),
        // Before version 2, a default step that isn't listed still runs.
        ("<method />".to_owned(), None, &[]),
        (r#"<method><option name="MakeNoErrorCheck" enabled="false" /></method>"#.to_owned(), None, &[]),
        // The step that needed the classes earlier isn't there.
        (format!(r#"<method v="2">{make}{gone}</method>"#), None, &[]),
        (format!("<method>{migrate}</method>"), None, &["run"]),
        (format!("<method>{off}</method>"), no_build, &[]),
    ] {
        let r = with_method(&method);
        let app = get(&r, "App");
        assert_eq!(app.extras.build_policy, policy, "{method}");
        let kinds: Vec<_> = app.extras.before_launch.iter().map(|t| t.kind.as_str()).collect();
        assert_eq!(kinds, steps, "{method}");
        let reordered = policy == Some(BuildPolicy::MakeAndContinueOnErrors) && !steps.is_empty();
        assert_eq!(!ignored(&r, "App").is_empty(), reordered || method.contains("Gone"), "{method}");
    }
}

#[test]
fn before_launch_steps_without_an_equivalent_are_named() {
    let r = with_method(
        r#"<method v="2">
        <option name="ToolBeforeRunTask" enabled="true" actionId="Tool_External Tools_lint" />
        <option name="BuildArtifacts" enabled="false" />
        <option name="RunConfigurationTask" enabled="true" run_configuration_name="Gone" />
        <option name="RunConfigurationTask" enabled="true" run_configuration_name="All" />
        <option name="Maven.BeforeRunTask" enabled="true" file="$OTHER_DIR$/pom.xml" goal="install" />
        <option name="Maven.BeforeRunTask" enabled="true" file="$USER_HOME$/other/pom.xml" goal="install" />
        <option name="Gradle.BeforeRunTask" enabled="true" tasks="build" externalProjectPath="$PROJECT_DIR$" vmOptions="-Xmx2g" />
        <option name="Gradle.BeforeRunTask" enabled="true" tasks="publish" externalProjectPath="$PROJECT_DIR$" scriptParameters="-Prepo=$OTHER_DIR$ --dry-run" />
        <option name="Gradle.BeforeRunTask" enabled="true" tasks="" externalProjectPath="$PROJECT_DIR$" />
      </method>"#,
    );
    // The configuration itself is imported, whatever its steps use.
    assert!(get(&r, "App").extras.before_launch.is_empty());
    // The home folder was in a step that is gone.
    assert!(!get(&r, "App").extras.local);
    assert_eq!(
        ignored(&r, "App"),
        [
            "before launch ('All')",
            "before launch ('Gone')",
            "before launch (Gradle.BeforeRunTask)",
            "before launch (Maven.BeforeRunTask)",
            "before launch (ToolBeforeRunTask)",
        ]
    );
}

#[test]
fn an_npm_script_before_launch_is_a_command_in_the_same_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    write(&root, "package.json", r#"{"scripts":{"build":"tsc","start":"node ."}}"#);
    write(&root, "web/package.json", r#"{"scripts":{"build":"vite build"}}"#);
    let npm = |package: &str, arguments: &str, envs: &str| {
        format!(
            r#"<option name="NpmBeforeRunTask" enabled="true">
          <package-json value="$PROJECT_DIR$/{package}" />
          <command value="run" />
          <scripts><script value="build" /></scripts>
          <arguments value="{arguments}" />
          <node-interpreter value="project" />
          <envs>{envs}</envs>
        </option>"#
        )
    };
    let config = |name: &str, step: &str| {
        run_file(
            name,
            &format!(
                r#"<configuration name="NAME" type="js.build_tools.npm" factoryName="npm">
      <package-json value="$PROJECT_DIR$/package.json" />
      <command value="run" />
      <scripts><script value="start" /></scripts>
      <node-interpreter value="project" />
      <envs />
      <method v="2">{step}</method>
    </configuration>"#
            ),
        )
    };
    write(&root, ".run/a.run.xml", &config("Same", &npm("package.json", "--mode ci", "")));
    write(&root, ".run/b.run.xml", &config("Folder", &npm("web/package.json", "", "")));
    write(&root, ".run/c.run.xml", &config("Variables", &npm("package.json", "", r#"<env name="CI" value="1" />"#)));
    write(&root, ".run/d.run.xml", &config("Plain", ""));
    // Each shell quotes in its own way.
    write(&root, ".run/g.run.xml", &config("Path", &npm("package.json", "--config $PROJECT_DIR$/ci.json", "")));
    write(&root, ".run/e.run.xml", &config("Pipe", &npm("package.json", "--grep=unit|api", "")));

    let r = import_from(&root, &[]);
    assert_eq!(ignored(&r, "Folder"), ["before launch (NpmBeforeRunTask)"]);
    assert_eq!(ignored(&r, "Variables"), ["before launch (NpmBeforeRunTask)"]);
    assert_eq!(ignored(&r, "Pipe"), ["before launch (NpmBeforeRunTask)"]);
    assert_eq!(ignored(&r, "Path"), ["before launch (NpmBeforeRunTask)"]);

    let mut start = get(&r, "Plain").clone();
    start.name = "start".into();
    // The detected `start` runs the same command, but not the step before it.
    let r = import_from(&root, &[start]);
    assert!(matches!(reason(&r, "Plain"), SkipReason::SameAs { .. }));
    let same = get(&r, "Same");
    assert_eq!(same.extras.before_launch, [step("command", "npm run build --mode ci", None)]);
    // Only a Java application builds itself.
    assert_eq!(same.extras.build_policy, None);
}

#[test]
fn a_step_starts_the_configuration_of_its_type_and_project() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let script = |name: &str, text: &str, method: &str| {
        run_file(
            name,
            &format!(
                r#"<configuration name="NAME" type="ShConfigurationType">
      <option name="SCRIPT_TEXT" value="{text}" />
      <option name="EXECUTE_SCRIPT_FILE" value="false" />
      <method v="2">{method}</method>
    </configuration>"#
            ),
        )
    };
    let run = |name: &str, ty: &str| {
        format!(
            r#"<option name="RunConfigurationTask" enabled="true" run_configuration_name="{name}" run_configuration_type="{ty}" />"#
        )
    };
    let sh = "ShConfigurationType";
    // An npm configuration named "web" lost its name to this one: it must not start itself.
    write(&root, ".run/a.run.xml", &script("web", "./web.sh", &run("web", "js.build_tools.npm")));
    write(&root, ".run/b.run.xml", &script("build", "./build.sh", ""));
    write(&root, ".run/c.run.xml", &script("api", "./api.sh", &run("build", sh)));
    write(&root, "other/.run/a.run.xml", &script("build", "./other.sh", ""));
    write(&root, "other/.run/b.run.xml", &script("other", "./serve.sh", &run("build", sh)));
    // "home" stays on this machine, and so does what starts it, at any distance.
    write(&root, ".run/d.run.xml", &script("second", "./2.sh", &run("first", sh)));
    write(&root, ".run/e.run.xml", &script("first", "./1.sh", &run("home", sh)));
    write(&root, ".run/f.run.xml", &script("home", "$USER_HOME$/db.sh", ""));
    let all =
        r#"<configuration name="NAME" type="CompoundRunConfigurationType"><toRun name="first" /></configuration>"#;
    write(&root, ".run/g.run.xml", &run_file("all", all));

    let r = import_from(&root, &[]);
    assert_eq!(ignored(&r, "web"), ["before launch ('web')"]);
    assert_eq!(get(&r, "api").extras.before_launch, [step("run", &get(&r, "build").id, None)]);
    assert_eq!(ignored(&r, "other"), ["before launch ('build')"]);
    assert_eq!(get(&r, "second").extras.before_launch, [step("run", &get(&r, "first").id, None)]);
    let local = |name: &str| get(&r, name).extras.local;
    assert!(local("home") && local("first") && local("second") && local("all"));
    assert!(!local("api") && !local("web"));

    // The project's own "build" is something else than the script of that name.
    let mut build = get(&r, "build").clone();
    assert_eq!(ignored(&import_from(&root, &[build.clone()]), "api"), <[String; 0]>::default());
    build.kind = "npm".into();
    assert_eq!(ignored(&import_from(&root, &[build]), "api"), ["before launch ('build')"]);
}

#[test]
fn paths_in_build_steps_are_relative_to_where_the_tool_runs() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap().join("my shop");
    write(&root, "settings.gradle.kts", "include(\"api\")");
    let import_step = |step: &str| {
        let config = format!(
            r#"<configuration name="NAME" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="shop.Main" />
      <method v="2">{step}</method>
    </configuration>"#
        );
        write(&root, ".run/App.run.xml", &run_file("App", &config));
        get(&import_from(&root, &[]), "App").extras.clone()
    };

    // Gradle runs a subproject's task in the folder of the build.
    let app = import_step(
        r#"<option name="Gradle.BeforeRunTask" enabled="true" tasks="test --tests 'shop.Money'" externalProjectPath="$PROJECT_DIR$/api" scriptParameters="-I $PROJECT_DIR$/init.gradle" />"#,
    );
    assert_eq!(app.before_launch, [step("gradle", "test --tests shop.Money -I init.gradle", Some("api"))]);
    assert!(!app.local);

    // A path inside a word stays this machine's.
    let app = import_step(
        r#"<option name="Maven.BeforeRunTask" enabled="true" file="$PROJECT_DIR$/pom.xml" goal="verify -Dconfig=$PROJECT_DIR$/ci.xml" />"#,
    );
    let goal = format!("verify '-Dconfig={}/ci.xml'", root.to_string_lossy());
    assert_eq!(app.before_launch, [step("maven", &goal, Some("."))]);
    assert!(app.local);
}
