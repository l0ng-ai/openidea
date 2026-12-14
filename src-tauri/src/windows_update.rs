//! A process launched by Windows Installer can inherit RedirectionGuard and fail to
//! traverse user junctions (e.g. Scoop's current JDK). Ask the desktop to open the
//! updated IDE before starting Tauri, so the IDE and its children get a normal launch.

const MSI_RELAUNCH: &str = "--openidea-msi-relaunch";

fn desktop_args(args: &str) -> Option<&str> {
    let mut parts = args.trim_start().splitn(2, [' ', '\t']);
    if parts.next()? != MSI_RELAUNCH {
        return None;
    }
    Some(parts.next().unwrap_or_default().trim_start())
}

#[cfg(windows)]
pub fn relaunched_from_desktop() -> bool {
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
    use windows::Win32::System::Environment::GetCommandLineW;
    use windows::Win32::UI::Shell::PathGetArgsW;

    if !std::env::args_os().nth(1).is_some_and(|arg| arg == MSI_RELAUNCH) {
        return false;
    }
    // Keep the exact quoting of the original arguments, including empty strings.
    let Ok(args) = (unsafe { PathGetArgsW(GetCommandLineW()).to_string() }) else { return false };
    let Some(args) = desktop_args(&args) else { return false };
    if unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_err() {
        return false;
    }
    let result = open_from_desktop(args);
    unsafe { CoUninitialize() };
    // A machine without Explorer can still start the IDE in this process.
    if let Err(error) = result {
        eprintln!("OpenIDEA: could not reopen from the desktop: {error}");
        return false;
    }
    true
}

#[cfg(windows)]
fn open_from_desktop(args: &str) -> windows::core::Result<()> {
    use windows::Win32::System::Com::{CLSCTX_LOCAL_SERVER, CoCreateInstance, IDispatch, IServiceProvider};
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Shell::{
        CSIDL_DESKTOP, IShellBrowser, IShellDispatch2, IShellFolderViewDual, IShellWindows, SID_STopLevelBrowser,
        SVGIO_BACKGROUND, SWC_DESKTOP, SWFO_NEEDDISPATCH, ShellWindows,
    };
    use windows::core::{BSTR, Interface};

    let exe = std::env::current_exe()?;
    let cwd = std::env::current_dir()?;
    // Get the shell object hosted by the desktop Explorer, not an in-process Shell.Application.
    unsafe {
        let windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)?;
        let desktop = VARIANT::from(CSIDL_DESKTOP as i32);
        let mut hwnd = 0;
        let dispatch =
            windows.FindWindowSW(&desktop, &VARIANT::default(), SWC_DESKTOP, &mut hwnd, SWFO_NEEDDISPATCH)?;
        let browser: IShellBrowser = dispatch.cast::<IServiceProvider>()?.QueryService(&SID_STopLevelBrowser)?;
        let background: IDispatch = browser.QueryActiveShellView()?.GetItemObject(SVGIO_BACKGROUND)?;
        let shell: IShellDispatch2 = background.cast::<IShellFolderViewDual>()?.Application()?.cast()?;
        shell.ShellExecute(
            &BSTR::from(exe.to_string_lossy().as_ref()),
            &VARIANT::from(args),
            &VARIANT::from(cwd.to_string_lossy().as_ref()),
            &VARIANT::from("open"),
            &VARIANT::from(1i32),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn msi_auto_launch_marks_the_restart_and_keeps_the_previous_arguments() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        let wix = &config["bundle"]["windows"]["wix"];
        assert!(
            wix["fragmentPaths"]
                .as_array()
                .is_some_and(|paths| paths.iter().any(|p| p == "windows/update-relaunch.wxs"))
        );
        let fragment = include_str!("../windows/update-relaunch.wxs");
        let groups = wix["componentGroupRefs"].as_array().unwrap();
        assert!(
            groups
                .iter()
                .filter_map(|id| id.as_str())
                .any(|id| fragment.contains(&format!(r#"<ComponentGroup Id="{id}""#)))
        );
        assert!(fragment.contains(r#"Id="LAUNCHAPPARGS""#));
        assert!(fragment.contains("AUTOLAUNCHAPP AND NOT Installed"));
        assert!(fragment.contains(&format!(r#"Value="{MSI_RELAUNCH} [LAUNCHAPPARGS]""#)));
    }

    #[test]
    fn only_the_msi_launch_is_forwarded_once() {
        assert_eq!(desktop_args("--openidea-msi-relaunch"), Some(""));
        assert_eq!(desktop_args("--openidea-msi-relaunch "), Some(""));
        let args = r#""C:\项目 with spaces" --file "src\Main.java" "" --line 3"#;
        assert_eq!(desktop_args(&format!("--openidea-msi-relaunch {args}")), Some(args));
        assert_eq!(desktop_args(args), None);
        assert_eq!(desktop_args(""), None);
        assert_eq!(desktop_args("--openidea-msi-relaunch-other"), None);
        assert_eq!(desktop_args("--file --openidea-msi-relaunch"), None);
    }
}
