//! Content-addressed PNG render cache keyed by `sha256(resources + config + engine version)`.

use crate::compose::ComposeRenderConfig;
use crate::worker::{PreviewDiagnostic, PreviewViewInfo, RenderConfig};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use specta::Type;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Files up to this size are hashed by full byte content; larger binary assets hash by metadata.
const INLINE_HASH_LIMIT_BYTES: u64 = 256 * 1024;

/// Summary of disk space held by the Android preview PNG cache.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub files: u64,
    pub bytes: u64,
}

/// Sidecar metadata stored alongside `<key>.png` so cache hits keep dimensions and diagnostics.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheMeta {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub diagnostics: Vec<PreviewDiagnostic>,
    #[serde(default)]
    pub view_infos: Vec<PreviewViewInfo>,
}

/// Resolved cache hit containing the PNG path and its sidecar metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CachedRender {
    pub png_path: PathBuf,
    pub meta: CacheMeta,
}

/// Per-project PNG cache directory under `<data_dir>/android-preview/cache/<project-hash>/`.
#[derive(Clone, Debug)]
pub struct PreviewCache {
    root: PathBuf,
}

impl PreviewCache {
    /// Root cache directory shared across all projects (`<data_dir>/android-preview/cache`).
    pub fn base_dir(data_dir: &Path) -> PathBuf {
        data_dir.join("android-preview").join("cache")
    }

    /// Project-scoped cache folder derived from `project_root`.
    pub fn for_project(data_dir: &Path, project_root: &Path) -> Self {
        let canonical = ide_core::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
        let mut hasher = Sha256::new();
        hasher.update(canonical.to_string_lossy().as_bytes());
        let project_hash = hex::encode(hasher.finalize());
        Self { root: Self::base_dir(data_dir).join(&project_hash[..16]) }
    }

    /// Directory where this project's cached PNGs live.
    pub fn dir(&self) -> &Path {
        &self.root
    }

    /// Computes a fast fingerprint of compiled module `.class` outputs and classpath jars/dirs
    /// (path + size + mtime) so both the PNG cache and the worker's `ProjectClassLoader`
    /// invalidate immediately after recompilation.
    pub fn fingerprint_classpath(class_dirs: &[PathBuf], classpath: &[PathBuf]) -> String {
        let mut hasher = Sha256::new();
        for (idx, dir) in class_dirs.iter().enumerate() {
            hash_str(&mut hasher, &format!("class-dir-{idx}"), &dir.to_string_lossy());
            hash_dir_metadata(&mut hasher, dir);
        }
        for (idx, entry) in classpath.iter().enumerate() {
            hash_str(&mut hasher, &format!("cp-{idx}"), &entry.to_string_lossy());
            if let Ok(meta) = std::fs::metadata(entry) {
                if meta.is_file() {
                    let nanos = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map_or(0u128, |d| d.as_nanos());
                    hasher.update(meta.len().to_le_bytes());
                    hasher.update(nanos.to_le_bytes());
                } else if meta.is_dir() && !class_dirs.contains(entry) {
                    let nanos = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map_or(0u128, |d| d.as_nanos());
                    hasher.update(nanos.to_le_bytes());
                }
            }
        }
        hex::encode(hasher.finalize())
    }

    /// Computes a deterministic SHA-256 key covering the engine version, layout XML,
    /// merged resource directories, manifests, and render configuration.
    pub fn compute_key(
        engine_version: &str,
        layout_file: &Path,
        res_dirs: &[PathBuf],
        manifest_paths: &[PathBuf],
        config: &RenderConfig,
    ) -> IdeResult<String> {
        Self::compute_xml_key(engine_version, layout_file, res_dirs, &[], &[], manifest_paths, "", config)
    }

    /// Computes a deterministic SHA-256 key for XML layout rendering including optional
    /// external AAR `res/` dirs, `assets/` dirs, and Gradle classpath fingerprint.
    #[allow(clippy::too_many_arguments)]
    pub fn compute_xml_key(
        engine_version: &str,
        layout_file: &Path,
        res_dirs: &[PathBuf],
        aar_res_dirs: &[PathBuf],
        asset_dirs: &[PathBuf],
        manifest_paths: &[PathBuf],
        classpath_fingerprint: &str,
        config: &RenderConfig,
    ) -> IdeResult<String> {
        let mut hasher = Sha256::new();
        hash_str(&mut hasher, "kind", "xml");
        hash_str(&mut hasher, "engine", engine_version);
        let cfg_json = serde_json::to_string(config).map_err(|e| IdeError::internal(e.to_string()))?;
        hash_str(&mut hasher, "config", &cfg_json);

        let norm_layout = ide_core::canonicalize(layout_file).unwrap_or_else(|_| layout_file.to_path_buf());
        hash_str(&mut hasher, "layout-path", &norm_layout.to_string_lossy());
        let layout_bytes = std::fs::read(&norm_layout)?;
        hash_bytes(&mut hasher, "layout-bytes", &layout_bytes);

        hash_common_inputs(&mut hasher, res_dirs, aar_res_dirs, asset_dirs, manifest_paths, classpath_fingerprint)?;
        Ok(hex::encode(hasher.finalize()))
    }

