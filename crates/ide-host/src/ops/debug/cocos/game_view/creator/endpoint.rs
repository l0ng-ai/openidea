//! Check the operating system's listener tables before trusting any CDP replies.
use std::mem::{offset_of, size_of_val};
use std::net::Ipv4Addr;
use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
    TCP_TABLE_OWNER_PID_LISTENER,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

fn table(family: u16) -> Option<Vec<u32>> {
    let mut buffer = Vec::<u32>::new();
    let mut bytes = 0;
    // The listener set can change between the size query and the copy.
    for _ in 0..4 {
        let ptr = if buffer.is_empty() { std::ptr::null_mut() } else { buffer.as_mut_ptr().cast() };
        // SAFETY: a null pointer requests the size. Subsequent buffers have
        // at least the number of writable bytes passed to GetExtendedTcpTable.
        let status = unsafe { GetExtendedTcpTable(ptr, &mut bytes, 0, family.into(), TCP_TABLE_OWNER_PID_LISTENER, 0) };
        if status == NO_ERROR {
            return Some(buffer);
        }
        if status != ERROR_INSUFFICIENT_BUFFER || bytes == 0 || bytes > 16 * 1024 * 1024 {
            return None;
        }
        buffer.resize((bytes as usize).div_ceil(size_of::<u32>()), 0);
    }
    None
}

/// The caller supplies the matching Windows table offset and integer-only row type.
unsafe fn rows<T>(data: &[u32], offset: usize) -> Option<&[T]> {
    let count = *data.first()? as usize;
    if count > size_of_val(data).checked_sub(offset)? / size_of::<T>() {
        return None;
    }
    // SAFETY: both listener row types consist of bytes and aligned DWORDs.
    // The caller supplies the native offset, and the full slice fits in data.
    Some(unsafe { std::slice::from_raw_parts(data.as_ptr().byte_add(offset).cast(), count) })
}

fn matches(pid: u32, port: u16, ipv4: &[MIB_TCPROW_OWNER_PID], ipv6: &[MIB_TCP6ROW_OWNER_PID]) -> bool {
    let on_port = |raw: u32| u16::from_be(raw as u16) == port;
    let mut listeners = ipv4.iter().filter(|row| on_port(row.dwLocalPort));
    let Some(row) = listeners.next() else { return false };
    pid != 0
        && port != 0
        && row.dwOwningPid == pid
        && row.dwLocalAddr.to_ne_bytes() == Ipv4Addr::LOCALHOST.octets()
        && listeners.next().is_none()
        && !ipv6.iter().any(|row| on_port(row.dwLocalPort))
}

pub(super) fn owned(pid: u32, port: u16) -> bool {
    let (Some(v4), Some(v6)) = (table(AF_INET), table(AF_INET6)) else { return false };
    // SAFETY: OWNER_PID_LISTENER returns the corresponding MIB table for
    // each address family. Both buffers stay allocated until matches returns.
    unsafe {
        let Some(ipv4) = rows::<MIB_TCPROW_OWNER_PID>(&v4, offset_of!(MIB_TCPTABLE_OWNER_PID, table)) else {
            return false;
        };
        let Some(ipv6) = rows::<MIB_TCP6ROW_OWNER_PID>(&v6, offset_of!(MIB_TCP6TABLE_OWNER_PID, table)) else {
            return false;
        };
        matches(pid, port, ipv4, ipv6)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_ipv4_loopback_listener_belonging_to_the_editor_is_eligible() {
        let port = 52137_u16;
        let row = MIB_TCPROW_OWNER_PID {
            dwLocalAddr: u32::from_ne_bytes([127, 0, 0, 1]),
            dwLocalPort: u32::from(port.to_be()),
            dwOwningPid: 42,
            ..Default::default()
        };
        assert!(matches(42, port, &[row], &[]));
        assert!(!matches(43, port, &[row], &[]));
        assert!(!matches(42, port + 1, &[row], &[]));
        assert!(!matches(42, port, &[row, row], &[]));
        for ip in [[0, 0, 0, 0], [127, 0, 0, 2], [192, 168, 0, 1]] {
            let external = MIB_TCPROW_OWNER_PID { dwLocalAddr: u32::from_ne_bytes(ip), ..row };
            assert!(!matches(42, port, &[external], &[]));
        }
        let ipv6 = MIB_TCP6ROW_OWNER_PID { dwLocalPort: row.dwLocalPort, ..Default::default() };
        assert!(!matches(42, port, &[row], &[ipv6]));
        assert!(!matches(42, port, &[], &[ipv6]));
    }

    #[test]
    fn malformed_table_counts_cannot_overrun_the_buffer() {
        // SAFETY: the offset and row type correspond to the IPv4 table.
        unsafe {
            let offset = offset_of!(MIB_TCPTABLE_OWNER_PID, table);
            assert!(rows::<MIB_TCPROW_OWNER_PID>(&[u32::MAX], offset).is_none());
            assert!(rows::<MIB_TCPROW_OWNER_PID>(&[], offset).is_none());
            assert!(rows::<MIB_TCPROW_OWNER_PID>(&[0], offset).unwrap().is_empty());
        }
    }
}
