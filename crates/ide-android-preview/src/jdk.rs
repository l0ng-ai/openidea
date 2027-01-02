//! Preview JVM resolution and architecture detection (`$JAVA_HOME/release` `OS_ARCH`
//! and Windows PE machine fallback).

use crate::engine::required_jvm_arch;
use ide_core::{IdeError, IdeResult};
use ide_sdk::java::{Jdk, java_executable, jdk_at};
use ide_tools::platform::{Arch, Os, Platform};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Minimum JDK feature version able to run `layoutlib:17.1.1` (bytecode v65 / Java 21).
pub const MIN_PREVIEW_JAVA: u32 = 21;

/// Locked JVM startup flags verified on JDK 21 LTS and JDK 25 LTS (`java/android-preview/README.md`).
pub const PREVIEW_JVM_ARGS: &[&str] = &[
    "-Dfile.encoding=UTF-8",
    "-Dstdout.encoding=UTF-8",
    // The resident worker keeps layoutlib, the Compose runtime and merged resources in memory;
    // cap heap, metaspace, and JIT tier (C1-only avoids ~100 MiB of C2 CodeCache and speeds up
    // cold starts), and aggressively return idle heap pages back to the OS between renders.
    "-Xms32m",
    "-Xmx1024m",
    "-XX:MaxMetaspaceSize=256m",
    "-XX:TieredStopAtLevel=1",
    "-XX:+UseG1GC",
    "-XX:MinHeapFreeRatio=5",
    "-XX:MaxHeapFreeRatio=15",
    "-XX:SoftRefLRUPolicyMSPerMB=0",
    "-XX:G1PeriodicGCInterval=5000",
    "-XX:-G1PeriodicGCInvokesConcurrent",
    "--enable-native-access=ALL-UNNAMED",
    "--add-opens=java.base/java.lang=ALL-UNNAMED",
    "--add-opens=java.base/java.lang.reflect=ALL-UNNAMED",
    "--add-opens=java.base/java.util=ALL-UNNAMED",
    "--add-opens=java.base/java.io=ALL-UNNAMED",
    "--add-opens=java.base/java.nio=ALL-UNNAMED",
    "--add-opens=java.desktop/java.awt=ALL-UNNAMED",
    "--add-opens=java.desktop/java.awt.image=ALL-UNNAMED",
    "--add-exports=java.base/jdk.internal.ref=ALL-UNNAMED",
    "--add-exports=java.base/sun.util.locale=ALL-UNNAMED",
    "--add-exports=java.base/sun.util.locale.provider=ALL-UNNAMED",
];

/// Resolved JDK ready to host the Android preview worker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedJdk {
    pub home: PathBuf,
    pub java: PathBuf,
    pub major: u32,
    pub arch: Arch,
}

/// Parses `OS_ARCH="..."` from a JDK `release` file.
pub fn parse_release_arch(release: &str) -> Option<Arch> {
    let raw = release.lines().find_map(|line| line.trim().strip_prefix("OS_ARCH="))?;
    match raw.trim().trim_matches('"').to_ascii_lowercase().as_str() {
        "amd64" | "x86_64" | "x64" => Some(Arch::X64),
        "aarch64" | "arm64" => Some(Arch::Arm64),
        _ => None,
    }
}

/// Reads the COFF Machine field (`0x8664` AMD64 / `0xAA64` ARM64) of a Windows PE binary.
pub fn pe_machine_arch(binary: &Path) -> Option<Arch> {
    let mut file = std::fs::File::open(binary).ok()?;
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).ok()?;
    if &dos[0..2] != b"MZ" {
        return None;
    }
    let pe_offset = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    file.seek(SeekFrom::Start(pe_offset)).ok()?;
    let mut pe_header = [0u8; 6];
    file.read_exact(&mut pe_header).ok()?;
    if &pe_header[0..4] != b"PE\0\0" {
        return None;
    }
    let machine = u16::from_le_bytes([pe_header[4], pe_header[5]]);
    match machine {
        0x8664 => Some(Arch::X64),
        0xAA64 => Some(Arch::Arm64),
        _ => None,
    }
}

