//! gRPC requests: `GRPC host:port/package.Service/Method` with the message as JSON.
//!
//! The message types come from the server's reflection service, or, when it has
//! none, from the project's `.proto` files. Unary and server-streaming methods
//! are sent; a stream's messages are collected until it ends.

use crate::client::describe;
use crate::exec::{HttpResponse, MAX_BODY, PreparedRequest};
use bytes::{Buf, Bytes, BytesMut};
use http_body_util::BodyExt;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use prost::Message;
use prost_reflect::prost_types::FileDescriptorProto;
use prost_reflect::{DescriptorPool, DynamicMessage, MethodDescriptor, SerializeOptions};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const METHOD: &str = "GRPC";

const UNKNOWN: u32 = 2;
const UNIMPLEMENTED: u32 = 12;

/// Request headers that are the protocol's own, not metadata to pass on.
const RESERVED_HEADERS: [&str; 6] =
    ["content-type", "content-length", "te", "host", "grpc-encoding", "grpc-accept-encoding"];

/// How a call ended: `grpc-status` and `grpc-message`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GrpcStatus {
    pub code: u32,
    /// The code's name, `NOT_FOUND`.
    pub name: String,
    pub message: String,
}

impl GrpcStatus {
    fn new(code: u32, message: impl Into<String>) -> Self {
        Self { code, name: code_name(code).to_owned(), message: message.into() }
    }

    pub fn is_ok(&self) -> bool {
        self.code == 0
    }
}

fn code_name(code: u32) -> &'static str {
    const NAMES: [&str; 17] = [
        "OK",
        "CANCELLED",
        "UNKNOWN",
        "INVALID_ARGUMENT",
        "DEADLINE_EXCEEDED",
        "NOT_FOUND",
        "ALREADY_EXISTS",
        "PERMISSION_DENIED",
        "RESOURCE_EXHAUSTED",
        "FAILED_PRECONDITION",
        "ABORTED",
        "OUT_OF_RANGE",
        "UNIMPLEMENTED",
        "INTERNAL",
        "UNAVAILABLE",
        "DATA_LOSS",
        "UNAUTHENTICATED",
    ];
    NAMES.get(code as usize).copied().unwrap_or("UNKNOWN")
}

/// The status of a response that carries none, from its HTTP status (the gRPC
/// specification's mapping).
fn status_of_http(status: u16) -> u32 {
    match status {
        400 => 13,
        401 => 16,
        403 => 7,
        404 => UNIMPLEMENTED,
        429 | 502..=504 => 14,
        _ => UNKNOWN,
    }
}

/// Where a request goes: the server and the method's path.
struct Target {
    base: reqwest::Url,
    service: String,
    method: String,
}

