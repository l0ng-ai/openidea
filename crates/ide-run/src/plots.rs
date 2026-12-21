//! Python's matplotlib backend and R's startup profile save figures as PNGs in the project's
//! watched plots folder. Only runs with the Plots tool window enabled use these hooks.
//!
//! The Python backend is found through `PYTHONPATH`, as PyCharm's is: a child process that drops `PYTHONPATH`
//! (`python -I`, a replaced environment) but keeps `MPLBACKEND` cannot import it.
use ide_core::IdeResult;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

/// The backend's module name (`MPLBACKEND=module://<MODULE>`).
pub const MODULE: &str = "openidea_matplotlib_backend";

const FILE: (&str, &str) = ("openidea_matplotlib_backend.py", include_str!("plots/openidea_matplotlib_backend.py"));
const R_PROFILE: (&str, &str) = ("openidea.R", include_str!("plots/openidea.R"));

/// Where the backend is installed and the folder it saves figures in.
#[derive(Clone, Debug)]
pub struct Plots {
    pub backend: PathBuf,
    pub dir: PathBuf,
}

/// Install both hooks in the same directory, leaving unchanged files alone.
pub fn install(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    for (name, text) in [FILE, R_PROFILE] {
        let path = dir.join(name);
        if !std::fs::read_to_string(&path).is_ok_and(|current| current == text) {
            std::fs::write(path, text)?;
        }
    }
    Ok(())
}

/// Preserve an explicit startup file. Otherwise R can resolve the project or home profile
/// itself, with the run's actual working directory and home.
pub fn add_r(env: &mut BTreeMap<String, String>, plots: &Plots, inherit_in: Option<&Path>) {
    let profile = plots.backend.join(R_PROFILE.0).to_string_lossy().into_owned();
    let previous = env.remove("R_PROFILE_USER").or_else(|| {
        let value = ide_core::process::host_var_os_in(inherit_in?, "R_PROFILE_USER")?;
        Some(value.to_string_lossy().into_owned())
    });
    if let Some(previous) = previous.filter(|p| p != &profile) {
        env.insert("OPENIDEA_R_PROFILE_USER".into(), previous);
    }
    env.insert("R_PROFILE_USER".into(), profile);
    env.insert("OPENIDEA_PLOTS_DIR".into(), plots.dir.to_string_lossy().into_owned());
}