/// Detects the CPU architecture of a JDK installation: `$JAVA_HOME/release` `OS_ARCH` first,
/// falling back to parsing `bin/java.exe`'s PE machine header on Windows binaries.
pub fn detect_jdk_arch(home: &Path) -> Option<Arch> {
    if let Ok(release) = std::fs::read_to_string(home.join("release"))
        && let Some(arch) = parse_release_arch(&release)
    {
        return Some(arch);
    }
    pe_machine_arch(&home.join("bin").join("java.exe"))
}

/// Picks a JDK capable of running the Android preview engine on `platform`.
///
/// - Enforces `major >= MIN_PREVIEW_JAVA` (Java 21 for layoutlib 17.1.1).
/// - Enforces `arch == required_jvm_arch(platform)` (on Windows ARM64 this strictly
///   requires an x64 JDK to match the x64 `layoutlib_jni.dll`, never falling back to ARM64).
/// - When `explicit` is provided, validates that JDK directly instead of silently choosing another.
pub fn resolve_jdk(jdks: &[Jdk], platform: Platform, explicit: Option<&Path>) -> IdeResult<ResolvedJdk> {
    let wanted_arch = required_jvm_arch(platform);
    let check = |jdk: &Jdk| -> IdeResult<ResolvedJdk> {
        if jdk.major < MIN_PREVIEW_JAVA {
            return Err(IdeError::unavailable(format!(
                "Android Preview requires JDK {MIN_PREVIEW_JAVA} or newer, but {} is JDK {}.",
                jdk.home.display(),
                jdk.major
            )));
        }
        let Some(arch) = detect_jdk_arch(&jdk.home) else {
            return Err(IdeError::unavailable(format!(
                "Could not determine CPU architecture for JDK at {}.",
                jdk.home.display()
            )));
        };
        if arch != wanted_arch {
            return Err(IdeError::unavailable(format!(
                "Android Preview on {:?} {:?} requires an {:?} JDK, but {} is {:?}.",
                platform.os,
                platform.arch,
                wanted_arch,
                jdk.home.display(),
                arch
            )));
        }
        let java =
            if platform.os == Os::Windows { jdk.home.join("bin").join("java.exe") } else { java_executable(&jdk.home) };
        Ok(ResolvedJdk { home: jdk.home.clone(), java, major: jdk.major, arch })
    };

    if let Some(path) = explicit {
        let jdk =
            jdk_at(path).ok_or_else(|| IdeError::unavailable(format!("No valid JDK found at {}.", path.display())))?;
        return check(&jdk);
    }

    for jdk in jdks {
        if let Ok(resolved) = check(jdk) {
            return Ok(resolved);
        }
    }

    if platform.os == Os::Windows && platform.arch == Arch::Arm64 {
        return Err(IdeError::unavailable(format!(
            "Android Preview on Windows ARM64 requires an x64 JDK {MIN_PREVIEW_JAVA}+ (runs via Prism to load layoutlib_jni.dll). Download an x64 Eclipse Temurin JDK {MIN_PREVIEW_JAVA}+."
        )));
    }

    Err(IdeError::unavailable(format!(
        "Android Preview requires a {:?} JDK {MIN_PREVIEW_JAVA} or newer; none was found.",
        wanted_arch
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_pe(machine: u16) -> Vec<u8> {
        let mut buf = vec![0u8; 0x90];
        buf[0] = b'M';
        buf[1] = b'Z';
        let pe_offset: u32 = 0x80;
        buf[60..64].copy_from_slice(&pe_offset.to_le_bytes());
        buf[0x80..0x84].copy_from_slice(b"PE\0\0");
        buf[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
        buf
    }

    fn make_fake_jdk(root: &Path, name: &str, major: u32, os_arch: Option<&str>, pe_machine: Option<u16>) -> Jdk {
        let home = root.join(name);
        std::fs::create_dir_all(home.join("bin")).unwrap();
        let mut release = format!("JAVA_VERSION=\"{major}.0.1\"\n");
        if let Some(arch) = os_arch {
            release.push_str(&format!("OS_ARCH=\"{arch}\"\n"));
        }
        std::fs::write(home.join("release"), release).unwrap();
        let exe_bytes = pe_machine.map(fake_pe).unwrap_or_default();
        std::fs::write(home.join("bin").join("java.exe"), &exe_bytes).unwrap();
        std::fs::write(home.join("bin").join("java"), &exe_bytes).unwrap();
        Jdk { major, home: ide_core::canonicalize(&home).unwrap() }
    }

    #[test]
    fn parses_release_os_arch_values() {
        assert_eq!(parse_release_arch("OS_ARCH=\"amd64\"\n"), Some(Arch::X64));
        assert_eq!(parse_release_arch("OS_ARCH=\"x86_64\"\n"), Some(Arch::X64));
        assert_eq!(parse_release_arch("OS_ARCH=\"aarch64\"\n"), Some(Arch::Arm64));
        assert_eq!(parse_release_arch("OS_ARCH=\"arm64\"\n"), Some(Arch::Arm64));
        assert_eq!(parse_release_arch("JAVA_VERSION=\"21\"\n"), None);
    }

    #[test]
    fn detects_pe_machine_when_release_omits_os_arch() {
        let tmp = tempfile::tempdir().unwrap();
        let x64 = make_fake_jdk(tmp.path(), "jdk21-x64", 21, None, Some(0x8664));
        let arm64 = make_fake_jdk(tmp.path(), "jdk21-arm64", 21, None, Some(0xAA64));
        let invalid = make_fake_jdk(tmp.path(), "jdk21-bad", 21, None, None);

        assert_eq!(detect_jdk_arch(&x64.home), Some(Arch::X64));
        assert_eq!(detect_jdk_arch(&arm64.home), Some(Arch::Arm64));
        assert_eq!(detect_jdk_arch(&invalid.home), None);
    }

    #[test]
    fn resolves_jdk_with_version_and_windows_arm64_x64_requirement() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk17_x64 = make_fake_jdk(tmp.path(), "jdk17-x64", 17, Some("amd64"), Some(0x8664));
        let jdk21_arm = make_fake_jdk(tmp.path(), "jdk21-arm", 21, Some("aarch64"), Some(0xAA64));
        let jdk21_x64 = make_fake_jdk(tmp.path(), "jdk21-x64", 21, Some("amd64"), Some(0x8664));
        let jdk25_arm = make_fake_jdk(tmp.path(), "jdk25-arm", 25, Some("aarch64"), Some(0xAA64));

        // Windows ARM64 must skip ARM64 JDKs and pick x64 JDK 21+.
        let win_arm = Platform { os: Os::Windows, arch: Arch::Arm64 };
        let resolved = resolve_jdk(&[jdk17_x64.clone(), jdk21_arm.clone(), jdk21_x64.clone()], win_arm, None).unwrap();
        assert_eq!(resolved.home, jdk21_x64.home);
        assert_eq!(resolved.arch, Arch::X64);

        // Windows ARM64 with only ARM64 JDK fails with a clear message.
        let err = resolve_jdk(&[jdk21_arm.clone(), jdk25_arm.clone()], win_arm, None).unwrap_err();
        assert!(err.message.contains("Windows ARM64") && err.message.contains("x64"), "{err}");

        // Linux ARM64 picks native ARM64 JDK 21+.
        let linux_arm = Platform { os: Os::Linux, arch: Arch::Arm64 };
        let resolved =
            resolve_jdk(&[jdk17_x64.clone(), jdk21_x64.clone(), jdk21_arm.clone()], linux_arm, None).unwrap();
        assert_eq!(resolved.home, jdk21_arm.home);
        assert_eq!(resolved.arch, Arch::Arm64);

        // Explicit JDK 17 is rejected rather than silently substituted.
        let win_x64 = Platform { os: Os::Windows, arch: Arch::X64 };
        let err = resolve_jdk(std::slice::from_ref(&jdk21_x64), win_x64, Some(&jdk17_x64.home)).unwrap_err();
        assert!(err.message.contains("JDK 21"), "{err}");
    }
}
