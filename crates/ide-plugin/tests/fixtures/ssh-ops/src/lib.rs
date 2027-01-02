use openidea_plugin::{
    Error, Invocation, Plugin, SshDownloadRequest, SshExecRequest, SshUploadRequest, register_plugin,
};

#[derive(Default)]
struct SshOpsFixture;

fn parse_arg(arg: Option<&str>) -> Result<serde_json::Value, Error> {
    let raw = arg.unwrap_or("{}");
    serde_json::from_str(raw).map_err(|e| Error::Invalid(e.to_string()))
}

fn str_field<'a>(v: &'a serde_json::Value, key: &str, default: &'a str) -> &'a str {
    v.get(key).and_then(|s| s.as_str()).unwrap_or(default)
}

impl Plugin for SshOpsFixture {
    fn run_command(&mut self, id: &str, inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        let project = inv.project().ok_or("no project")?;
        let args = parse_arg(arg)?;
        let host_id = str_field(&args, "hostId", "srv-1");
        match id {
            "list-hosts" => {
                let hosts = project.ssh_hosts()?;
                Ok(Some(serde_json::to_string(&hosts).map_err(|e| Error::Failed(e.to_string()))?))
            }
            "upload" => {
                let res = project.ssh_upload_file(&SshUploadRequest {
                    host_id: host_id.into(),
                    local_path: str_field(&args, "localPath", "artifact.txt").into(),
                    remote_path: str_field(&args, "remotePath", "/deploy/artifact.txt").into(),
                    preserve_mtime: args.get("preserveMtime").and_then(|b| b.as_bool()).unwrap_or(true),
                    timeout_ms: args.get("timeoutMs").and_then(|n| n.as_u64()).map(|n| n as u32),
                })?;
                Ok(Some(serde_json::to_string(&res).map_err(|e| Error::Failed(e.to_string()))?))
            }
            "download" => {
                let res = project.ssh_download_file(&SshDownloadRequest {
                    host_id: host_id.into(),
                    remote_path: str_field(&args, "remotePath", "/deploy/artifact.txt").into(),
                    local_path: str_field(&args, "localPath", "downloaded.txt").into(),
                    timeout_ms: args.get("timeoutMs").and_then(|n| n.as_u64()).map(|n| n as u32),
                })?;
                Ok(Some(serde_json::to_string(&res).map_err(|e| Error::Failed(e.to_string()))?))
            }
            "stat" => {
                let entry = project.ssh_stat(host_id, str_field(&args, "remotePath", "/deploy/artifact.txt"))?;
                Ok(Some(serde_json::to_string(&entry).map_err(|e| Error::Failed(e.to_string()))?))
            }
            "list-dir" => {
                let entries = project.ssh_list_dir(host_id, str_field(&args, "remotePath", "/deploy"))?;
                Ok(Some(serde_json::to_string(&entries).map_err(|e| Error::Failed(e.to_string()))?))
            }
            "mkdir" => {
                project.ssh_mkdir(host_id, str_field(&args, "remotePath", "/deploy/sub"))?;
                Ok(None)
            }
            "remove" => {
                project.ssh_remove(host_id, str_field(&args, "remotePath", "/deploy/artifact.txt"))?;
                Ok(None)
            }
            "exec" => {
                let res = project.ssh_exec(&SshExecRequest {
                    host_id: host_id.into(),
                    command: str_field(&args, "command", "echo hello").into(),
                    cwd: args.get("cwd").and_then(|s| s.as_str()).map(str::to_owned),
                    stdin: args.get("stdin").and_then(|s| s.as_str()).map(|s| s.as_bytes().to_vec()),
                    timeout_ms: args.get("timeoutMs").and_then(|n| n.as_u64()).map(|n| n as u32),
                    raw: args.get("raw").and_then(|b| b.as_bool()).unwrap_or(false),
                })?;
                Ok(Some(serde_json::to_string(&res).map_err(|e| Error::Failed(e.to_string()))?))
            }
            "open-terminal" => {
                let dir = args.get("directory").and_then(|s| s.as_str());
                project.ssh_open_terminal(host_id, dir)?;
                Ok(None)
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(SshOpsFixture);
