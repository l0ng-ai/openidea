//! The Plots tool window: figures saved by Python and R (see
//! [`ide_run::plots`]) reach the window as [`IdeEvent::PlotAdded`].
use crate::Host;
use crate::project::Project;
use ide_command::command;
use ide_core::{IdeEvent, IdeResult, SharedSink};
use ide_run::plots::Plots;
use notify::event::{AccessKind, AccessMode, EventKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The backend and plots folder for a Python or R run of `project`, installed and watched on first use
/// (off the async runtime: the first use empties the folder); `None` when Settings › Python turns
/// the tool window off.
pub(crate) async fn prepare(host: &Host, project: &Arc<Project>) -> Option<Plots> {
    if !project.settings.effective().languages.python.show_plots_in_tool_window {
        return None;
    }
    let plots = Plots { backend: host.local_data_dir.join("matplotlib-backend"), dir: project.cache_dir.join("plots") };
    let (project, target) = (project.clone(), plots.clone());
    let ready = super::blocking_value(move || {
        ide_run::plots::install(&target.backend).and_then(|()| watch(&project, &target.dir))
    })
    .await;
    match ready {
        Ok(Ok(())) => Some(plots),
        Ok(Err(e)) => {
            tracing::warn!("cannot set up the Plots tool window in {}: {e}", plots.dir.display());
            None
        }
        Err(e) => {
            tracing::warn!("cannot set up the Plots tool window: {}", e.message);
            None
        }
    }
}

fn watch(project: &Project, dir: &Path) -> io::Result<()> {
    let mut slot = project.plots_watch.lock();
    if slot.is_some() {
        return Ok(());
    }
    // Figures of an earlier session are not shown again.
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir)?;
    *slot = Some(watch_dir(dir, project.sink.clone())?);
    Ok(())
}

/// Sends `PlotAdded` for each finished figure in `dir`. A file can be reported more than once
/// (created, renamed, modified); the window lists each path once.
fn watch_dir(dir: &Path, sink: SharedSink) -> io::Result<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        // On Linux reading the PNG trailer can itself generate access events.
        if event.kind.is_access() && event.kind != EventKind::Access(AccessKind::Close(AccessMode::Write)) {
            return;
        }
        for path in event.paths {
            if is_plot(&path) && ready(&path) {
                sink.emit(IdeEvent::PlotAdded { path: path.to_string_lossy().into_owned() });
            }
        }
    })
    .map_err(io::Error::other)?;
    watcher.watch(dir, RecursiveMode::NonRecursive).map_err(io::Error::other)?;
    Ok(watcher)
}

/// A native watcher can miss the last write or be unavailable in a sandbox. Reconcile only
/// this run's pages on exit, in device/page order. The tool window deduplicates by path.
pub(super) fn on_r_exit(dir: PathBuf, prefix: String, plots: SharedSink, run: SharedSink) -> SharedSink {
    Arc::new(move |event| {
        if matches!(event, IdeEvent::RunExited { .. }) {
            for path in completed_pages(&dir, &prefix) {
                plots.emit(IdeEvent::PlotAdded { path: path.to_string_lossy().into_owned() });
            }
        }
        run.emit(event);
    })
}

fn completed_pages(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut pages: Vec<_> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(prefix))
        .map(|entry| entry.path())
        .filter(|path| is_plot(path) && ready(path))
        .collect();
    pages.sort();
    pages
}

// Matplotlib renames a completed file into place. R's png() writes each page directly;
// wait for its final IEND chunk instead of guessing when the file has stopped growing.
fn ready(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    if !path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("r-")) {
        return true;
    }
    const IEND: &[u8; 12] = b"\0\0\0\0IEND\xae\x42\x60\x82";
    let Ok(mut file) = std::fs::File::open(path) else { return false };
    let mut end = [0; IEND.len()];
    file.seek(SeekFrom::End(-(IEND.len() as i64))).is_ok() && file.read_exact(&mut end).is_ok() && &end == IEND
}

