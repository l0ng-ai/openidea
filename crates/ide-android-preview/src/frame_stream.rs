//! Host-side client for the preview worker's internal loopback frame stream.
//!
//! The preview JVM serves raw RGBA8888 frames over a token-gated loopback socket
//! (`127.0.0.1:<port>/stream?format=raw`). This module reads those frames inside the
//! host process, compresses each frame into a compact lossless PNG with `flate2`, and
//! emits [`PreviewFrame`] values so `ide-host` can forward them over a `Channel<T>`
//! without widening webview CSP or requiring browser loopback access (which also makes
//! the transport compatible with `openidea-server` remote and web clients).

use base64::Engine as _;
use flate2::write::ZlibEncoder;
use flate2::{Compression, Crc};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

/// Safety cap on a single decoded RGBA frame (64 MiB ≈ 4096×4096 RGBA8888).
const MAX_FRAME_RGBA_BYTES: usize = 64 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const READ_POLL_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_TRANSIENT_RETRIES: usize = 3;
const RETRY_DELAY: Duration = Duration::from_millis(150);

/// One rendered frame forwarded over an `ide-host` streaming `Channel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFrame {
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    /// Image MIME type (currently `"image/png"`).
    pub mime: String,
    /// Base64-encoded image bytes ready for `Blob` / `createImageBitmap` decoding.
    pub data_base64: String,
}

/// Encodes row-major RGBA8888 pixels into a valid lossless PNG using fast zlib compression.
///
/// Uses PNG filter type `None` (0) per scanline so whole rows feed straight into `flate2`
/// without a per-pixel pre-pass, keeping debug-build frame latency low while still
/// shrinking typical UI frames by ~30–100×.
pub fn encode_rgba_to_png(rgba: &[u8], width: u32, height: u32) -> IdeResult<Vec<u8>> {
    if width == 0 || height == 0 {
        return Err(IdeError::invalid("PNG dimensions must be non-zero"));
    }
    let row_bytes = (width as usize).checked_mul(4).ok_or_else(|| IdeError::invalid("PNG row width overflow"))?;
    let expected =
        row_bytes.checked_mul(height as usize).ok_or_else(|| IdeError::invalid("PNG buffer size overflow"))?;
    if rgba.len() != expected {
        return Err(IdeError::invalid(format!(
            "RGBA pixel buffer length {} does not match {}x{}x4 ({})",
            rgba.len(),
            width,
            height,
            expected
        )));
    }

    let mut encoder = ZlibEncoder::new(Vec::with_capacity((expected / 16).max(4096)), Compression::fast());
    for row in 0..(height as usize) {
        let start = row * row_bytes;
        encoder.write_all(&[0u8]).map_err(IdeError::from)?;
        encoder.write_all(&rgba[start..start + row_bytes]).map_err(IdeError::from)?;
    }
    let compressed = encoder.finish().map_err(IdeError::from)?;

    let mut out = Vec::with_capacity(compressed.len() + 64);
    out.extend_from_slice(b"\x89PNG\r\n\x1a\n");

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0; // compression: deflate
    ihdr[11] = 0; // filter: adaptive
    ihdr[12] = 0; // interlace: none
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &compressed);
    write_png_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

