//! Layoutlib preview engine manifest, Gradle `.module` 5-platform variant resolution,
//! version-isolated installation, and verified download.

use ide_core::error::ErrorKind;
use ide_core::settings::ToolDownloadSettings;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_tools::platform::{Arch, Os, Platform};
use ide_tools::sources::Download;
use ide_tools::{Emit, Http, InstallEvent, fetch_verified};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Layoutlib engine version (`com.android.tools.layoutlib:layoutlib*`).
pub const LAYOUTLIB_VERSION: &str = "17.1.1";

/// Android tools line aligned with AGP 8.13 (`layoutlib-api`, `sdk-common`, `common`, `ninepatch`).
pub const TOOLS_VERSION: &str = "32.5.3";

/// Version-isolated engine directory key (`<data>/android-preview/engine/<version>/`).
pub const ENGINE_VERSION: &str = "17.1.1-32.5.3";

/// Base directory on Google Maven for `layoutlib-runtime`.
pub const LAYOUTLIB_RUNTIME_BASE_URL: &str =
    "https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-runtime/17.1.1/";

/// Gradle Module Metadata URL for `layoutlib-runtime` 17.1.1.
pub const LAYOUTLIB_RUNTIME_MODULE_URL: &str = "https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-runtime/17.1.1/layoutlib-runtime-17.1.1.module";

/// Pinned platform-independent engine jar from Google Maven or Maven Central.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EngineArtifact {
    pub name: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
}

/// Platform-specific `layoutlib-runtime` variant parsed from Gradle `.module` metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimeVariant {
    pub name: String,
    pub os: Os,
    pub arch: Arch,
    pub file_name: String,
    pub url: String,
    pub size: Option<u64>,
    pub sha256: String,
}

/// Installed engine paths under `<data>/android-preview/engine/<version>/`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstalledEngine {
    pub root: PathBuf,
    pub jars_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub framework_res_jar: PathBuf,
    pub layoutlib_jar: PathBuf,
}