    /// Computes a deterministic SHA-256 key for Jetpack Compose `@Preview` rendering covering
    /// engine version, FQCN, method, config, resources, AAR resources, assets, and compiled classpath.
    #[allow(clippy::too_many_arguments)]
    pub fn compute_compose_key(
        engine_version: &str,
        fqcn: &str,
        method: &str,
        res_dirs: &[PathBuf],
        aar_res_dirs: &[PathBuf],
        asset_dirs: &[PathBuf],
        manifest_paths: &[PathBuf],
        classpath_fingerprint: &str,
        config: &ComposeRenderConfig,
    ) -> IdeResult<String> {
        let mut hasher = Sha256::new();
        hash_str(&mut hasher, "kind", "compose");
        hash_str(&mut hasher, "engine", engine_version);
        hash_str(&mut hasher, "fqcn", fqcn);
        hash_str(&mut hasher, "method", method);
        let cfg_json = serde_json::to_string(config).map_err(|e| IdeError::internal(e.to_string()))?;
        hash_str(&mut hasher, "config", &cfg_json);

        hash_common_inputs(&mut hasher, res_dirs, aar_res_dirs, asset_dirs, manifest_paths, classpath_fingerprint)?;
        Ok(hex::encode(hasher.finalize()))
    }

    /// Deterministic PNG path for `key`.
    pub fn path_for(&self, key: &str) -> PathBuf {
        self.root.join(format!("{key}.png"))
    }

    /// Sidecar metadata path for `key`.
    pub fn meta_path_for(&self, key: &str) -> PathBuf {
        self.root.join(format!("{key}.json"))
    }

    /// Writes the sidecar metadata for a freshly rendered cache entry.
    pub fn write_meta(&self, key: &str, meta: &CacheMeta) -> IdeResult<()> {
        self.ensure_dir()?;
        let text = serde_json::to_string(meta).map_err(|e| IdeError::internal(e.to_string()))?;
        std::fs::write(self.meta_path_for(key), text)?;
        Ok(())
    }

    /// Returns the cached PNG path and metadata when present and non-empty.
    pub fn lookup(&self, key: &str) -> Option<CachedRender> {
        let png_path = self.path_for(key);
        let valid_png = std::fs::metadata(&png_path).ok().is_some_and(|m| m.is_file() && m.len() > 0);
        if !valid_png {
            return None;
        }
        let meta = std::fs::read_to_string(self.meta_path_for(key))
            .ok()
            .and_then(|s| serde_json::from_str::<CacheMeta>(&s).ok())?;
        Some(CachedRender { png_path, meta })
    }

    /// Ensures the project cache directory exists.
    pub fn ensure_dir(&self) -> IdeResult<()> {
        std::fs::create_dir_all(&self.root)?;
        Ok(())
    }

    /// Evicts all but `keep` and the `max_others` newest other `.png` files (and their `.json` sidecars).
    /// `keep` is named because it can look older than the rest after the clock is set back.
    pub fn prune(&self, keep: &Path, max_others: usize) {
        let Ok(entries) = std::fs::read_dir(&self.root) else { return };
        let mut pngs: Vec<(PathBuf, std::time::SystemTime)> = entries
            .flatten()
            .filter_map(|e| {
                let path = e.path();
                if path == keep || path.extension().and_then(|x| x.to_str()) != Some("png") {
                    return None;
                }
                let mtime = e.metadata().ok()?.modified().unwrap_or(UNIX_EPOCH);
                Some((path, mtime))
            })
            .collect();
        if pngs.len() <= max_others {
            return;
        }
        pngs.sort_by_key(|a| std::cmp::Reverse(a.1));
        for (path, _) in pngs.into_iter().skip(max_others) {
            let _ = std::fs::remove_file(&path);
            // Older versions wrote a `.json` next to each PNG.
            let _ = std::fs::remove_file(path.with_extension("json"));
        }
    }

    /// Counts cached files and total bytes across all projects under `data_dir`.
    pub fn stats(data_dir: &Path) -> CacheStats {
        let base = Self::base_dir(data_dir);
        let mut stats = CacheStats::default();
        collect_stats(&base, &mut stats);
        stats
    }

    /// Clears all cached preview PNGs across projects and returns the removed counts.
    pub fn clear_all(data_dir: &Path) -> IdeResult<CacheStats> {
        let base = Self::base_dir(data_dir);
        let before = Self::stats(data_dir);
        if base.exists() {
            std::fs::remove_dir_all(&base)?;
        }
        Ok(before)
    }
}