impl Target {
    /// `[grpc://|grpcs://|http://|https://]host:port/package.Service/Method`.
    fn parse(url: &str) -> IdeResult<Self> {
        let url = match url.split_once("://") {
            Some(("grpc", rest)) => format!("http://{rest}"),
            Some(("grpcs", rest)) => format!("https://{rest}"),
            _ => crate::client::with_scheme(url),
        };
        let parsed = url.parse::<reqwest::Url>().map_err(|e| IdeError::invalid(format!("invalid request: {e}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(IdeError::invalid(format!("a gRPC request cannot use {}://", parsed.scheme())));
        }
        let names = parsed.path().trim_matches('/').split_once('/');
        let Some((service, method)) = names.filter(|(s, m)| !s.is_empty() && !m.is_empty() && !m.contains('/')) else {
            return Err(IdeError::invalid("a gRPC request names its method as host:port/package.Service/Method"));
        };
        let (service, method) = (service.to_owned(), method.to_owned());
        let mut base = parsed;
        base.set_path("/");
        base.set_query(None);
        base.set_fragment(None);
        Ok(Self { base, service, method })
    }

    fn url(&self, service: &str, method: &str) -> IdeResult<reqwest::Url> {
        self.base.join(&format!("{service}/{method}")).map_err(|e| IdeError::invalid(format!("invalid request: {e}")))
    }
}

/// One finished call.
struct Call {
    http_status: reqwest::StatusCode,
    version: String,
    /// Response headers, then trailers.
    headers: Vec<(String, String)>,
    messages: Vec<Bytes>,
    status: GrpcStatus,
    /// Bytes of every message received; `messages` stops at [`MAX_BODY`].
    size: usize,
    truncated: bool,
    ttfb_ms: f64,
    total_ms: f64,
}

fn io(e: &reqwest::Error) -> IdeError {
    IdeError::new(ErrorKind::Io, describe(e))
}

fn header_list(map: &reqwest::header::HeaderMap) -> Vec<(String, String)> {
    map.iter().map(|(k, v)| (k.as_str().to_owned(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect()
}

/// `grpc-status` and `grpc-message` of `map`, when it carries a status.
fn status_in(map: &reqwest::header::HeaderMap) -> Option<GrpcStatus> {
    let code = map.get("grpc-status")?.to_str().ok()?.trim().parse::<u32>().ok()?;
    let message = map.get("grpc-message").map(|v| percent_decode(v.as_bytes())).unwrap_or_default();
    Some(GrpcStatus::new(code, message))
}

/// `grpc-message` is percent-encoded UTF-8.
fn percent_decode(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%').then(|| bytes.get(i + 1..i + 3)).flatten();
        match hex.and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A message in its length-prefixed frame, uncompressed.
fn frame(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + 5);
    out.push(0);
    out.extend_from_slice(&(message.len() as u32).to_be_bytes());
    out.extend_from_slice(message);
    out
}

/// Sends `messages` to `url` and reads the response until its trailers.
/// Cancelled when `cancel` fires.
async fn call(
    client: &reqwest::Client,
    url: reqwest::Url,
    metadata: &[(String, String)],
    messages: &[Vec<u8>],
    cancel: &CancellationToken,
) -> IdeResult<Call> {
    let mut builder = client.post(url).version(reqwest::Version::HTTP_2);
    for (k, v) in metadata {
        if !RESERVED_HEADERS.iter().any(|r| k.eq_ignore_ascii_case(r)) {
            builder = builder.header(k, v);
        }
    }
    let body: Vec<u8> = messages.iter().flat_map(|m| frame(m)).collect();
    let request = builder
        .header("content-type", "application/grpc")
        .header("te", "trailers")
        .header("grpc-accept-encoding", "identity")
        .body(body)
        .build()
        .map_err(|e| IdeError::invalid(format!("invalid request: {e}")))?;
    let started = Instant::now();
    let response = tokio::select! {
        r = client.execute(request) => r.map_err(|e| io(&e))?,
        () = cancel.cancelled() => return Err(IdeError::cancelled()),
    };
    let ttfb_ms = started.elapsed().as_secs_f64() * 1000.0;
    let http_status = response.status();
    let version = format!("{:?}", response.version());
    let mut headers = header_list(response.headers());
    // A call that fails before its first message has its status in the headers.
    let mut status = status_in(response.headers());
    let is_grpc = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/grpc"));
    if status.is_none() && (!http_status.is_success() || !is_grpc) {
        let reason = if http_status.is_success() {
            "the server did not answer with gRPC".to_owned()
        } else {
            format!("HTTP {}", http_status.as_u16())
        };
        status = Some(GrpcStatus::new(status_of_http(http_status.as_u16()), reason));
    }

    let mut body = http::Response::<reqwest::Body>::from(response).into_body();
    let mut pending = BytesMut::new();
    let mut messages = Vec::new();
    let (mut size, mut kept) = (0usize, 0usize);
    loop {
        let next = tokio::select! {
            f = body.frame() => f,
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        };
        let Some(next) = next else { break };
        let next = next.map_err(|e| io(&e))?;
        if let Some(trailers) = next.trailers_ref() {
            status = status_in(trailers).or(status);
            headers.extend(header_list(trailers));
            continue;
        }
        let Ok(data) = next.into_data() else { continue };
        if !is_grpc {
            continue;
        }
        pending.extend_from_slice(&data);
        while pending.len() >= 5 {
            let length = u32::from_be_bytes([pending[1], pending[2], pending[3], pending[4]]) as usize;
            if length > MAX_BODY {
                return Err(IdeError::new(
                    ErrorKind::Io,
                    format!("the server sent a message of {length} bytes, more than the limit of {MAX_BODY}"),
                ));
            }
            if pending.len() < 5 + length {
                break;
            }
            if pending[0] != 0 {
                return Err(IdeError::new(ErrorKind::Io, "the server sent a compressed message"));
            }
            pending.advance(5);
            let message = pending.split_to(length).freeze();
            size += length;
            if kept + length <= MAX_BODY {
                kept += length;
                messages.push(message);
            }
        }
    }
    let status = status.unwrap_or_else(|| GrpcStatus::new(UNKNOWN, "the response ended without a status"));
    Ok(Call {
        http_status,
        version,
        headers,
        messages,
        status,
        size,
        truncated: size > kept,
        ttfb_ms,
        total_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

/// `grpc.reflection.v1` (and `v1alpha`): the two requests and the answers used here.
#[derive(Clone, PartialEq, Message)]
struct ReflectionRequest {
    #[prost(string, optional, tag = "3")]
    file_by_filename: Option<String>,
    #[prost(string, optional, tag = "4")]
    file_containing_symbol: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
struct ReflectionResponse {
    #[prost(message, optional, tag = "4")]
    file_descriptor_response: Option<FileDescriptorResponse>,
    #[prost(message, optional, tag = "7")]
    error_response: Option<ReflectionError>,
}

#[derive(Clone, PartialEq, Message)]
struct FileDescriptorResponse {
    #[prost(bytes = "vec", repeated, tag = "1")]
    file_descriptor_proto: Vec<Vec<u8>>,
}

#[derive(Clone, PartialEq, Message)]
struct ReflectionError {
    #[prost(int32, tag = "1")]
    error_code: i32,
    #[prost(string, tag = "2")]
    error_message: String,
}

const REFLECTION_SERVICES: [&str; 2] =
    ["grpc.reflection.v1.ServerReflection", "grpc.reflection.v1alpha.ServerReflection"];

/// The descriptors of `service` and everything its file imports, asked of the
/// server's reflection service. `Err` is the status the server refused with.
async fn reflect(
    client: &reqwest::Client,
    target: &Target,
    metadata: &[(String, String)],
    cancel: &CancellationToken,
) -> IdeResult<Result<DescriptorPool, GrpcStatus>> {
    let mut pool = DescriptorPool::global();
    let mut files: HashMap<String, FileDescriptorProto> = HashMap::new();
    let mut asked = VecDeque::from([ReflectionRequest {
        file_by_filename: None,
        file_containing_symbol: Some(target.service.clone()),
    }]);
    let mut requested: HashSet<String> = HashSet::new();
    let mut version = 0;
    while let Some(request) = asked.pop_front() {
        let answer = loop {
            let url = target.url(REFLECTION_SERVICES[version], "ServerReflectionInfo")?;
            let answer = call(client, url, metadata, &[request.encode_to_vec()], cancel).await?;
            // Only the first request finds out which version the server speaks.
            if answer.status.code == UNIMPLEMENTED && version == 0 && files.is_empty() {
                version = 1;
                continue;
            }
            break answer;
        };
        if !answer.status.is_ok() {
            return Ok(Err(answer.status));
        }
        for message in &answer.messages {
            let response = ReflectionResponse::decode(message.as_ref())
                .map_err(|e| IdeError::new(ErrorKind::Io, format!("server reflection: {e}")))?;
            if let Some(error) = response.error_response {
                let code = u32::try_from(error.error_code).unwrap_or(UNKNOWN);
                return Ok(Err(GrpcStatus::new(code, error.error_message)));
            }
            for bytes in response.file_descriptor_response.map(|r| r.file_descriptor_proto).unwrap_or_default() {
                let file = FileDescriptorProto::decode(bytes.as_slice())
                    .map_err(|e| IdeError::new(ErrorKind::Io, format!("server reflection: {e}")))?;
                files.insert(file.name().to_owned(), file);
            }
        }
        // Servers differ in whether an answer includes the imports.
        let missing: Vec<String> = files
            .values()
            .flat_map(|f| f.dependency.iter())
            .filter(|d| !files.contains_key(*d) && pool.get_file_by_name(d).is_none())
            .cloned()
            .collect();
        // Each file is asked for once: a server may answer without it.
        for name in missing {
            if requested.insert(name.clone()) {
                asked.push_back(ReflectionRequest { file_by_filename: Some(name), file_containing_symbol: None });
            }
        }
    }
    let new: Vec<_> = files.into_values().filter(|f| pool.get_file_by_name(f.name()).is_none()).collect();
    pool.add_file_descriptor_protos(new)
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("server reflection: {e}")))?;
    Ok(Ok(pool))
}

/// The descriptors of `service` compiled from the `.proto` file under `root` that
/// declares it. Imports resolve against the file's folder and each folder above
/// it up to `root`.
fn local_pool(root: &Path, service: &str) -> Option<DescriptorPool> {
    let short = service.rsplit('.').next().unwrap_or(service);
    let declares = |text: &str| {
        text.match_indices("service").any(|(at, _)| {
            let rest = text[at + "service".len()..].trim_start();
            rest.strip_prefix(short).is_some_and(|after| !after.starts_with(|c: char| c.is_alphanumeric() || c == '_'))
        })
    };
    let candidates: Vec<PathBuf> = ignore::WalkBuilder::new(root)
        .build()
        .flatten()
        .map(ignore::DirEntry::into_path)
        .filter(|p| p.extension().is_some_and(|e| e == "proto"))
        .filter(|p| std::fs::read_to_string(p).is_ok_and(|text| declares(&text)))
        .collect();
    candidates.iter().find_map(|file| {
        let includes: Vec<&Path> = file.ancestors().skip(1).take_while(|dir| dir.starts_with(root)).collect();
        let set = protox::compile([file], includes).ok()?;
        let pool = DescriptorPool::from_file_descriptor_set(set).ok()?;
        pool.get_service_by_name(service).is_some().then_some(pool)
    })
}

/// The method `target` names, from reflection or the project's `.proto` files.
async fn method_of(
    client: &reqwest::Client,
    target: &Target,
    metadata: &[(String, String)],
    root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<MethodDescriptor> {
    let pool = match reflect(client, target, metadata, cancel).await? {
        Ok(pool) => pool,
        Err(refused) => {
            let (root, service) = (root.map(Path::to_owned), target.service.clone());
            let local = tokio::task::spawn_blocking(move || root.and_then(|root| local_pool(&root, &service)))
                .await
                .map_err(|e| IdeError::internal(format!("reading .proto files: {e}")))?;
            local.ok_or_else(|| {
                let why = if refused.message.is_empty() { refused.name } else { refused.message };
                IdeError::not_found(format!(
                    "no description of {}: server reflection failed ({why}) and no .proto file in the project declares it",
                    target.service
                ))
            })?
        }
    };
    let service = pool
        .get_service_by_name(&target.service)
        .ok_or_else(|| IdeError::not_found(format!("the server has no service {}", target.service)))?;
    service
        .methods()
        .find(|m| m.name() == target.method)
        .ok_or_else(|| IdeError::not_found(format!("{} has no method {}", target.service, target.method)))
}

/// Fails when `req` does not name a server and a method.
pub(crate) fn check_sendable(req: &PreparedRequest) -> IdeResult<()> {
    Target::parse(&req.url).map(drop)
}

/// Sends `req` and returns the answer as JSON: the message of a unary method,
/// an array of the messages of a server-streaming one. `root` is the project, for
/// its `.proto` files. The server's certificate goes unchecked without `verify_certificate`.
pub async fn execute(
    req: &PreparedRequest,
    root: Option<&Path>,
    verify_certificate: bool,
    cancel: &CancellationToken,
) -> IdeResult<HttpResponse> {
    let target = Target::parse(&req.url)?;
    let client = crate::client::shared_grpc(verify_certificate)?;
    let method = method_of(&client, &target, &req.headers, root, cancel).await?;
    if method.is_client_streaming() {
        return Err(IdeError::invalid(format!(
            "{} takes a stream of messages, which is not supported yet",
            target.method
        )));
    }
    let json = req.body.as_ref().map(crate::RequestBody::display).unwrap_or_default();
    let json = if json.trim().is_empty() { "{}" } else { json.trim() };
    let mut deserializer = serde_json::Deserializer::from_str(json);
    let message = DynamicMessage::deserialize(method.input(), &mut deserializer)
        .and_then(|m| deserializer.end().map(|()| m))
        .map_err(|e| IdeError::invalid(format!("the body is not a {}: {e}", method.input().full_name())))?;

    let url = target.url(&target.service, &target.method)?;
    let answer = call(&client, url, &req.headers, &[message.encode_to_vec()], cancel).await?;
    let options = SerializeOptions::new().skip_default_fields(false);
    let mut values = Vec::with_capacity(answer.messages.len());
    for bytes in &answer.messages {
        let message = DynamicMessage::decode(method.output(), bytes.as_ref()).map_err(|e| {
            IdeError::new(ErrorKind::Io, format!("the response is not a {}: {e}", method.output().full_name()))
        })?;
        let value = message
            .serialize_with_options(serde_json::value::Serializer, &options)
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("the response cannot be shown as JSON: {e}")))?;
        values.push(value);
    }
    let body =
        if method.is_server_streaming() { Some(serde_json::Value::Array(values)) } else { values.into_iter().next() };
    Ok(HttpResponse {
        status: answer.http_status.as_u16(),
        status_text: answer.http_status.canonical_reason().unwrap_or("").to_owned(),
        version: answer.version,
        headers: answer.headers,
        content_type: body.is_some().then(|| "application/json".to_owned()),
        redirects: Vec::new(),
        // A call that failed has no message; its status says why.
        body: Some(body.map(|b| serde_json::to_string_pretty(&b).unwrap_or_default()).unwrap_or_default()),
        size: answer.size as f64,
        size_at_least: false,
        truncated: answer.truncated,
        saved_to: None,
        raw_body_saved: false,
        stopped: false,
        ttfb_ms: answer.ttfb_ms,
        total_ms: answer.total_ms,
        grpc: Some(answer.status),
    })
}