/// Platform-independent jars shared across all six desktop targets.
/// All artifacts are public Apache-2.0 / MIT / BSD releases from Google Maven or Maven Central.
pub const COMMON_ARTIFACTS: &[EngineArtifact] = &[
    EngineArtifact {
        name: "layoutlib-17.1.1.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib/17.1.1/layoutlib-17.1.1.jar",
        sha256: "2b1b06df7dba7d448023305afcef7a97652a17dc3e0f531d61f01e652ce50bb1",
        size: 65_937_711,
    },
    EngineArtifact {
        name: "layoutlib-resources-17.1.1.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-resources/17.1.1/layoutlib-resources-17.1.1.jar",
        sha256: "8f117f5251016bb9587dda957940f48a3578c95c6249db278e5dbb7fa197a942",
        size: 37_207_091,
    },
    EngineArtifact {
        name: "layoutlib-api-32.5.3.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-api/32.5.3/layoutlib-api-32.5.3.jar",
        sha256: "24d9d0877a956ebd6e586640147bc6bd52ce904f0e6ab740be0899271e354543",
        size: 126_836,
    },
    EngineArtifact {
        name: "sdk-common-32.5.3.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/sdk-common/32.5.3/sdk-common-32.5.3.jar",
        sha256: "1c31ae4dad5fd22d6cabc938cbd24a4842c133cd2452f9daf8ca32489c909b09",
        size: 1_658_317,
    },
    EngineArtifact {
        name: "common-32.5.3.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/common/32.5.3/common-32.5.3.jar",
        sha256: "5afc610d5f939fd47204da82a45974c38c6c72ce697059c1418ec65077236aea",
        size: 567_499,
    },
    EngineArtifact {
        name: "annotations-32.5.3.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/annotations/32.5.3/annotations-32.5.3.jar",
        sha256: "c2c8afae90aa72cf1b94e345f793f47e4c46336f1ed5b0503afc61326035163a",
        size: 10_691,
    },
    EngineArtifact {
        name: "ninepatch-32.5.3.jar",
        url: "https://dl.google.com/dl/android/maven2/com/android/tools/ninepatch/32.5.3/ninepatch-32.5.3.jar",
        sha256: "7d1681592cef8603d8eae1606907a3285a502b0b47f85f366d5a95a09ed7244f",
        size: 17_223,
    },
    EngineArtifact {
        name: "kxml2-2.3.0.jar",
        url: "https://repo1.maven.org/maven2/net/sf/kxml/kxml2/2.3.0/kxml2-2.3.0.jar",
        sha256: "f264dd9f79a1fde10ce5ecc53221eff24be4c9331c830b7d52f2f08a7b633de2",
        size: 43_858,
    },
    EngineArtifact {
        name: "guava-33.4.0-jre.jar",
        url: "https://repo1.maven.org/maven2/com/google/guava/guava/33.4.0-jre/guava-33.4.0-jre.jar",
        sha256: "b918c98a7e44dbe94ebd9fe3e40cddaadb5a93e6a78eb6008b42df237241e538",
        size: 3_080_298,
    },
    EngineArtifact {
        name: "failureaccess-1.0.2.jar",
        url: "https://repo1.maven.org/maven2/com/google/guava/failureaccess/1.0.2/failureaccess-1.0.2.jar",
        sha256: "8a8f81cf9b359e3f6dfa691a1e776985c061ef2f223c9b2c80753e1b458e8064",
        size: 4_740,
    },
    EngineArtifact {
        name: "kotlin-stdlib-2.2.10.jar",
        url: "https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/2.2.10/kotlin-stdlib-2.2.10.jar",
        sha256: "9c67cc79efd6b9215b49d2a4308f5f3433537376c7c88e89bdd6729bd096e61a",
        size: 1_750_374,
    },
    EngineArtifact {
        name: "annotations-23.0.0.jar",
        url: "https://repo1.maven.org/maven2/org/jetbrains/annotations/23.0.0/annotations-23.0.0.jar",
        sha256: "7b0f19724082cbfcbc66e5abea2b9bc92cf08a1ea11e191933ed43801eb3cd05",
        size: 29_371,
    },
    EngineArtifact {
        name: "gson-2.11.0.jar",
        url: "https://repo1.maven.org/maven2/com/google/code/gson/gson/2.11.0/gson-2.11.0.jar",
        sha256: "57928d6e5a6edeb2abd3770a8f95ba44dce45f3b23b7a9dc2b309c581552a78b",
        size: 298_435,
    },
    EngineArtifact {
        name: "asm-9.7.1.jar",
        url: "https://repo1.maven.org/maven2/org/ow2/asm/asm/9.7.1/asm-9.7.1.jar",
        sha256: "8cadd43ac5eb6d09de05faecca38b917a040bb9139c7edeb4cc81c740b713281",
        size: 126_093,
    },
    EngineArtifact {
        name: "asm-commons-9.7.1.jar",
        url: "https://repo1.maven.org/maven2/org/ow2/asm/asm-commons/9.7.1/asm-commons-9.7.1.jar",
        sha256: "9a579b54d292ad9be171d4313fd4739c635592c2b5ac3a459bbd1049cddec6a0",
        size: 73_459,
    },
    EngineArtifact {
        name: "animation-tooling-internal-1.13.1.jar",
        url: "https://dl.google.com/dl/android/maven2/androidx/compose/animation/animation-tooling-internal/1.13.1/animation-tooling-internal-1.13.1.jar",
        sha256: "6fc81c63db63b8811e493c624c98ae0370dd0ee4f23b4adae8a0ef450b96c2b7",
        size: 11_567,
    },
];

/// Version-isolated directory for the preview engine: `<data>/android-preview/engine/<version>/`.
pub fn engine_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("android-preview").join("engine").join(ENGINE_VERSION)
}

/// JVM architecture required to load the native `layoutlib_jni` library on `platform`.
///
/// Only Windows ARM64 has no native `layoutlib-runtime` build and must run under Prism x64
/// emulation with an x64 JDK; all other targets (including Linux ARM64 and macOS ARM64)
/// use native binaries and native JDKs.
pub fn required_jvm_arch(platform: Platform) -> Arch {
    match (platform.os, platform.arch) {
        (Os::Windows, Arch::Arm64) => Arch::X64,
        (_, arch) => arch,
    }
}