fn hash_common_inputs(
    hasher: &mut Sha256,
    res_dirs: &[PathBuf],
    aar_res_dirs: &[PathBuf],
    asset_dirs: &[PathBuf],
    manifest_paths: &[PathBuf],
    classpath_fingerprint: &str,
) -> IdeResult<()> {
    if !classpath_fingerprint.is_empty() {
        hash_str(hasher, "cp-fp", classpath_fingerprint);
    }
    for (idx, manifest) in manifest_paths.iter().enumerate() {
        hash_str(hasher, &format!("manifest-{idx}"), &manifest.to_string_lossy());
        if let Ok(bytes) = std::fs::read(manifest) {
            hash_bytes(hasher, "manifest-bytes", &bytes);
        }
    }
    for (idx, res_dir) in res_dirs.iter().enumerate() {
        hash_str(hasher, &format!("res-dir-{idx}"), &res_dir.to_string_lossy());
        hash_dir_tree(hasher, res_dir)?;
    }
    for (idx, aar_dir) in aar_res_dirs.iter().enumerate() {
        hash_str(hasher, &format!("aar-res-{idx}"), &aar_dir.to_string_lossy());
        if let Some(parent) = aar_dir.parent() {
            for sibling in ["R.txt", "AndroidManifest.xml"] {
                if let Ok(meta) = std::fs::metadata(parent.join(sibling)) {
                    hasher.update(meta.len().to_le_bytes());
                }
            }
        }
    }
    for (idx, asset_dir) in asset_dirs.iter().enumerate() {
        hash_str(hasher, &format!("asset-dir-{idx}"), &asset_dir.to_string_lossy());
        hash_dir_metadata(hasher, asset_dir);
    }
    Ok(())
}

fn hash_dir_metadata(hasher: &mut Sha256, root: &Path) {
    if !root.is_dir() {
        return;
    }
    let mut files = Vec::new();
    let _ = collect_files(root, root, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    for (rel, full) in files {
        hash_str(hasher, "meta-file", &rel);
        if let Ok(meta) = std::fs::metadata(&full) {
            let nanos =
                meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0u128, |d| d.as_nanos());
            hasher.update(meta.len().to_le_bytes());
            hasher.update(nanos.to_le_bytes());
        }
    }
}

fn hash_str(hasher: &mut Sha256, tag: &str, value: &str) {
    hash_bytes(hasher, tag, value.as_bytes());
}

fn hash_bytes(hasher: &mut Sha256, tag: &str, bytes: &[u8]) {
    hasher.update(tag.as_bytes());
    hasher.update([0u8]);
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn hash_dir_tree(hasher: &mut Sha256, root: &Path) -> IdeResult<()> {
    if !root.is_dir() {
        return Ok(());
    }
    let mut files = Vec::new();
    collect_files(root, root, &mut files)?;
    files.sort_by(|a, b| a.0.cmp(&b.0));

    for (rel, full) in files {
        hash_str(hasher, "res-file", &rel);
        let Ok(meta) = std::fs::metadata(&full) else { continue };
        if meta.len() <= INLINE_HASH_LIMIT_BYTES {
            if let Ok(bytes) = std::fs::read(&full) {
                hash_bytes(hasher, "res-bytes", &bytes);
            }
        } else {
            let nanos =
                meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0u128, |d| d.as_nanos());
            hasher.update(meta.len().to_le_bytes());
            hasher.update(nanos.to_le_bytes());
        }
    }
    Ok(())
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> IdeResult<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Ok(()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            collect_files(root, &path, out)?;
        } else if ft.is_file() {
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            out.push((rel, path));
        }
    }
    Ok(())
}

