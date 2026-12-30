//! Check the Windows file version and the signing publisher of the locked editor image.
use std::fs::File;
use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
use std::path::Path;
use std::ptr::{from_mut, null, null_mut};
use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Cryptography::{CERT_NAME_SIMPLE_DISPLAY_TYPE, CertGetNameStringW};
use windows_sys::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
    WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
    WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO, VerQueryValueW,
};

fn version(path: &[u16]) -> Option<String> {
    // SAFETY: path is NUL-terminated. The output buffer remains allocated for
    // the lifetime of the fixed version block returned by VerQueryValueW.
    unsafe {
        let size = GetFileVersionInfoSizeW(path.as_ptr(), null_mut());
        if size == 0 || size > 16 * 1024 * 1024 {
            return None;
        }
        let mut buffer = vec![0u32; (size as usize).div_ceil(size_of::<u32>())];
        if GetFileVersionInfoW(path.as_ptr(), 0, size, buffer.as_mut_ptr().cast()) == 0 {
            return None;
        }
        let mut ptr = null_mut();
        let mut len = 0;
        if VerQueryValueW(buffer.as_ptr().cast(), windows_sys::w!("\\"), &mut ptr, &mut len) == 0
            || ptr.is_null()
            || (len as usize) < size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        let info = ptr.cast::<VS_FIXEDFILEINFO>().read_unaligned();
        let (ms, ls) = (info.dwFileVersionMS, info.dwFileVersionLS);
        Some(format!("{}.{}.{}", ms >> 16, ms & 0xffff, ls >> 16))
    }
}

fn signer(state: HANDLE) -> Option<String> {
    if state.is_null() {
        return None;
    }
    // SAFETY: these pointers are borrowed from a successful WinVerifyTrust
    // call. The caller closes the state only after copying the display name.
    unsafe {
        let chain = WTHelperProvDataFromStateData(state);
        if chain.is_null() {
            return None;
        }
        let signer = WTHelperGetProvSignerFromChain(chain, 0, 0, 0);
        if signer.is_null() {
            return None;
        }
        let cert = WTHelperGetProvCertFromChain(signer, 0).as_ref()?.pCert;
        if cert.is_null() {
            return None;
        }
        let mut name = [0u16; 512];
        let n =
            CertGetNameStringW(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, null(), name.as_mut_ptr(), name.len() as u32);
        if n <= 1 || n as usize >= name.len() {
            return None;
        }
        String::from_utf16(&name[..n as usize - 1]).ok()
    }
}

pub(super) fn matches(path: &Path, file: &File, expected: &str, publisher: &str) -> bool {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    if version(&path).as_deref() != Some(expected) {
        return false;
    }
    let mut input = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: file.as_raw_handle(),
        ..Default::default()
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut input },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: both calls borrow the same live trust data, path and locked image.
    // Close the provider state even if verification or signer lookup failed.
    unsafe {
        let status = WinVerifyTrust(INVALID_HANDLE_VALUE, &mut action, from_mut(&mut trust).cast());
        let allowed = status == 0 && signer(trust.hWVTStateData).as_deref() == Some(publisher);
        trust.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(INVALID_HANDLE_VALUE, &mut action, from_mut(&mut trust).cast());
        allowed
    }
}