/// Expected subdirectory inside `layoutlib-runtime-*.jar` containing the native library.
pub fn native_lib_subdir(platform: Platform) -> &'static str {
    // The arm64 runtimes unpack next to the x64 ones, as `<os>-arm`; Windows has an x64 runtime only.
    match (platform.os, required_jvm_arch(platform)) {
        (Os::Windows, _) => "data/win/lib64",
        (Os::Linux, Arch::Arm64) => "data/linux-arm/lib64",
        (Os::Linux, _) => "data/linux/lib64",
        (Os::Mac, Arch::Arm64) => "data/mac-arm/lib64",
        (Os::Mac, _) => "data/mac/lib64",
    }
}

/// Checks whether the pinned engine version is already installed and unpacked for `platform`.
///
/// Validates file existence and byte sizes (O(1) per file, no network or full re-hashing)
/// plus the unpacked `runtime/` payload and native library directory.
pub fn installed_engine(data_dir: &Path, platform: Platform) -> Option<InstalledEngine> {
    let root = engine_dir(data_dir);
    let jars_dir = root.join("jars");
    let runtime_dir = root.join("runtime");

    for artifact in COMMON_ARTIFACTS {
        let meta = std::fs::metadata(jars_dir.join(artifact.name)).ok()?;
        if !meta.is_file() || meta.len() != artifact.size {
            return None;
        }
    }

    if !runtime_dir.join("build.prop").is_file() {
        return None;
    }

    let native_dir = runtime_dir.join(native_lib_subdir(platform));
    let expected_ext = match platform.os {
        Os::Windows => "dll",
        Os::Linux => "so",
        Os::Mac => "dylib",
    };
    let has_native = std::fs::read_dir(&native_dir).ok()?.flatten().any(|entry| {
        entry.path().extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case(expected_ext))
    });
    if !has_native {
        return None;
    }

    Some(InstalledEngine {
        layoutlib_jar: jars_dir.join(format!("layoutlib-{LAYOUTLIB_VERSION}.jar")),
        framework_res_jar: jars_dir.join(format!("layoutlib-resources-{LAYOUTLIB_VERSION}.jar")),
        root,
        jars_dir,
        runtime_dir,
    })
}

/// Removes the installed engine directory for the current [`ENGINE_VERSION`].
pub fn uninstall_engine(data_dir: &Path) -> IdeResult<()> {
    let root = engine_dir(data_dir);
    if root.exists() {
        std::fs::remove_dir_all(&root)?;
    }
    Ok(())
}

/// Total estimated download size across common jars + platform native runtime (~188 MiB).
pub fn estimated_download_bytes() -> u64 {
    COMMON_ARTIFACTS.iter().map(|a| a.size).sum::<u64>() + 80_000_000
}

#[derive(Deserialize)]
struct GradleModule {
    #[serde(default)]
    variants: Vec<GradleVariant>,
}

#[derive(Deserialize)]
struct GradleVariant {
    name: String,
    #[serde(default)]
    attributes: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    files: Vec<GradleFile>,
}

#[derive(Deserialize)]
struct GradleFile {
    name: String,
    url: String,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
}

fn proto(msg: impl Into<String>) -> IdeError {
    IdeError::new(ErrorKind::Protocol, msg)
}

fn parse_os(raw: &str) -> Option<Os> {
    match raw {
        "linux" => Some(Os::Linux),
        "windows" => Some(Os::Windows),
        "macos" => Some(Os::Mac),
        _ => None,
    }
}

fn parse_arch(raw: &str) -> Option<Arch> {
    match raw {
        "x86-64" | "x86_64" | "amd64" => Some(Arch::X64),
        "aarch64" | "arm64" => Some(Arch::Arm64),
        _ => None,
    }
}

fn join_url(base_url: &str, relative: &str) -> String {
    if relative.starts_with("https://") || relative.starts_with("http://") {
        relative.to_owned()
    } else if base_url.ends_with('/') {
        format!("{base_url}{relative}")
    } else {
        format!("{base_url}/{relative}")
    }
}