/// Points matplotlib at the backend, unless the run's environment already sets `MPLBACKEND`.
/// `inherit_in`: the folder the run starts in when it inherits the IDE's environment; what it
/// inherits there (the login shell's and the project's `.envrc` variables too) counts.
pub fn add(env: &mut BTreeMap<String, String>, plots: &Plots, inherit_in: Option<&Path>) -> IdeResult<()> {
    if env.contains_key("MPLBACKEND")
        || inherit_in.is_some_and(|dir| ide_core::process::host_var_os_in(dir, "MPLBACKEND").is_some())
    {
        return Ok(());
    }
    crate::python_path::extend(env, std::slice::from_ref(&plots.backend), inherit_in.is_some())?;
    env.insert("MPLBACKEND".into(), format!("module://{MODULE}"));
    env.insert("OPENIDEA_PLOTS_DIR".into(), plots.dir.to_string_lossy().into_owned());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn plots(root: &Path) -> Plots {
        Plots { backend: root.join("backend"), dir: root.join("plots") }
    }

    #[test]
    fn installs_the_backend_and_leaves_a_users_backend_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let plots = plots(tmp.path());
        install(&plots.backend).unwrap();
        install(&plots.backend).unwrap();
        assert_eq!(std::fs::read_to_string(plots.backend.join(FILE.0)).unwrap(), FILE.1);

        let mut env = BTreeMap::from([("PYTHONPATH".into(), "/src".into())]);
        add(&mut env, &plots, None).unwrap();
        assert_eq!(env["MPLBACKEND"], "module://openidea_matplotlib_backend");
        assert_eq!(env["OPENIDEA_PLOTS_DIR"], plots.dir.to_string_lossy());
        let path: Vec<_> = std::env::split_paths(&env["PYTHONPATH"]).collect();
        assert_eq!(path, [plots.backend.clone(), PathBuf::from("/src")]);

        let own = BTreeMap::from([("MPLBACKEND".into(), "Agg".into())]);
        let mut env = own.clone();
        add(&mut env, &plots, Some(tmp.path())).unwrap();
        assert_eq!(env, own);
    }

    /// A backend the run inherits (here the project's `.envrc`) wins over the Plots backend.
    #[test]
    fn leaves_an_inherited_backend_alone() {
        if std::env::var_os("MPLBACKEND").is_some() {
            eprintln!("skipped: this process sets MPLBACKEND");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let plots = plots(tmp.path());
        let project = tmp.path().join("project");
        ide_core::project_env::set(&project, vec![("MPLBACKEND".into(), Some("Agg".into()))]);
        let mut env = BTreeMap::new();
        add(&mut env, &plots, Some(&project.join("src"))).unwrap();
        ide_core::project_env::remove(&project);
        assert!(env.is_empty(), "{env:?}");
    }

    #[test]
    fn r_injects_only_its_own_profile_and_preserves_the_previous_one() {
        let tmp = tempfile::tempdir().unwrap();
        let plots = plots(tmp.path());
        install(&plots.backend).unwrap();
        let profile = plots.backend.join(R_PROFILE.0);
        assert_eq!(std::fs::read_to_string(&profile).unwrap(), R_PROFILE.1);

        let mut env = BTreeMap::from([("R_PROFILE_USER".into(), "custom.R".into())]);
        add_r(&mut env, &plots, None);
        assert_eq!(env["R_PROFILE_USER"], profile.to_string_lossy());
        assert_eq!(env["OPENIDEA_R_PROFILE_USER"], "custom.R");
        assert_eq!(env["OPENIDEA_PLOTS_DIR"], plots.dir.to_string_lossy());
        assert!(!env.contains_key("MPLBACKEND"));
    }

    fn run_r(plots: &Plots, cwd: &Path, home: &Path, script: &str) {
        let mut env = BTreeMap::new();
        add_r(&mut env, plots, None);
        let out = Command::new("Rscript")
            .args(["--no-environ", "--no-site-file", "-e", script])
            .current_dir(cwd)
            .env("HOME", home)
            .env("R_USER", home)
            .env_remove("OPENIDEA_R_PROFILE_USER")
            .envs(env)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    #[test]
    fn r_sources_the_project_or_home_profile_and_respects_explicit_devices() {
        if Command::new("Rscript").arg("--version").output().is_err() {
            eprintln!("skipped: Rscript not found");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let cwd = home.join("my project");
        let plots = plots(home);
        install(&plots.backend).unwrap();
        std::fs::create_dir_all(&plots.dir).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(home.join(".Rprofile"), "from_home <- TRUE\n").unwrap();
        std::fs::write(cwd.join(".Rprofile"), "from_project <- TRUE\n").unwrap();
        run_r(
            &plots,
            &cwd,
            home,
            r#"
            stopifnot(from_project, !exists("from_home"))
            pdf("export.pdf"); plot(1:3); dev.off()
            png("export.png"); plot(3:1); dev.off()
        "#,
        );
        for file in ["export.pdf", "export.png"] {
            assert!(cwd.join(file).metadata().unwrap().len() > 0);
        }
        assert!(std::fs::read_dir(&plots.dir).unwrap().next().is_none());
        std::fs::remove_file(cwd.join(".Rprofile")).unwrap();
        run_r(&plots, &cwd, home, "stopifnot(from_home)");
    }

    #[test]
    #[ignore = "requires Rscript and ggplot2"]
    fn r_saves_base_and_ggplot_pages_on_page_change_and_exit() {
        let tmp = tempfile::tempdir().unwrap();
        let plots = plots(tmp.path());
        install(&plots.backend).unwrap();
        std::fs::create_dir_all(&plots.dir).unwrap();
        run_r(
            &plots,
            tmp.path(),
            tmp.path(),
            r#"
            plot(1:4)
            abline(0, 1)
            library(ggplot2)
            print(ggplot(mtcars, aes(wt, mpg)) + geom_point())
            # Page one has already been flushed, before R closes the device at exit.
            stopifnot(length(list.files("plots", pattern = "-001[.]png$")) == 1L)
        "#,
        );
        let mut paths: Vec<_> = std::fs::read_dir(&plots.dir).unwrap().map(|e| e.unwrap().path()).collect();
        paths.sort();
        assert_eq!(paths.len(), 2, "{paths:?}");
        for (i, path) in paths.iter().enumerate() {
            assert!(path.to_string_lossy().ends_with(&format!("-{:03}.png", i + 1)));
            assert!(std::fs::read(path).unwrap().starts_with(b"\x89PNG\r\n\x1a\n"));
        }
        assert!(!tmp.path().join("Rplots.pdf").exists());
    }

    /// Runs the real backend when this machine's `python3` has matplotlib (skipped otherwise).
    #[test]
    fn the_backend_saves_each_shown_figure_once() {
        let python = if cfg!(windows) { "python" } else { "python3" };
        if !Command::new(python).args(["-c", "import matplotlib"]).output().is_ok_and(|o| o.status.success()) {
            eprintln!("skipped: no matplotlib for {python}");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let plots = plots(tmp.path());
        install(&plots.backend).unwrap();
        let mut env = BTreeMap::new();
        add(&mut env, &plots, None).unwrap();
        let script = r"
import os
from pathlib import Path
import matplotlib.pyplot as plt

plt.plot([1, 2]); plt.figure(); plt.plot([2, 1])
directory = Path(os.environ['OPENIDEA_PLOTS_DIR'])
directory.touch()
try:
    plt.show()
except FileExistsError:
    pass
else:
    raise AssertionError('expected a file in place of the plots directory to block the save')
directory.unlink()
plt.show()
f = plt.figure(); plt.plot([3, 1]); f.show()
plt.show()
print(plt.get_backend())
";
        let out = Command::new(python).args(["-c", script]).envs(&env).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "module://openidea_matplotlib_backend");
        let mut names: Vec<String> =
            std::fs::read_dir(&plots.dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
        names.sort();
        // Two figures, then the third once: `f.show()` saved it and `plt.show()` doesn't again.
        assert_eq!(names.len(), 3, "{names:?}");
        assert!(names.iter().all(|n| n.ends_with(".png") && !n.starts_with('.')), "{names:?}");
    }
}