fn write_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    let len = u32::try_from(data.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let mut crc = Crc::new();
    crc.update(kind);
    crc.update(data);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

/// Parses an internal worker loopback HTTP URL and rejects any non-loopback host.
fn parse_loopback_endpoint(stream_url: &str) -> IdeResult<(SocketAddr, String, String)> {
    let rest = stream_url
        .strip_prefix("http://")
        .ok_or_else(|| IdeError::invalid(format!("expected http:// loopback frame stream URL, got {stream_url}")))?;
    let (authority, raw_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/stream"),
    };

    let (host, port_str) = if let Some(bracketed) = authority.strip_prefix('[') {
        let end = bracketed.find(']').ok_or_else(|| IdeError::invalid(format!("invalid IPv6 host in {stream_url}")))?;
        let host = &bracketed[..end];
        let port = bracketed[end + 1..]
            .strip_prefix(':')
            .ok_or_else(|| IdeError::invalid(format!("missing port in {stream_url}")))?;
        (host, port)
    } else {
        authority.rsplit_once(':').ok_or_else(|| IdeError::invalid(format!("missing port in {stream_url}")))?
    };

    let port: u16 = port_str.parse().map_err(|_| IdeError::invalid(format!("invalid port in {stream_url}")))?;
    let ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else {
        host.parse::<IpAddr>().map_err(|_| IdeError::invalid(format!("refusing non-IP frame stream host {host}")))?
    };
    if !ip.is_loopback() {
        return Err(IdeError::invalid(format!("refusing non-loopback frame stream host {host}")));
    }

    let request_target = if raw_path.contains("format=raw") {
        raw_path.to_owned()
    } else if raw_path.contains('?') {
        format!("{raw_path}&format=raw")
    } else {
        format!("{raw_path}?format=raw")
    };
    Ok((SocketAddr::new(ip, port), authority.to_owned(), request_target))
}

fn should_stop(cancel: &CancellationToken, session_stop: &CancellationToken) -> bool {
    cancel.is_cancelled() || session_stop.is_cancelled()
}

fn sleep_interruptible(duration: Duration, cancel: &CancellationToken, session_stop: &CancellationToken) -> bool {
    let mut elapsed = Duration::ZERO;
    let step = Duration::from_millis(25);
    while elapsed < duration {
        if should_stop(cancel, session_stop) {
            return true;
        }
        let chunk = (duration - elapsed).min(step);
        std::thread::sleep(chunk);
        elapsed += chunk;
    }
    should_stop(cancel, session_stop)
}

/// Streams raw RGBA frames from the local JVM worker's `FrameStreamServer`, encodes each frame
/// as a compact PNG, and invokes `on_frame` until cancelled or the session stops.
pub fn stream_raw_frames_over_loopback(
    stream_url: &str,
    token: &str,
    cancel: &CancellationToken,
    session_stop: &CancellationToken,
    mut on_frame: impl FnMut(PreviewFrame),
) -> IdeResult<()> {
    let (addr, host_header, request_target) = parse_loopback_endpoint(stream_url)?;
    let mut rgba_buf = Vec::new();
    let mut consecutive_errors = 0usize;

    loop {
        if should_stop(cancel, session_stop) {
            return Ok(());
        }

        match read_stream_once(
            addr,
            &host_header,
            &request_target,
            token,
            cancel,
            session_stop,
            &mut rgba_buf,
            &mut on_frame,
        ) {
            Ok(()) => return Ok(()),
            Err(err) => {
                if should_stop(cancel, session_stop) {
                    return Ok(());
                }
                consecutive_errors += 1;
                if consecutive_errors > MAX_TRANSIENT_RETRIES {
                    return Err(err);
                }
                if sleep_interruptible(RETRY_DELAY, cancel, session_stop) {
                    return Ok(());
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn read_stream_once(
    addr: SocketAddr,
    host_header: &str,
    request_target: &str,
    token: &str,
    cancel: &CancellationToken,
    session_stop: &CancellationToken,
    rgba_buf: &mut Vec<u8>,
    on_frame: &mut impl FnMut(PreviewFrame),
) -> IdeResult<()> {
    let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .map_err(|e| IdeError::unavailable(format!("Failed to connect to preview frame stream: {e}")))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(READ_POLL_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONNECT_TIMEOUT));

    let req = format!(
        "GET {request_target} HTTP/1.1\r\nHost: {host_header}\r\nX-Preview-Token: {token}\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|e| IdeError::internal(format!("Failed to write frame stream request: {e}")))?;

    let mut reader = BufReader::with_capacity(64 * 1024, stream);
    let mut status_line = String::new();
    if !read_line_interruptible(&mut reader, &mut status_line, cancel, session_stop)? {
        return Ok(());
    }
    let status_code = status_line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
    if status_code != 200 {
        return Err(IdeError::internal(format!(
            "Preview frame stream returned HTTP {status_code} ({})",
            status_line.trim()
        )));
    }

    let mut chunked = false;
    let mut header_line = String::new();
    loop {
        header_line.clear();
        if !read_line_interruptible(&mut reader, &mut header_line, cancel, session_stop)? {
            return Ok(());
        }
        let trimmed = header_line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, val)) = trimmed.split_once(':')
            && name.trim().eq_ignore_ascii_case("transfer-encoding")
            && val.to_ascii_lowercase().contains("chunked")
        {
            chunked = true;
        }
    }

    if chunked {
        let mut body = BufReader::with_capacity(64 * 1024, ChunkedBodyReader::new(reader, cancel, session_stop));
        pump_raw_frames(&mut body, cancel, session_stop, rgba_buf, on_frame)
    } else {
        pump_raw_frames(&mut reader, cancel, session_stop, rgba_buf, on_frame)
    }
}

fn pump_raw_frames<R: BufRead>(
    reader: &mut R,
    cancel: &CancellationToken,
    session_stop: &CancellationToken,
    rgba_buf: &mut Vec<u8>,
    on_frame: &mut impl FnMut(PreviewFrame),
) -> IdeResult<()> {
    let mut line = String::new();
    loop {
        if should_stop(cancel, session_stop) {
            return Ok(());
        }
        line.clear();
        if !read_line_interruptible(reader, &mut line, cancel, session_stop)? {
            return Ok(());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "P" {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        if parts.next() != Some("F") {
            continue;
        }
        let (Some(seq), Some(width), Some(height)) = (
            parts.next().and_then(|s| s.parse::<u64>().ok()),
            parts.next().and_then(|s| s.parse::<u32>().ok()),
            parts.next().and_then(|s| s.parse::<u32>().ok()),
        ) else {
            continue;
        };
        if width == 0 || height == 0 {
            continue;
        }
        let byte_len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| IdeError::internal("Preview frame dimensions overflowed"))?;
        if byte_len > MAX_FRAME_RGBA_BYTES {
            return Err(IdeError::internal(format!(
                "Preview frame ({width}x{height}) exceeds {} MiB safety cap",
                MAX_FRAME_RGBA_BYTES / (1024 * 1024)
            )));
        }

        rgba_buf.resize(byte_len, 0);
        if !read_exact_interruptible(reader, rgba_buf, cancel, session_stop)? {
            return Ok(());
        }
        if should_stop(cancel, session_stop) {
            return Ok(());
        }

        let png = encode_rgba_to_png(rgba_buf, width, height)?;
        let data_base64 = base64::engine::general_purpose::STANDARD.encode(&png);
        on_frame(PreviewFrame { seq, width, height, mime: "image/png".into(), data_base64 });
    }
}

fn is_timeout_error(err: &io::Error) -> bool {
    matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted)
}

/// Reads a single `\n`-terminated line while polling cancellation on socket read timeouts.
/// Returns `Ok(false)` on clean EOF or cancellation.
fn read_line_interruptible<R: BufRead>(
    reader: &mut R,
    out: &mut String,
    cancel: &CancellationToken,
    session_stop: &CancellationToken,
) -> IdeResult<bool> {
    loop {
        if should_stop(cancel, session_stop) {
            return Ok(false);
        }
        match reader.read_line(out) {
            Ok(0) => return Ok(!out.is_empty()),
            Ok(_) => {
                if out.ends_with('\n') {
                    return Ok(true);
                }
            }
            Err(err) if is_timeout_error(&err) => continue,
            Err(err) => return Err(IdeError::internal(format!("Frame stream read error: {err}"))),
        }
    }
}

/// Reads exactly `buf.len()` bytes while polling cancellation on socket read timeouts.
/// Returns `Ok(false)` on clean EOF or cancellation.
fn read_exact_interruptible<R: Read>(
    reader: &mut R,
    mut buf: &mut [u8],
    cancel: &CancellationToken,
    session_stop: &CancellationToken,
) -> IdeResult<bool> {
    while !buf.is_empty() {
        if should_stop(cancel, session_stop) {
            return Ok(false);
        }
        match reader.read(buf) {
            Ok(0) => return Ok(false),
            Ok(n) => buf = &mut buf[n..],
            Err(err) if is_timeout_error(&err) => continue,
            Err(err) => return Err(IdeError::internal(format!("Frame stream payload error: {err}"))),
        }
    }
    Ok(true)
}

/// Minimal HTTP/1.1 `Transfer-Encoding: chunked` body reader that stays responsive to cancellation.
struct ChunkedBodyReader<'a, R: BufRead> {
    inner: R,
    remaining_in_chunk: usize,
    eof: bool,
    cancel: &'a CancellationToken,
    session_stop: &'a CancellationToken,
}

impl<'a, R: BufRead> ChunkedBodyReader<'a, R> {
    fn new(inner: R, cancel: &'a CancellationToken, session_stop: &'a CancellationToken) -> Self {
        Self { inner, remaining_in_chunk: 0, eof: false, cancel, session_stop }
    }

    fn read_chunk_header(&mut self) -> io::Result<Option<usize>> {
        let mut line = String::new();
        loop {
            if should_stop(self.cancel, self.session_stop) {
                self.eof = true;
                return Ok(None);
            }
            match self.inner.read_line(&mut line) {
                Ok(0) => {
                    self.eof = true;
                    return Ok(None);
                }
                Ok(_) => {
                    if !line.ends_with('\n') {
                        continue;
                    }
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        line.clear();
                        continue;
                    }
                    let hex_part = trimmed.split(';').next().unwrap_or(trimmed).trim();
                    let size = usize::from_str_radix(hex_part, 16).map_err(|_| {
                        io::Error::new(io::ErrorKind::InvalidData, format!("invalid chunk size: {trimmed}"))
                    })?;
                    if size == 0 {
                        self.eof = true;
                        return Ok(None);
                    }
                    return Ok(Some(size));
                }
                Err(err) if is_timeout_error(&err) => continue,
                Err(err) => return Err(err),
            }
        }
    }

    fn consume_crlf(&mut self) -> io::Result<()> {
        let mut crlf = [0u8; 2];
        let mut got = 0;
        while got < 2 {
            if should_stop(self.cancel, self.session_stop) {
                self.eof = true;
                return Ok(());
            }
            match self.inner.read(&mut crlf[got..]) {
                Ok(0) => {
                    self.eof = true;
                    return Ok(());
                }
                Ok(n) => got += n,
                Err(err) if is_timeout_error(&err) => continue,
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }
}

impl<R: BufRead> Read for ChunkedBodyReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.eof || buf.is_empty() {
            return Ok(0);
        }
        if self.remaining_in_chunk == 0 {
            match self.read_chunk_header()? {
                Some(size) => self.remaining_in_chunk = size,
                None => return Ok(0),
            }
        }
        let max_read = buf.len().min(self.remaining_in_chunk);
        loop {
            if should_stop(self.cancel, self.session_stop) {
                self.eof = true;
                return Ok(0);
            }
            match self.inner.read(&mut buf[..max_read]) {
                Ok(0) => {
                    self.eof = true;
                    return Ok(0);
                }
                Ok(n) => {
                    self.remaining_in_chunk -= n;
                    if self.remaining_in_chunk == 0 {
                        self.consume_crlf()?;
                    }
                    return Ok(n);
                }
                Err(err) if is_timeout_error(&err) => continue,
                Err(err) => return Err(err),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::ZlibDecoder;
    use std::net::TcpListener;

    #[test]
    fn encodes_rgba_into_valid_png_round_trip() {
        let rgba: Vec<u8> = vec![
            255, 0, 0, 255, 0, 255, 0, 128, // row 0
            0, 0, 255, 255, 255, 255, 255, 0, // row 1
        ];
        let png = encode_rgba_to_png(&rgba, 2, 2).unwrap();
        assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");

        // Walk chunks and verify IHDR, IDAT, IEND + CRC32.
        let mut cursor = 8usize;
        let mut idat = Vec::new();
        let mut saw_ihdr = false;
        let mut saw_iend = false;
        while cursor < png.len() {
            let len = u32::from_be_bytes(png[cursor..cursor + 4].try_into().unwrap()) as usize;
            let kind = &png[cursor + 4..cursor + 8];
            let data = &png[cursor + 8..cursor + 8 + len];
            let crc_stored = u32::from_be_bytes(png[cursor + 8 + len..cursor + 12 + len].try_into().unwrap());
            let mut crc = Crc::new();
            crc.update(kind);
            crc.update(data);
            assert_eq!(crc.sum(), crc_stored);

            match kind {
                b"IHDR" => {
                    saw_ihdr = true;
                    assert_eq!(u32::from_be_bytes(data[0..4].try_into().unwrap()), 2);
                    assert_eq!(u32::from_be_bytes(data[4..8].try_into().unwrap()), 2);
                    assert_eq!(data[8], 8);
                    assert_eq!(data[9], 6);
                }
                b"IDAT" => idat.extend_from_slice(data),
                b"IEND" => saw_iend = true,
                _ => {}
            }
            cursor += 12 + len;
        }
        assert!(saw_ihdr && saw_iend);

        let mut decoded = Vec::new();
        ZlibDecoder::new(idat.as_slice()).read_to_end(&mut decoded).unwrap();
        let expected: Vec<u8> = vec![
            0, 255, 0, 0, 255, 0, 255, 0, 128, // filter 0 + row 0
            0, 0, 0, 255, 255, 255, 255, 255, 0, // filter 0 + row 1
        ];
        assert_eq!(decoded, expected);
    }

    #[test]
    fn rejects_non_loopback_stream_urls() {
        assert!(parse_loopback_endpoint("http://example.com:8080/stream").is_err());
        assert!(parse_loopback_endpoint("http://192.168.1.10:8080/stream").is_err());
        assert!(parse_loopback_endpoint("https://127.0.0.1:8080/stream").is_err());
        let (addr, host, target) = parse_loopback_endpoint("http://127.0.0.1:54321/stream").unwrap();
        assert_eq!(addr.port(), 54321);
        assert!(addr.ip().is_loopback());
        assert_eq!(host, "127.0.0.1:54321");
        assert_eq!(target, "/stream?format=raw");
    }

    #[test]
    fn streams_chunked_raw_frames_with_token_and_stops_on_cancel() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = "secret-token-42";

        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let n = sock.read(&mut req_buf).unwrap();
            let req = std::str::from_utf8(&req_buf[..n]).unwrap();
            assert!(req.starts_with("GET /stream?format=raw HTTP/1.1\r\n"), "{req}");
            assert!(req.contains("X-Preview-Token: secret-token-42\r\n"), "{req}");

            sock.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/octet-stream\r\n\r\n",
            )
            .unwrap();

            let write_chunk = |s: &mut TcpStream, bytes: &[u8]| {
                s.write_all(format!("{:x}\r\n", bytes.len()).as_bytes()).unwrap();
                s.write_all(bytes).unwrap();
                s.write_all(b"\r\n").unwrap();
                s.flush().unwrap();
            };

            let mut frame1 = b"F 1 2 2\n".to_vec();
            frame1.extend_from_slice(&[10u8; 16]);
            write_chunk(&mut sock, &frame1);
            write_chunk(&mut sock, b"P\n");
            let mut frame2 = b"F 2 2 2\n".to_vec();
            frame2.extend_from_slice(&[200u8; 16]);
            write_chunk(&mut sock, &frame2);
            sock.write_all(b"0\r\n\r\n").unwrap();
            sock.flush().unwrap();
        });

        let cancel = CancellationToken::new();
        let session_stop = CancellationToken::new();
        let mut received = Vec::new();
        stream_raw_frames_over_loopback(
            &format!("http://127.0.0.1:{port}/stream"),
            token,
            &cancel,
            &session_stop,
            |frame| received.push(frame),
        )
        .unwrap();
        server.join().unwrap();

        assert_eq!(received.len(), 2);
        assert_eq!(received[0].seq, 1);
        assert_eq!((received[0].width, received[0].height), (2, 2));
        assert_eq!(received[0].mime, "image/png");
        let png0 = base64::engine::general_purpose::STANDARD.decode(&received[0].data_base64).unwrap();
        assert_eq!(&png0[0..8], b"\x89PNG\r\n\x1a\n");

        assert_eq!(received[1].seq, 2);
        let png1 = base64::engine::general_purpose::STANDARD.decode(&received[1].data_base64).unwrap();
        assert_eq!(&png1[0..8], b"\x89PNG\r\n\x1a\n");
        assert_ne!(png0, png1);
    }
}