/// Parses a Gradle Module Metadata (`.module`) JSON document for `layoutlib-runtime`
/// and extracts every platform-specific native variant (ignoring the universal
/// `apiElements` / `runtimeElements` jar).
pub fn parse_runtime_module(module_json: &str, base_url: &str) -> IdeResult<Vec<RuntimeVariant>> {
    let module: GradleModule = serde_json::from_str(module_json)
        .map_err(|e| proto(format!("invalid layoutlib-runtime .module metadata: {e}")))?;

    let mut variants = Vec::new();
    for variant in module.variants {
        let Some(os_raw) = variant.attributes.get("org.gradle.native.operatingSystem").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(arch_raw) = variant.attributes.get("org.gradle.native.architecture").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(os) = parse_os(os_raw) else {
            continue;
        };
        let Some(arch) = parse_arch(arch_raw) else {
            continue;
        };
        let file = variant
            .files
            .into_iter()
            .next()
            .ok_or_else(|| proto(format!("layoutlib-runtime variant `{}` has no files", variant.name)))?;
        let sha256 = file
            .sha256
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))
            .ok_or_else(|| proto(format!("layoutlib-runtime variant `{}` has no valid sha256", variant.name)))?;
        if file.url.contains("..") || file.name.contains('/') || file.name.contains('\\') {
            return Err(proto(format!("unsafe artifact path in variant `{}`: {}", variant.name, file.name)));
        }
        variants.push(RuntimeVariant {
            name: variant.name,
            os,
            arch,
            file_name: file.name,
            url: join_url(base_url, &file.url),
            size: file.size,
            sha256,
        });
    }
    if variants.is_empty() {
        return Err(proto("layoutlib-runtime .module lists no native platform variants"));
    }
    Ok(variants)
}

/// Selects the `layoutlib-runtime` variant matching `platform`.
/// On Windows ARM64 this resolves to the Windows x64 (`-win.jar`) variant.
pub fn select_runtime_variant(variants: &[RuntimeVariant], platform: Platform) -> IdeResult<&RuntimeVariant> {
    let target_arch = required_jvm_arch(platform);
    variants.iter().find(|v| v.os == platform.os && v.arch == target_arch).ok_or_else(|| {
        IdeError::unavailable(format!(
            "no layoutlib-runtime variant for {:?} {:?} (required JVM arch {:?})",
            platform.os, platform.arch, target_arch
        ))
    })
}