fn is_plot(path: &Path) -> bool {
    path.extension().is_some_and(|e| e == "png")
        && path.file_name().is_some_and(|n| !n.to_string_lossy().starts_with('.'))
}

/// Deletes figures the Plots tool window dropped; only figures in this project's plots folder.
#[command(trust = always)]
pub async fn plots_delete(host: &Host, window: &str, paths: Vec<PathBuf>) -> IdeResult<()> {
    let dir = host.project(window)?.cache_dir.join("plots");
    super::blocking_value(move || delete(&dir, &paths)).await
}

/// Paths are compared canonicalized: the watcher reports real paths, and the cache folder may be
/// reached through a symlink.
fn delete(dir: &Path, paths: &[PathBuf]) {
    let Ok(dir) = ide_core::canonicalize(dir) else { return };
    let in_dir = |p: &Path| p.parent().and_then(|d| ide_core::canonicalize(d).ok()).is_some_and(|d| d == dir);
    for path in paths.iter().filter(|p| is_plot(p) && in_dir(p)) {
        let _ = std::fs::remove_file(path);
    }
}

ide_command::domain!(
    plots:
    plots_delete,
);

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn only_finished_pngs_are_plots() {
        assert!(is_plot(Path::new("/c/plots/1-2-0.png")));
        assert!(!is_plot(Path::new("/c/plots/.1-2-0.png")));
        assert!(!is_plot(Path::new("/c/plots/notes.txt")));
    }

    #[test]
    fn an_r_page_is_ready_only_after_its_last_chunk() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("r-test-001.png");
        let mut data = io::Cursor::new(Vec::new());
        image::RgbaImage::new(2, 2).write_to(&mut data, image::ImageFormat::Png).unwrap();
        let png = data.into_inner();
        std::fs::write(&path, &png[..png.len() - 1]).unwrap();
        assert!(!ready(&path));
        std::fs::write(tmp.path().join("r-other-001.png"), &png).unwrap();
        assert!(completed_pages(tmp.path(), "r-test-").is_empty());
        let next = tmp.path().join("r-test-002.png");
        std::fs::write(&next, &png).unwrap();
        std::fs::write(&path, png).unwrap();
        assert_eq!(completed_pages(tmp.path(), "r-test-"), [path, next]);
    }

    #[cfg(unix)]
    #[test]
    fn deletes_only_finished_figures_in_the_plots_folder_through_a_symlink() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        std::fs::create_dir_all(real.join("plots")).unwrap();
        std::fs::create_dir_all(real.join("other")).unwrap();
        std::os::unix::fs::symlink(&real, tmp.path().join("link")).unwrap();
        let files = [real.join("plots/1-2-0.png"), real.join("plots/.1-2-1.png"), real.join("other/1-2-2.png")];
        for f in &files {
            std::fs::write(f, b"png").unwrap();
        }
        let reported: Vec<_> = files.iter().map(|f| ide_core::canonicalize(f).unwrap()).collect();
        delete(&tmp.path().join("link/plots"), &reported);
        assert_eq!(files.map(|f| f.exists()), [false, true, true]);
    }

    #[test]
    fn reports_a_figure_once_it_is_renamed_into_place() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = ide_core::canonicalize(tmp.path()).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let sink: SharedSink = Arc::new(move |e: IdeEvent| {
            let _ = tx.send(e);
        });
        let _watch = watch_dir(&dir, sink).unwrap();
        std::fs::write(dir.join(".1-2-0.png"), b"png").unwrap();
        std::fs::rename(dir.join(".1-2-0.png"), dir.join("1-2-0.png")).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut seen = Vec::new();
        while Instant::now() < deadline {
            if let Ok(IdeEvent::PlotAdded { path }) = rx.recv_timeout(Duration::from_millis(200)) {
                seen.push(path);
            } else if !seen.is_empty() {
                break;
            }
        }
        assert!(!seen.is_empty(), "no PlotAdded event");
        assert!(seen.iter().all(|p| p.ends_with("1-2-0.png") && !p.ends_with(".1-2-0.png")), "{seen:?}");
    }
}