fn collect_stats(dir: &Path, stats: &mut CacheStats) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            collect_stats(&path, stats);
        } else if meta.is_file() {
            stats.files = stats.files.saturating_add(1);
            stats.bytes = stats.bytes.saturating_add(meta.len());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_config() -> RenderConfig {
        RenderConfig {
            width_px: 1080,
            height_px: 2400,
            density: 420,
            night: false,
            locale: "en-US".into(),
            theme: "@android:style/Theme.Material.Light".into(),
            api_level: 35,
        }
    }

    #[test]
    fn cache_key_tracks_resources_config_and_engine_version() {
        let tmp = tempfile::tempdir().unwrap();
        let res = tmp.path().join("res");
        std::fs::create_dir_all(res.join("layout")).unwrap();
        std::fs::create_dir_all(res.join("values")).unwrap();
        let layout = res.join("layout/activity_main.xml");
        let strings = res.join("values/strings.xml");
        std::fs::write(&layout, "<TextView android:text=\"@string/hi\"/>").unwrap();
        std::fs::write(&strings, "<resources><string name=\"hi\">Hello</string></resources>").unwrap();

        let cfg = sample_config();
        let k1 = PreviewCache::compute_key("17.1.1-32.5.3", &layout, std::slice::from_ref(&res), &[], &cfg).unwrap();
        let k2 = PreviewCache::compute_key("17.1.1-32.5.3", &layout, std::slice::from_ref(&res), &[], &cfg).unwrap();
        assert_eq!(k1, k2);

        // Editing strings.xml invalidates the key.
        std::fs::write(&strings, "<resources><string name=\"hi\">Updated</string></resources>").unwrap();
        let k_res = PreviewCache::compute_key("17.1.1-32.5.3", &layout, std::slice::from_ref(&res), &[], &cfg).unwrap();
        assert_ne!(k1, k_res);

        // Changing config invalidates the key.
        let mut night_cfg = cfg.clone();
        night_cfg.night = true;
        let k_cfg =
            PreviewCache::compute_key("17.1.1-32.5.3", &layout, std::slice::from_ref(&res), &[], &night_cfg).unwrap();
        assert_ne!(k_res, k_cfg);

        // Changing engine version invalidates the key.
        let k_ver = PreviewCache::compute_key("17.2.0-32.6.0", &layout, std::slice::from_ref(&res), &[], &cfg).unwrap();
        assert_ne!(k_res, k_ver);
    }

    #[test]
    fn lookup_prune_and_clear_manage_cached_pngs() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let project = tmp.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();

        let cache = PreviewCache::for_project(&data_dir, &project);
        cache.ensure_dir().unwrap();
        assert_eq!(cache.lookup("abc"), None);

        let meta = CacheMeta {
            width: 1080,
            height: 2400,
            diagnostics: vec![PreviewDiagnostic {
                level: "warn".into(),
                code: "MISSING_CLASS".into(),
                message: "Missing view class com.example.CustomView".into(),
            }],
            view_infos: vec![],
        };
        for (key, age_secs) in [("k1", 20), ("k2", 30), ("k3", 10)] {
            std::fs::write(cache.path_for(key), b"\x89PNG\r\n\x1a\nfake").unwrap();
            let file = std::fs::File::options().write(true).open(cache.path_for(key)).unwrap();
            file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs)).unwrap();
            cache.write_meta(key, &meta).unwrap();
        }
        let hit = cache.lookup("k1").unwrap();
        assert_eq!(hit.meta, meta);
        assert_eq!(PreviewCache::stats(&data_dir).files, 6);

        cache.prune(&cache.path_for("k2"), 1);
        assert_eq!(PreviewCache::stats(&data_dir).files, 4);
        assert!(cache.lookup("k2").is_some());
        assert!(cache.lookup("k3").is_some());

        let cleared = PreviewCache::clear_all(&data_dir).unwrap();
        assert_eq!(cleared.files, 4);
        assert!(cleared.bytes > 0);
        assert_eq!(PreviewCache::stats(&data_dir), CacheStats::default());
    }

    #[test]
    fn compose_cache_key_tracks_compiled_classes_resources_and_config() {
        let tmp = tempfile::tempdir().unwrap();
        let classes = tmp.path().join("classes/com/example");
        std::fs::create_dir_all(&classes).unwrap();
        let cls = classes.join("MainActivityKt.class");
        std::fs::write(&cls, b"v1-bytecode").unwrap();

        let class_root = tmp.path().join("classes");
        let fp1 = PreviewCache::fingerprint_classpath(std::slice::from_ref(&class_root), &[]);
        let cfg = ComposeRenderConfig::default();
        let k1 = PreviewCache::compute_compose_key(
            "17.1.1-32.5.3",
            "com.example.MainActivityKt",
            "GreetingPreview",
            &[],
            &[],
            &[],
            &[],
            &fp1,
            &cfg,
        )
        .unwrap();

        // Recompiling with different bytecode size invalidates both classpath fingerprint and cache key.
        std::fs::write(&cls, b"v2-updated-bytecode-longer").unwrap();
        let fp2 = PreviewCache::fingerprint_classpath(std::slice::from_ref(&class_root), &[]);
        assert_ne!(fp1, fp2);
        let k2 = PreviewCache::compute_compose_key(
            "17.1.1-32.5.3",
            "com.example.MainActivityKt",
            "GreetingPreview",
            &[],
            &[],
            &[],
            &[],
            &fp2,
            &cfg,
        )
        .unwrap();
        assert_ne!(k1, k2);

        // Changing fontScale or night mode invalidates the key.
        let mut dark = cfg.clone();
        dark.night = true;
        let k3 = PreviewCache::compute_compose_key(
            "17.1.1-32.5.3",
            "com.example.MainActivityKt",
            "GreetingPreview",
            &[],
            &[],
            &[],
            &[],
            &fp2,
            &dark,
        )
        .unwrap();
        assert_ne!(k2, k3);
    }
}