/// Downloads and verifies every engine artifact for `platform` into `<data>/android-preview/engine/<version>/`,
/// unpacking the platform `layoutlib-runtime` native/font/ICU payload.
pub fn install_engine(
    data_dir: &Path,
    downloads: &ToolDownloadSettings,
    platform: Platform,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<InstalledEngine> {
    let root = engine_dir(data_dir);
    let jars_dir = root.join("jars");
    let runtime_dir = root.join("runtime");
    std::fs::create_dir_all(&jars_dir)?;

    let http = Http::new(&ide_core::tool_path::search_path())?;
    emit(InstallEvent::Line { text: format!("Resolving layoutlib-runtime {LAYOUTLIB_VERSION} metadata…") });
    let module_json = http.get_text(LAYOUTLIB_RUNTIME_MODULE_URL, cancel)?;
    let variants = parse_runtime_module(&module_json, LAYOUTLIB_RUNTIME_BASE_URL)?;
    let runtime = select_runtime_variant(&variants, platform)?;

    let staging = root.join(format!(".staging-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging)?;

    let total_bytes = COMMON_ARTIFACTS.iter().map(|a| a.size).sum::<u64>() + runtime.size.unwrap_or(80_000_000);
    let mut completed_bytes: u64 = 0;

    let result = (|| -> IdeResult<()> {
        for artifact in COMMON_ARTIFACTS {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let dest = jars_dir.join(artifact.name);
            if file_matches_sha256(&dest, artifact.sha256) {
                completed_bytes = completed_bytes.saturating_add(artifact.size);
                emit(InstallEvent::Progress {
                    fraction: Some((completed_bytes as f64 / total_bytes.max(1) as f64).min(0.95)),
                    message: format!("Verified {}", artifact.name),
                });
                continue;
            }
            let dl = Download {
                version: ENGINE_VERSION.to_owned(),
                name: artifact.name.to_owned(),
                url: artifact.url.to_owned(),
                size: Some(artifact.size),
                sha256: Some(artifact.sha256.to_owned()),
                checksum_url: None,
            };
            let base = completed_bytes;
            let file_size = artifact.size;
            let file_name = artifact.name;
            let scoped_emit = |ev: InstallEvent| match ev {
                InstallEvent::Progress { fraction, .. } => {
                    let cur = base as f64 + fraction.unwrap_or(0.0).clamp(0.0, 1.0) * file_size as f64;
                    emit(InstallEvent::Progress {
                        fraction: Some((cur / total_bytes.max(1) as f64).min(0.95)),
                        message: format!("Downloading {file_name}…"),
                    });
                }
                other => emit(other),
            };
            emit(InstallEvent::Line { text: format!("Downloading {}…", artifact.name) });
            let tmp = fetch_verified(downloads, &http, &dl, &staging, cancel, &scoped_emit)?;
            replace_file(&tmp, &dest)?;
            completed_bytes = completed_bytes.saturating_add(artifact.size);
        }

        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let runtime_size = runtime.size.unwrap_or(80_000_000);
        let runtime_jar = jars_dir.join(&runtime.file_name);
        if !file_matches_sha256(&runtime_jar, &runtime.sha256) {
            let dl = Download {
                version: LAYOUTLIB_VERSION.to_owned(),
                name: runtime.file_name.clone(),
                url: runtime.url.clone(),
                size: runtime.size,
                sha256: Some(runtime.sha256.clone()),
                checksum_url: None,
            };
            let base = completed_bytes;
            let file_name = runtime.file_name.clone();
            let scoped_emit = |ev: InstallEvent| match ev {
                InstallEvent::Progress { fraction, .. } => {
                    let cur = base as f64 + fraction.unwrap_or(0.0).clamp(0.0, 1.0) * runtime_size as f64;
                    emit(InstallEvent::Progress {
                        fraction: Some((cur / total_bytes.max(1) as f64).min(0.95)),
                        message: format!("Downloading {file_name}…"),
                    });
                }
                other => emit(other),
            };
            emit(InstallEvent::Line { text: format!("Downloading {}…", runtime.file_name) });
            let tmp = fetch_verified(downloads, &http, &dl, &staging, cancel, &scoped_emit)?;
            replace_file(&tmp, &runtime_jar)?;
        }

        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let marker = runtime_dir.join(".runtime-sha256");
        let unpacked = std::fs::read_to_string(&marker).is_ok_and(|s| s.trim() == runtime.sha256);
        if !unpacked {
            emit(InstallEvent::Progress {
                fraction: Some(0.96), message: format!("Unpacking {}…", runtime.file_name)
            });
            emit(InstallEvent::Line { text: format!("Unpacking {}…", runtime.file_name) });
            let unpack_tmp = staging.join("runtime");
            extract_zip(&runtime_jar, &unpack_tmp, cancel)?;
            std::fs::write(unpack_tmp.join(".runtime-sha256"), &runtime.sha256)?;
            if runtime_dir.exists() {
                std::fs::remove_dir_all(&runtime_dir)?;
            }
            std::fs::rename(&unpack_tmp, &runtime_dir)?;
        }
        emit(InstallEvent::Progress { fraction: Some(1.0), message: "Android preview engine ready".into() });
        Ok(())
    })();

    let _ = std::fs::remove_dir_all(&staging);
    result?;

    Ok(InstalledEngine {
        layoutlib_jar: jars_dir.join(format!("layoutlib-{LAYOUTLIB_VERSION}.jar")),
        framework_res_jar: jars_dir.join(format!("layoutlib-resources-{LAYOUTLIB_VERSION}.jar")),
        root,
        jars_dir,
        runtime_dir,
    })
}

fn file_matches_sha256(path: &Path, expected: &str) -> bool {
    path.is_file() && ide_tools::sources::sha256_file(path).is_ok_and(|actual| actual == expected)
}

fn replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    if dst.exists() {
        let _ = std::fs::remove_file(dst);
    }
    std::fs::rename(src, dst)
}

fn extract_zip(archive_path: &Path, dest: &Path, cancel: &CancellationToken) -> IdeResult<()> {
    let file = std::fs::File::open(archive_path)?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| IdeError::new(ErrorKind::Io, format!("bad zip: {e}")))?;
    std::fs::create_dir_all(dest)?;
    for i in 0..zip.len() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut entry = zip.by_index(i).map_err(|e| IdeError::new(ErrorKind::Io, format!("zip entry: {e}")))?;
        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };
        let out_path = dest.join(enclosed);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)?;
        } else {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut out = std::fs::File::create(&out_path)?;
            std::io::copy(&mut entry, &mut out)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Exact Gradle Module Metadata published at `layoutlib-runtime-17.1.1.module`.
    const LAYOUTLIB_RUNTIME_17_1_1_MODULE: &str = r#"{
  "formatVersion": "1.1",
  "component": {
    "group": "com.android.tools.layoutlib",
    "module": "layoutlib-runtime",
    "version": "17.1.1",
    "attributes": {
      "org.gradle.status": "release"
    }
  },
  "variants": [
    {
      "name": "apiElements",
      "attributes": {
        "org.gradle.category": "library",
        "org.gradle.dependency.bundling": "external",
        "org.gradle.jvm.version": 17,
        "org.gradle.libraryelements": "jar",
        "org.gradle.usage": "java-api"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1.jar",
          "url": "layoutlib-runtime-17.1.1.jar",
          "size": 121746513,
          "sha256": "7598e617c8346c18b11c49efb4b6acedc7b5fd295902d2b49c16d9b1c588db03"
        }
      ]
    },
    {
      "name": "runtimeElements",
      "attributes": {
        "org.gradle.category": "library",
        "org.gradle.dependency.bundling": "external",
        "org.gradle.jvm.version": 17,
        "org.gradle.libraryelements": "jar",
        "org.gradle.usage": "java-runtime"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1.jar",
          "url": "layoutlib-runtime-17.1.1.jar",
          "size": 121746513,
          "sha256": "7598e617c8346c18b11c49efb4b6acedc7b5fd295902d2b49c16d9b1c588db03"
        }
      ]
    },
    {
      "name": "linux",
      "attributes": {
        "org.gradle.native.architecture": "x86-64",
        "org.gradle.native.operatingSystem": "linux",
        "org.gradle.usage": "java-runtime"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1-linux.jar",
          "url": "layoutlib-runtime-17.1.1-linux.jar",
          "size": 82494991,
          "sha256": "d5052615b36422dab8e9cc4f20885295f45d2793f6652b3ab049092aa06ec0df"
        }
      ]
    },
    {
      "name": "linuxArm",
      "attributes": {
        "org.gradle.native.architecture": "aarch64",
        "org.gradle.native.operatingSystem": "linux",
        "org.gradle.usage": "java-runtime"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1-linux-arm.jar",
          "url": "layoutlib-runtime-17.1.1-linux-arm.jar",
          "size": 81380589,
          "sha256": "3445d909aaf095da7532aa7089908ec07b6f24a1a38eacdad059f4a8fbfae1a4"
        }
      ]
    },
    {
      "name": "windows",
      "attributes": {
        "org.gradle.native.architecture": "x86-64",
        "org.gradle.native.operatingSystem": "windows",
        "org.gradle.usage": "java-runtime"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1-win.jar",
          "url": "layoutlib-runtime-17.1.1-win.jar",
          "size": 77452880,
          "sha256": "a2f74f1dce293d4ff025d8961b20d8d25c3e3ad477c77d5931d23e1ad272f13d"
        }
      ]
    },
    {
      "name": "macX86",
      "attributes": {
        "org.gradle.native.architecture": "x86-64",
        "org.gradle.native.operatingSystem": "macos",
        "org.gradle.usage": "java-runtime"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1-mac.jar",
          "url": "layoutlib-runtime-17.1.1-mac.jar",
          "size": 81286326,
          "sha256": "a0b36edca38f5da226c1aadd823e88cce0d25ca4f18c39d858634ddf69c84c40"
        }
      ]
    },
    {
      "name": "macArm",
      "attributes": {
        "org.gradle.native.architecture": "aarch64",
        "org.gradle.native.operatingSystem": "macos",
        "org.gradle.usage": "java-runtime"
      },
      "files": [
        {
          "name": "layoutlib-runtime-17.1.1-mac-arm.jar",
          "url": "layoutlib-runtime-17.1.1-mac-arm.jar",
          "size": 79558391,
          "sha256": "fa907677f66635b6c348b9e35764e6ea7f1a620489eb49d08de3e269e3a419f3"
        }
      ]
    }
  ]
}"#;

    #[test]
    fn parses_all_five_native_platform_variants_from_module_metadata() {
        let variants = parse_runtime_module(LAYOUTLIB_RUNTIME_17_1_1_MODULE, LAYOUTLIB_RUNTIME_BASE_URL).unwrap();
        assert_eq!(variants.len(), 5, "must skip universal apiElements/runtimeElements jars");

        let expected = [
            (
                "linux",
                Os::Linux,
                Arch::X64,
                "layoutlib-runtime-17.1.1-linux.jar",
                82_494_991,
                "d5052615b36422dab8e9cc4f20885295f45d2793f6652b3ab049092aa06ec0df",
            ),
            (
                "linuxArm",
                Os::Linux,
                Arch::Arm64,
                "layoutlib-runtime-17.1.1-linux-arm.jar",
                81_380_589,
                "3445d909aaf095da7532aa7089908ec07b6f24a1a38eacdad059f4a8fbfae1a4",
            ),
            (
                "windows",
                Os::Windows,
                Arch::X64,
                "layoutlib-runtime-17.1.1-win.jar",
                77_452_880,
                "a2f74f1dce293d4ff025d8961b20d8d25c3e3ad477c77d5931d23e1ad272f13d",
            ),
            (
                "macX86",
                Os::Mac,
                Arch::X64,
                "layoutlib-runtime-17.1.1-mac.jar",
                81_286_326,
                "a0b36edca38f5da226c1aadd823e88cce0d25ca4f18c39d858634ddf69c84c40",
            ),
            (
                "macArm",
                Os::Mac,
                Arch::Arm64,
                "layoutlib-runtime-17.1.1-mac-arm.jar",
                79_558_391,
                "fa907677f66635b6c348b9e35764e6ea7f1a620489eb49d08de3e269e3a419f3",
            ),
        ];

        for (i, (name, os, arch, file_name, size, sha256)) in expected.into_iter().enumerate() {
            let v = &variants[i];
            assert_eq!(v.name, name);
            assert_eq!((v.os, v.arch), (os, arch));
            assert_eq!(v.file_name, file_name);
            assert_eq!(v.url, format!("{LAYOUTLIB_RUNTIME_BASE_URL}{file_name}"));
            assert_eq!(v.size, Some(size));
            assert_eq!(v.sha256, sha256);
        }
    }

    #[test]
    fn selects_runtime_and_jvm_arch_across_all_six_desktop_platforms() {
        let variants = parse_runtime_module(LAYOUTLIB_RUNTIME_17_1_1_MODULE, LAYOUTLIB_RUNTIME_BASE_URL).unwrap();

        let matrix = [
            (Platform { os: Os::Windows, arch: Arch::X64 }, Arch::X64, "layoutlib-runtime-17.1.1-win.jar"),
            (Platform { os: Os::Windows, arch: Arch::Arm64 }, Arch::X64, "layoutlib-runtime-17.1.1-win.jar"),
            (Platform { os: Os::Linux, arch: Arch::X64 }, Arch::X64, "layoutlib-runtime-17.1.1-linux.jar"),
            (Platform { os: Os::Linux, arch: Arch::Arm64 }, Arch::Arm64, "layoutlib-runtime-17.1.1-linux-arm.jar"),
            (Platform { os: Os::Mac, arch: Arch::X64 }, Arch::X64, "layoutlib-runtime-17.1.1-mac.jar"),
            (Platform { os: Os::Mac, arch: Arch::Arm64 }, Arch::Arm64, "layoutlib-runtime-17.1.1-mac-arm.jar"),
        ];

        for (platform, expected_arch, expected_jar) in matrix {
            assert_eq!(required_jvm_arch(platform), expected_arch, "{platform:?}");
            let picked = select_runtime_variant(&variants, platform).unwrap();
            assert_eq!(picked.file_name, expected_jar, "{platform:?}");
        }
    }

    #[test]
    fn rejects_invalid_or_incomplete_module_metadata() {
        assert!(parse_runtime_module("not json", LAYOUTLIB_RUNTIME_BASE_URL).is_err());
        assert!(parse_runtime_module(r#"{"variants":[]}"#, LAYOUTLIB_RUNTIME_BASE_URL).is_err());

        let missing_sha = r#"{
          "variants": [{
            "name": "windows",
            "attributes": {
              "org.gradle.native.operatingSystem": "windows",
              "org.gradle.native.architecture": "x86-64"
            },
            "files": [{"name": "a.jar", "url": "a.jar", "sha256": "deadbeef"}]
          }]
        }"#;
        assert!(parse_runtime_module(missing_sha, LAYOUTLIB_RUNTIME_BASE_URL).is_err());

        let traversal = r#"{
          "variants": [{
            "name": "windows",
            "attributes": {
              "org.gradle.native.operatingSystem": "windows",
              "org.gradle.native.architecture": "x86-64"
            },
            "files": [{"name": "../evil.jar", "url": "../evil.jar", "sha256": "a2f74f1dce293d4ff025d8961b20d8d25c3e3ad477c77d5931d23e1ad272f13d"}]
          }]
        }"#;
        assert!(parse_runtime_module(traversal, LAYOUTLIB_RUNTIME_BASE_URL).is_err());
    }

    #[test]
    fn version_isolated_engine_dir_and_manifest_hashes_are_well_formed() {
        let dir = engine_dir(Path::new("/data"));
        assert_eq!(dir, Path::new("/data/android-preview/engine").join(ENGINE_VERSION));
        for artifact in COMMON_ARTIFACTS {
            assert_eq!(artifact.sha256.len(), 64, "{}", artifact.name);
            assert!(artifact.sha256.chars().all(|c| c.is_ascii_hexdigit()), "{}", artifact.name);
            assert!(artifact.url.ends_with(artifact.name), "{}", artifact.name);
            assert!(artifact.size > 0, "{}", artifact.name);
        }
    }

    #[test]
    fn native_libraries_come_from_the_runtime_of_the_jvm_architecture() {
        let at = |os, arch| native_lib_subdir(Platform { os, arch });
        assert_eq!(at(Os::Mac, Arch::Arm64), "data/mac-arm/lib64");
        assert_eq!(at(Os::Mac, Arch::X64), "data/mac/lib64");
        assert_eq!(at(Os::Linux, Arch::Arm64), "data/linux-arm/lib64");
        assert_eq!(at(Os::Linux, Arch::X64), "data/linux/lib64");
        // Windows on ARM runs the x64 runtime under emulation.
        assert_eq!(at(Os::Windows, Arch::Arm64), "data/win/lib64");
    }

    #[test]
    fn installed_engine_checks_common_jars_and_native_runtime() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let platform = Platform { os: Os::Windows, arch: Arch::X64 };
        assert!(installed_engine(data, platform).is_none());

        let root = engine_dir(data);
        let jars = root.join("jars");
        let native = root.join("runtime").join(native_lib_subdir(platform));
        std::fs::create_dir_all(&jars).unwrap();
        std::fs::create_dir_all(&native).unwrap();
        std::fs::write(root.join("runtime/build.prop"), "ro.build.version.sdk=35\n").unwrap();
        std::fs::write(native.join("layoutlib_jni.dll"), b"dll").unwrap();
        for artifact in COMMON_ARTIFACTS {
            let f = std::fs::File::create(jars.join(artifact.name)).unwrap();
            f.set_len(artifact.size).unwrap();
        }
        assert!(installed_engine(data, platform).is_some());

        uninstall_engine(data).unwrap();
        assert!(installed_engine(data, platform).is_none());
    }
}
