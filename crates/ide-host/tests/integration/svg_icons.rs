//! An SVG file the user picks as a main toolbar icon is read like a plugin's icon: size-checked
//! and sanitised, so markup that could run or fetch anything never reaches the UI.

use ide_core::NullSink;
use ide_host::ops::bytes::fs_read_svg_icon;
use ide_host::{Host, HostConfig};
use std::sync::Arc;

#[test]
fn svg_icons_are_sanitised_and_size_checked() {
    let tmp = tempfile::tempdir().unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _guard = runtime.enter();
    let host = Host::new(HostConfig {
        config_dir: tmp.path().join("config"),
        data_dir: tmp.path().join("data"),
        local_data_dir: tmp.path().join("data"),
        languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
        syntax: Arc::default(),
        sink_for: Box::new(|_| Arc::new(NullSink)),
        owner: |w| w,
        runtime: runtime.handle().clone(),
        project_environment: false,
    });
    let read = |name: &str, svg: &str| {
        let path = tmp.path().join(name);
        std::fs::write(&path, svg).unwrap();
        runtime.block_on(fs_read_svg_icon(&host, path))
    };

    let icon = read(
        "icon.svg",
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1h14v14H1z"/></svg>"#,
    )
    .unwrap();
    assert!(icon.contains("<path"), "{icon}");
    let handler =
        read("handler.svg", r#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><path d="M1 1h1"/></svg>"#);
    assert!(handler.map_or(true, |svg| !svg.contains("onload")));
    assert!(read("script.svg", r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#).is_err());
    let large = format!(r#"<svg xmlns="http://www.w3.org/2000/svg"><!--{}--></svg>"#, "x".repeat(17 << 10));
    assert!(read("large.svg", &large).is_err());
    assert!(runtime.block_on(fs_read_svg_icon(&host, tmp.path().join("missing.svg"))).is_err());
    assert!(runtime.block_on(fs_read_svg_icon(&host, tmp.path().to_path_buf())).is_err());
    #[cfg(unix)]
    {
        let fifo = tmp.path().join("fifo.svg");
        assert!(std::process::Command::new("mkfifo").arg(&fifo).status().unwrap().success());
        assert!(runtime.block_on(fs_read_svg_icon(&host, fifo)).is_err());
    }
}
