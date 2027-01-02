use super::*;
use std::time::Duration;
use tokio::io::{AsyncWriteExt, duplex};

#[tokio::test(start_paused = true)]
async fn a_slow_reader_can_receive_a_frame_that_outlasts_the_write_timeout() {
    use tokio::io::AsyncReadExt;

    const CHUNK: usize = 64 * 1024;
    let (mut client, server) = duplex(CHUNK);
    let (reader, writer) = tokio::io::split(server);
    let peer = Peer::connect_bounded(reader, writer, Arc::new(NoopHandler), Duration::from_secs(1));
    let payload = "x".repeat(8 * CHUNK);
    peer.notify("event", &payload).unwrap();

    let mut received = vec![0; payload.len()];
    for chunk in received.chunks_mut(CHUNK) {
        tokio::time::sleep(Duration::from_millis(200)).await;
        client.read_exact(chunk).await.unwrap();
    }
    let mut stream = BufReader::new(received.as_slice().chain(client));
    let body = framing::read_message(&mut stream).await.unwrap().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["params"], payload);
    peer.flush().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_blocked_writer_disconnects_even_while_input_is_open() {
    let (_client, server) = duplex(1);
    let (reader, writer) = tokio::io::split(server);
    let timeout = Duration::from_secs(1);
    let peer = Peer::connect_bounded(reader, writer, Arc::new(NoopHandler), timeout);
    let start = tokio::time::Instant::now();
    peer.notify("event", ()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), peer.closed()).await.unwrap();
    assert!(start.elapsed() >= timeout);
    assert!(peer.flush().await.is_err());
}

#[tokio::test]
async fn a_bounded_queue_has_write_room_until_half_full() {
    let (_client, server) = duplex(1);
    let (reader, writer) = tokio::io::split(server);
    let peer = Peer::connect_bounded(reader, writer, Arc::new(NoopHandler), Duration::from_secs(60));
    assert!(peer.has_write_room());
    for _ in 0..WRITE_SLOTS / 2 {
        peer.notify("event", ()).unwrap();
    }
    assert!(!peer.has_write_room());
    peer.kill();
    assert!(peer.has_write_room());

    let (_client, server) = duplex(1);
    let (reader, writer) = tokio::io::split(server);
    let unbounded = Peer::connect(reader, writer, Arc::new(NoopHandler));
    for _ in 0..WRITE_SLOTS {
        unbounded.notify("event", ()).unwrap();
    }
    assert!(unbounded.has_write_room());
}

#[tokio::test]
async fn a_full_queue_disconnects_without_blocking_the_event_producer() {
    let (_client, server) = duplex(1);
    let (reader, writer) = tokio::io::split(server);
    let peer = Peer::connect_bounded(reader, writer, Arc::new(NoopHandler), Duration::from_secs(60));
    for _ in 0..WRITE_SLOTS {
        peer.notify("event", ()).unwrap();
    }
    assert!(matches!(peer.notify("event", ()), Err(RpcError::Closed)));
    tokio::time::timeout(Duration::from_secs(2), peer.closed()).await.unwrap();
}

/// The order in which a bounded peer writes what is queued while a large reply is on the wire.
mod reply_order {
    use super::*;
    use tokio::io::{DuplexStream, ReadHalf, WriteHalf};

    const LARGE: usize = 4 * SMALL_REPLY;

    /// Replies with a string of `params` bytes, and reports each reply once it is queued.
    struct Sized(tokio::sync::mpsc::UnboundedSender<()>);

    impl Handler for Sized {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, _: &str, params: Value) -> Result<Value, (i64, String)> {
            Ok("x".repeat(params.as_u64().unwrap() as usize).into())
        }
        fn after_response(&self, _: &str) {
            let _ = self.0.send(());
        }
    }

    async fn poll_once<F: Future>(future: std::pin::Pin<&mut F>) -> std::task::Poll<F::Output> {
        let mut future = Some(future);
        std::future::poll_fn(|cx| std::task::Poll::Ready(future.take().unwrap().poll(cx))).await
    }

    struct Link {
        peer: Peer,
        reader: BufReader<ReadHalf<DuplexStream>>,
        writer: WriteHalf<DuplexStream>,
        queued: tokio::sync::mpsc::UnboundedReceiver<()>,
        next_id: u64,
    }

    impl Link {
        /// A link whose first reply (id 1) is large and has started, so what follows is queued.
        async fn busy(bounded: bool) -> Self {
            use tokio::io::AsyncBufReadExt;

            let (local, remote) = duplex(1024);
            let (r, w) = tokio::io::split(local);
            let (tx, queued) = tokio::sync::mpsc::unbounded_channel();
            let peer = match bounded {
                true => Peer::connect_bounded(r, w, Arc::new(Sized(tx)), Duration::from_secs(60)),
                false => Peer::connect(r, w, Arc::new(Sized(tx))),
            };
            let (r, writer) = tokio::io::split(remote);
            let mut link = Self { peer, reader: BufReader::new(r), writer, queued, next_id: 1 };
            link.reply(LARGE).await;
            link.reader.fill_buf().await.unwrap();
            link
        }

        /// Has the peer queue a reply of about `len` bytes, under the next id.
        async fn reply(&mut self, len: usize) {
            let request = json!({ "jsonrpc": "2.0", "id": self.next_id, "method": "get", "params": len });
            self.next_id += 1;
            framing::write_message(&mut self.writer, request.to_string().as_bytes()).await.unwrap();
            self.queued.recv().await.unwrap();
        }

        /// The next `n` messages on the wire: a reply's id, or the method of anything else.
        async fn read(&mut self, n: usize) -> Vec<String> {
            let mut out = Vec::new();
            for _ in 0..n {
                let body = framing::read_message(&mut self.reader).await.unwrap().unwrap();
                let message: Value = serde_json::from_slice(&body).unwrap();
                out.push(message["method"].as_str().map_or_else(|| message["id"].to_string(), str::to_owned));
            }
            out
        }
    }

    #[tokio::test]
    async fn a_small_reply_does_not_wait_for_large_ones_that_have_not_started() {
        let mut link = Link::busy(true).await;
        for len in [LARGE, LARGE, 1, 2] {
            link.reply(len).await;
        }
        assert_eq!(link.read(5).await, ["1", "4", "5", "2", "3"]);
    }

    #[tokio::test]
    async fn replies_and_notifications_keep_their_order() {
        let mut link = Link::busy(true).await;
        link.reply(LARGE).await;
        link.peer.notify("a", ()).unwrap();
        link.reply(LARGE).await;
        link.reply(1).await;
        link.peer.notify("b", ()).unwrap();
        link.peer.notify("c", ()).unwrap();
        link.reply(1).await;
        assert_eq!(link.read(8).await, ["1", "2", "a", "4", "3", "b", "c", "5"]);
    }

    #[tokio::test]
    async fn replies_do_not_pass_requests_and_cancellations() {
        let mut link = Link::busy(true).await;
        link.reply(LARGE).await;
        {
            let request = link.peer.request::<_, Value>("ask", (), None);
            tokio::pin!(request);
            assert!(poll_once(request.as_mut()).await.is_pending());
        }
        link.reply(1).await;
        assert_eq!(link.read(5).await, ["1", "2", "ask", "$/cancelRequest", "3"]);
    }

    #[tokio::test]
    async fn flush_waits_for_the_large_reply_a_small_one_passed() {
        let mut link = Link::busy(true).await;
        link.reply(LARGE).await;
        link.reply(1).await;
        let peer = link.peer.clone();
        let flush = peer.flush();
        tokio::pin!(flush);
        assert!(poll_once(flush.as_mut()).await.is_pending());
        link.reply(1).await;
        assert_eq!(link.read(2).await, ["1", "3"]);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(poll_once(flush.as_mut()).await.is_pending());
        assert_eq!(link.read(1).await, ["2"]);
        flush.await.unwrap();
        assert_eq!(link.read(1).await, ["4"]);
    }

    #[tokio::test]
    async fn small_replies_do_not_starve_a_large_one() {
        let mut link = Link::busy(true).await;
        link.reply(LARGE).await;
        let small = SMALL_REPLY / 2;
        let passing = MAX_OVERTAKEN.div_ceil(small);
        for _ in 0..passing + 5 {
            link.reply(small).await;
        }
        let order = link.read(passing + 7).await;
        let large = order.iter().position(|id| id == "2").unwrap();
        assert!((2..=passing + 1).contains(&large), "the large reply was written at {large}");
    }

    #[tokio::test]
    async fn replies_waiting_for_a_blocked_client_still_use_up_the_queue() {
        let mut link = Link::busy(true).await;
        let used = WRITE_SLOTS - link.peer.inner.write_slots.as_ref().unwrap().available_permits();
        for _ in 0..3 {
            link.reply(1).await;
        }
        // Reading the first reply makes the writer take the others off the channel.
        link.reply(LARGE).await;
        link.reply(LARGE).await;
        assert_eq!(link.read(1).await, ["1"]);
        tokio::time::sleep(Duration::from_millis(50)).await;
        let slots = link.peer.inner.write_slots.clone().unwrap();
        assert_eq!(WRITE_SLOTS - slots.available_permits(), 2 * used);
        for _ in 0..WRITE_SLOTS - 2 * used {
            link.peer.notify("event", ()).unwrap();
        }
        assert!(matches!(link.peer.notify("event", ()), Err(RpcError::Closed)));
        tokio::time::timeout(Duration::from_secs(2), link.peer.closed()).await.unwrap();
    }

    #[tokio::test]
    async fn other_peers_write_replies_in_the_order_they_were_queued() {
        let mut link = Link::busy(false).await;
        for len in [LARGE, 1, LARGE, 1] {
            link.reply(len).await;
        }
        assert_eq!(link.read(5).await, ["1", "2", "3", "4", "5"]);
    }
}

mod framing_tests {
    use super::framing::*;
    use tokio::io::BufReader;

    async fn read_all(input: &[u8]) -> std::io::Result<Vec<Vec<u8>>> {
        let mut reader = BufReader::new(input);
        let mut out = Vec::new();
        while let Some(msg) = read_message(&mut reader).await? {
            out.push(msg);
        }
        Ok(out)
    }

    #[tokio::test]
    async fn parses_multiple_messages_and_ignores_extra_headers() {
        let input = b"Content-Length: 2\r\n\r\n{}content-length:  7\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n[1,2,3]";
        let msgs = read_all(input).await.unwrap();
        assert_eq!(msgs, vec![b"{}".to_vec(), b"[1,2,3]".to_vec()]);
    }

    #[tokio::test]
    async fn accepts_bare_newlines_and_leading_blank_lines() {
        let msgs = read_all(b"\r\n\nCONTENT-LENGTH: 4\n\nnull").await.unwrap();
        assert_eq!(msgs, vec![b"null".to_vec()]);
    }

    #[tokio::test]
    async fn clean_eof_is_none() {
        assert!(read_all(b"").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn rejects_bad_input() {
        assert!(read_all(b"Content-Length: 10\r\n\r\n{}").await.is_err(), "truncated body");
        assert!(read_all(b"Content-Length: 2\r\n").await.is_err(), "truncated header");
        assert!(read_all(b"Content-Type: x\r\n\r\n{}").await.is_err(), "missing length");
        assert!(read_all(b"Content-Length: abc\r\n\r\n").await.is_err(), "bad length");
        assert!(read_all(b"Content-Length: 99999999999\r\n\r\n").await.is_err(), "absurd length");
        let long = format!("X-Junk: {}\r\n", "a".repeat(20_000));
        assert!(read_all(long.as_bytes()).await.is_err(), "header too long");
    }

    async fn read_with_noise(input: &[u8]) -> (std::io::Result<Vec<Vec<u8>>>, Vec<String>) {
        let mut reader = BufReader::new(input);
        let mut noise = Vec::new();
        let mut out = Vec::new();
        let result = loop {
            match read_message_or_noise(&mut reader, &mut |l| noise.push(crate::output::decode(l))).await {
                Ok(Some(msg)) => out.push(msg),
                Ok(None) => break Ok(out),
                Err(e) => break Err(e),
            }
        };
        (result, noise)
    }

    #[tokio::test]
    async fn output_between_messages_is_reported_and_skipped() {
        let input = b"OpenJDK 64-Bit Server VM warning: Sharing is only supported\r\n\xc7\xeb\xb0\xb4 \xff\n\
            Content-Length: 2\r\n\r\n{}Picked up JAVA_TOOL_OPTIONS: -Dx\nContent-Length: 4\r\n\r\nnull";
        let (msgs, noise) = read_with_noise(input).await;
        assert_eq!(msgs.unwrap(), vec![b"{}".to_vec(), b"null".to_vec()]);
        assert_eq!(noise.len(), 3, "{noise:?}");
        assert_eq!(noise[0], "OpenJDK 64-Bit Server VM warning: Sharing is only supported");
        assert_eq!(noise[2], "Picked up JAVA_TOOL_OPTIONS: -Dx");
    }

    #[tokio::test]
    async fn utf16_output_of_wsl_exe_before_a_message_does_not_swallow_it() {
        // `wsl.exe` reports its own errors as UTF-16LE with a BOM; the real server only starts
        // after it, so the first message must still be read whole.
        let notice = "The Windows Subsystem for Linux instance has terminated.";
        let mut input: Vec<u8> = [0xff, 0xfe].into();
        input.extend(format!("{notice}\r\n").encode_utf16().flat_map(u16::to_le_bytes));
        input.extend(b"Content-Length: 2\r\n\r\n{}");
        let (msgs, noise) = read_with_noise(&input).await;
        assert_eq!(msgs.unwrap(), vec![b"{}".to_vec()]);
        // The text is kept for the error shown to the user, whatever the BOM decodes to.
        let ascii: String = noise.concat().chars().filter(char::is_ascii).filter(|c| *c != '\0').collect();
        assert_eq!(ascii.trim(), notice);
    }

    #[tokio::test]
    async fn unterminated_output_then_eof_is_reported() {
        // `pause` prints its prompt without a newline and the process is gone.
        let (msgs, noise) = read_with_noise(b"Press any key to continue . . . ").await;
        assert!(msgs.unwrap().is_empty());
        assert_eq!(noise, ["Press any key to continue . . . "]);
    }

    #[tokio::test]
    async fn garbage_inside_a_header_is_still_an_error() {
        let (msgs, _) = read_with_noise(b"Content-Length: 2\r\nnot a header\r\n\r\n{}").await;
        let e = msgs.unwrap_err();
        assert!(e.to_string().contains("not a header"), "{e}");
    }

    #[tokio::test]
    async fn long_noise_line_before_the_first_message_is_skipped() {
        let mut input = "x".repeat(20_000).into_bytes();
        input.push(b'\n');
        input.extend(b"Content-Length: 2\r\n\r\n{}");
        let (msgs, noise) = read_with_noise(&input).await;
        assert_eq!(msgs.unwrap(), vec![b"{}".to_vec()]);
        assert_eq!(noise.len(), 1);
        assert_eq!(noise[0].len(), 8 * 1024);
        assert!(noise[0].chars().all(|c| c == 'x'));
    }

    #[tokio::test]
    async fn handles_partial_reads() {
        let (mut client, server) = tokio::io::duplex(4);
        let writer = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            for chunk in [&b"Conte"[..], b"nt-Len", b"gth: 5\r", b"\n\r\nhel", b"lo"] {
                client.write_all(chunk).await.unwrap();
                tokio::task::yield_now().await;
            }
        });
        let mut reader = BufReader::new(server);
        assert_eq!(read_message(&mut reader).await.unwrap().unwrap(), b"hello");
        writer.await.unwrap();
        assert!(read_message(&mut reader).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn write_then_read_round_trips() {
        let mut buf = Vec::new();
        write_message(&mut buf, "{\"a\":\"é\"}".as_bytes()).await.unwrap();
        assert!(buf.starts_with(b"Content-Length: 10\r\n\r\n"));
        assert_eq!(read_all(&buf).await.unwrap(), vec!["{\"a\":\"é\"}".as_bytes().to_vec()]);
    }
}

/// Records notifications and answers `echo` / `fail` / `slow` requests.
#[derive(Default)]
struct Recorder {
    notifications: Mutex<Vec<(String, Value)>>,
}

impl Handler for Recorder {
    fn on_notification(&self, method: &str, params: Value) {
        self.notifications.lock().push((method.to_owned(), params));
    }
    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        match method {
            "echo" => Ok(params),
            "slow" => {
                std::thread::sleep(Duration::from_millis(200));
                Ok(json!("slow-done"))
            }
            _ => Err((codes::METHOD_NOT_FOUND, method.to_owned())),
        }
    }
}

fn pair(a: Arc<dyn Handler>, b: Arc<dyn Handler>) -> (Peer, Peer) {
    let (a_io, b_io) = duplex(64 * 1024);
    let (ar, aw) = tokio::io::split(a_io);
    let (br, bw) = tokio::io::split(b_io);
    (Peer::connect(ar, aw, a), Peer::connect(br, bw, b))
}

async fn eventually(mut f: impl FnMut() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("condition not reached");
}

#[tokio::test(flavor = "multi_thread")]
async fn request_response_and_errors() {
    let (client, _server) = pair(Arc::new(NoopHandler), Arc::new(Recorder::default()));
    let v: Value = client.request("echo", json!({"x": 1}), None).await.unwrap();
    assert_eq!(v, json!({"x": 1}));
    let err = client.request::<_, Value>("nope", (), None).await.unwrap_err();
    assert!(matches!(err, RpcError::Server { code: codes::METHOD_NOT_FOUND, .. }), "{err:?}");
    // Result type mismatch is a protocol error.
    let err = client.request::<_, u32>("echo", "str", None).await.unwrap_err();
    assert!(matches!(err, RpcError::Protocol(_)));
}

#[tokio::test]
async fn line_framing_round_trips_and_skips_blank_lines() {
    let mut buf = Vec::new();
    framing::write_line_message(&mut buf, br#"{"a":1}"#).await.unwrap();
    buf.extend_from_slice(b"\r\n\n{\"b\":2}\r\n");
    let mut reader = tokio::io::BufReader::new(&buf[..]);
    assert_eq!(framing::read_line_message(&mut reader).await.unwrap().unwrap(), br#"{"a":1}"#);
    assert_eq!(framing::read_line_message(&mut reader).await.unwrap().unwrap(), br#"{"b":2}"#);
    assert!(framing::read_line_message(&mut reader).await.unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn line_framed_peers_talk() {
    let (a_io, b_io) = duplex(64 * 1024);
    let (ar, aw) = tokio::io::split(a_io);
    let (br, bw) = tokio::io::split(b_io);
    let client = Peer::connect_framed(ar, aw, Arc::new(NoopHandler), Framing::Lines);
    let _server = Peer::connect_framed(br, bw, Arc::new(Recorder::default()), Framing::Lines);
    let v: Value = client.request("echo", json!({"x": "line\nbreak"}), None).await.unwrap();
    assert_eq!(v, json!({"x": "line\nbreak"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn notifications_arrive_in_order() {
    let rec = Arc::new(Recorder::default());
    let (client, _server) = pair(Arc::new(NoopHandler), rec.clone());
    for i in 0..50 {
        client.notify("tick", json!(i)).unwrap();
    }
    client.notify("bare", ()).unwrap();
    eventually(|| rec.notifications.lock().len() == 51).await;
    let got = rec.notifications.lock();
    for (i, (m, p)) in got.iter().take(50).enumerate() {
        assert_eq!(m, "tick");
        assert_eq!(p, &json!(i));
    }
    assert_eq!(got[50], ("bare".to_owned(), Value::Null));
}

/// A raw scripted server: reads frames, answers out of order, sends string ids.
#[tokio::test(flavor = "multi_thread")]
async fn out_of_order_responses_and_string_ids() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (cr, cw) = tokio::io::split(client_io);
    let client = Peer::connect(cr, cw, Arc::new(NoopHandler));
    let (sr, mut sw) = tokio::io::split(server_io);
    let server = tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(sr);
        let mut ids = Vec::new();
        for _ in 0..3 {
            let body = framing::read_message(&mut reader).await.unwrap().unwrap();
            let v: Value = serde_json::from_slice(&body).unwrap();
            ids.push((v["id"].clone(), v["params"].clone()));
        }
        for (id, params) in ids.into_iter().rev() {
            // Answer the second request with a stringified id.
            let id = if params == json!(2) { json!(id.as_i64().unwrap().to_string()) } else { id };
            let msg = json!({"jsonrpc": "2.0", "id": id, "result": params});
            framing::write_message(&mut sw, msg.to_string().as_bytes()).await.unwrap();
        }
        sw
    });
    let (a, b, c) = tokio::join!(
        client.request::<_, i32>("m", 1, None),
        client.request::<_, i32>("m", 2, None),
        client.request::<_, i32>("m", 3, None),
    );
    assert_eq!((a.unwrap(), b.unwrap(), c.unwrap()), (1, 2, 3));
    let _keep = server.await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn server_to_client_request() {
    struct Client;
    impl Handler for Client {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            match method {
                "workspace/configuration" => Ok(json!([params["items"][0]["section"]])),
                _ => Err((codes::METHOD_NOT_FOUND, "no".into())),
            }
        }
    }
    let (_client, server) = pair(Arc::new(Client), Arc::new(NoopHandler));
    let v: Value =
        server.request("workspace/configuration", json!({"items": [{"section": "rust"}]}), None).await.unwrap();
    assert_eq!(v, json!(["rust"]));
    let err = server.request::<_, Value>("other", (), None).await.unwrap_err();
    assert!(matches!(err, RpcError::Server { code: codes::METHOD_NOT_FOUND, .. }));
}

#[tokio::test(flavor = "multi_thread")]
async fn after_response_messages_follow_the_response() {
    #[derive(Default)]
    struct Client(std::sync::OnceLock<Peer>);
    impl Handler for Client {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
            Ok(json!("answer"))
        }
        fn after_response(&self, method: &str) {
            self.0.get().unwrap().notify("after", method).unwrap();
        }
    }
    let client = Arc::new(Client::default());
    let (client_io, server_io) = duplex(64 * 1024);
    let (cr, cw) = tokio::io::split(client_io);
    assert!(client.0.set(Peer::connect(cr, cw, client.clone())).is_ok());
    let (sr, mut sw) = tokio::io::split(server_io);
    let request = br#"{"jsonrpc":"2.0","id":1,"method":"workspace/configuration","params":{}}"#;
    framing::write_message(&mut sw, request).await.unwrap();
    let mut reader = tokio::io::BufReader::new(sr);
    let mut next = async || -> Value {
        serde_json::from_slice(&framing::read_message(&mut reader).await.unwrap().unwrap()).unwrap()
    };
    assert_eq!(next().await, json!({ "jsonrpc": "2.0", "id": 1, "result": "answer" }));
    assert_eq!(next().await, json!({ "jsonrpc": "2.0", "method": "after", "params": "workspace/configuration" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_start_after_the_notifications_before_them() {
    // `seen` answers with the notifications handled so far; handling one is slow.
    struct Server(Recorder);
    impl Handler for Server {
        fn on_notification(&self, method: &str, params: Value) {
            std::thread::sleep(Duration::from_millis(20));
            self.0.on_notification(method, params)
        }
        fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
            Ok(json!(self.0.notifications.lock().len()))
        }
    }
    let (client, _server) = pair(Arc::new(NoopHandler), Arc::new(Server(Recorder::default())));
    for n in 1..=5 {
        client.notify("open", n).unwrap();
        let seen: usize = client.request("seen", (), None).await.unwrap();
        assert_eq!(seen, n);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn slow_handler_does_not_block_responses() {
    // The client handles a slow server→client request while its own request completes.
    let (client, server) = pair(Arc::new(Recorder::default()), Arc::new(Recorder::default()));
    let slow = tokio::spawn({
        let server = server.clone();
        async move { server.request::<_, Value>("slow", (), None).await }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    let started = std::time::Instant::now();
    let v: Value = client.request("echo", 5, None).await.unwrap();
    assert_eq!(v, json!(5));
    assert!(started.elapsed() < Duration::from_millis(150));
    assert_eq!(slow.await.unwrap().unwrap(), json!("slow-done"));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancellation_sends_cancel_request() {
    // A server that never answers "hang" and records `$/cancelRequest`.
    struct Hang(Arc<Recorder>);
    impl Handler for Hang {
        fn on_notification(&self, method: &str, params: Value) {
            self.0.on_notification(method, params)
        }
        fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
            std::thread::sleep(Duration::from_secs(2));
            Ok(Value::Null)
        }
    }
    let rec = Arc::new(Recorder::default());
    let (client, _server) = pair(Arc::new(NoopHandler), Arc::new(Hang(rec.clone())));

    let token = CancellationToken::new();
    let fut = client.request::<_, Value>("hang", (), Some(token.clone()));
    let canceller = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        token.cancel();
    });
    assert!(matches!(fut.await, Err(RpcError::Cancelled)));
    canceller.await.unwrap();
    eventually(|| rec.notifications.lock().iter().any(|(m, p)| m == "$/cancelRequest" && p["id"] == json!(1))).await;

    // Dropping the future (e.g. a timeout) also cancels.
    let r = tokio::time::timeout(Duration::from_millis(30), client.request::<_, Value>("hang", (), None)).await;
    assert!(r.is_err());
    eventually(|| rec.notifications.lock().iter().any(|(m, p)| m == "$/cancelRequest" && p["id"] == json!(2))).await;
    assert!(client.inner.pending.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn server_cancelled_error_maps_to_cancelled() {
    let (client_io, server_io) = duplex(4096);
    let (cr, cw) = tokio::io::split(client_io);
    let client = Peer::connect(cr, cw, Arc::new(NoopHandler));
    let (sr, mut sw) = tokio::io::split(server_io);
    tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(sr);
        let body = framing::read_message(&mut reader).await.unwrap().unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        let msg = json!({"jsonrpc": "2.0", "id": v["id"], "error": {"code": -32800, "message": "cancelled"}});
        framing::write_message(&mut sw, msg.to_string().as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
    });
    assert!(matches!(client.request::<_, Value>("x", (), None).await, Err(RpcError::Cancelled)));
}

#[tokio::test(flavor = "multi_thread")]
async fn closed_fails_pending_and_resolves() {
    let (client_io, server_io) = duplex(4096);
    let (cr, cw) = tokio::io::split(client_io);
    let client = Peer::connect(cr, cw, Arc::new(NoopHandler));
    let pending = tokio::spawn({
        let client = client.clone();
        async move { client.request::<_, Value>("x", (), None).await }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    drop(server_io);
    assert!(matches!(pending.await.unwrap(), Err(RpcError::Closed)));
    assert_eq!(tokio::time::timeout(Duration::from_secs(1), client.closed()).await.unwrap(), None);
    assert!(client.is_closed());
    assert!(matches!(client.notify("x", ()), Err(RpcError::Closed)));
    assert!(matches!(client.request::<_, Value>("x", (), None).await, Err(RpcError::Closed)));
}

#[tokio::test(flavor = "multi_thread")]
async fn kill_closes_both_sides() {
    let (client, server) = pair(Arc::new(NoopHandler), Arc::new(Recorder::default()));
    server.kill();
    tokio::time::timeout(Duration::from_secs(1), client.closed()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), server.closed()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn garbage_message_is_skipped() {
    let (client_io, server_io) = duplex(4096);
    let (cr, cw) = tokio::io::split(client_io);
    let client = Peer::connect(cr, cw, Arc::new(NoopHandler));
    let (sr, mut sw) = tokio::io::split(server_io);
    tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(sr);
        let body = framing::read_message(&mut reader).await.unwrap().unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        framing::write_message(&mut sw, b"not json").await.unwrap();
        framing::write_message(&mut sw, json!({"jsonrpc":"2.0","id":v["id"],"result":7}).to_string().as_bytes())
            .await
            .unwrap();
        sw.flush().await.unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
    });
    assert_eq!(client.request::<_, i32>("x", (), None).await.unwrap(), 7);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn spawn_process_reports_exit_code_and_stderr() {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = lines.clone();
    let peer = Peer::spawn(
        "sh",
        &["-c".into(), "echo oops >&2; exit 3".into()],
        &std::env::temp_dir(),
        &[],
        Arc::new(NoopHandler),
        Box::new(move |l| sink.lock().push(l)),
    )
    .unwrap();
    assert!(peer.pid().is_some());
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), peer.closed()).await.unwrap(), Some(3));
    eventually(|| lines.lock().iter().any(|l| l == "oops")).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn kill_terminates_process() {
    let peer =
        Peer::spawn("sleep", &["30".into()], &std::env::temp_dir(), &[], Arc::new(NoopHandler), Box::new(|_| {}))
            .unwrap();
    peer.kill();
    tokio::time::timeout(Duration::from_secs(5), peer.closed()).await.unwrap();
}

/// Enough payload to fill a stdio pipe so a server that is not reading blocks the writer.
#[cfg(unix)]
fn fill_stdin(peer: &Peer) {
    let payload = "x".repeat(64 * 1024);
    for _ in 0..64 {
        if peer.notify("fill", &payload).is_err() {
            break;
        }
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_spawned_server_that_stops_reading_stdin_is_killed_when_writes_stall() {
    let timeout = Duration::from_secs(1);
    let peer = Peer::spawn_with_write_timeout(
        "sleep",
        &["30".into()],
        &std::env::temp_dir(),
        &[],
        Arc::new(NoopHandler),
        Box::new(|_| {}),
        timeout,
    )
    .unwrap();
    let pid = peer.pid().unwrap().to_string();
    let start = std::time::Instant::now();
    fill_stdin(&peer);
    tokio::time::timeout(Duration::from_secs(5), peer.closed()).await.expect("write stall ends the process");
    assert!(start.elapsed() >= timeout);
    assert!(peer.stopped_reading());
    peer.exited().await;
    let alive = std::process::Command::new("kill").args(["-0", &pid]).status().unwrap().success();
    assert!(!alive, "the hung process is killed");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_spawned_server_that_reads_slowly_is_left_alone() {
    let timeout = Duration::from_secs(1);
    let peer = Peer::spawn_with_write_timeout(
        "python3",
        &[
            "-c".into(),
            "import os, time\nwhile True:\n    data = os.read(0, 4096)\n    if not data:\n        break\n    time.sleep(0.15)\n"
                .into(),
        ],
        &std::env::temp_dir(),
        &[],
        Arc::new(NoopHandler),
        Box::new(|_| {}),
        timeout,
    )
    .unwrap();
    let payload = "x".repeat(256 * 1024);
    peer.notify("fill", &payload).unwrap();
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(!peer.is_closed(), "progressing writes must not trip the timeout");
    assert!(!peer.stopped_reading());
    peer.kill();
    tokio::time::timeout(Duration::from_secs(5), peer.closed()).await.unwrap();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_spawned_server_with_a_write_timeout_keeps_an_unbounded_queue() {
    let peer = Peer::spawn_with_write_timeout(
        "sh",
        &["-c".into(), "cat > /dev/null".into()],
        &std::env::temp_dir(),
        &[],
        Arc::new(NoopHandler),
        Box::new(|_| {}),
        Duration::from_secs(5),
    )
    .unwrap();
    for _ in 0..WRITE_SLOTS + 8 {
        peer.notify("event", ()).unwrap();
    }
    peer.flush().await.unwrap();
    assert!(!peer.is_closed());
    assert!(peer.has_write_room());
    peer.kill();
}

/// A server that only exits once its input ends must not have to be killed.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn close_input_lets_a_server_waiting_for_end_of_input_exit() {
    let peer = Peer::spawn(
        "sh",
        &["-c".into(), "cat > /dev/null; exit 7".into()],
        &std::env::temp_dir(),
        &[],
        Arc::new(NoopHandler),
        Box::new(|_| {}),
    )
    .unwrap();
    assert!(tokio::time::timeout(Duration::from_millis(200), peer.closed()).await.is_err(), "waits for its input");
    peer.close_input();
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), peer.closed()).await.unwrap(), Some(7));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn exited_resolves_once_the_killed_process_is_reaped() {
    let peer =
        Peer::spawn("sleep", &["30".into()], &std::env::temp_dir(), &[], Arc::new(NoopHandler), Box::new(|_| {}))
            .unwrap();
    let pid = peer.pid().unwrap().to_string();
    let exited = tokio::time::timeout(Duration::from_millis(200), peer.exited()).await;
    assert!(exited.is_err(), "running until killed");
    peer.kill();
    tokio::time::timeout(Duration::from_secs(5), peer.exited()).await.unwrap();
    let alive = std::process::Command::new("kill").args(["-0", &pid]).status().unwrap().success();
    assert!(!alive, "reaped, not even a zombie");
}

#[tokio::test(flavor = "multi_thread")]
async fn exited_resolves_at_once_without_a_process() {
    let (client, _server) = pair(Arc::new(NoopHandler), Arc::new(Recorder::default()));
    tokio::time::timeout(Duration::from_secs(1), client.exited()).await.unwrap();
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn exited_waits_for_a_windows_descendant_to_release_its_file() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(
        tmp.path().join("hold.ps1"),
        "$f=[IO.File]::Open('locked.txt','Create','ReadWrite','None'); [IO.File]::WriteAllText('ready.txt','ready'); Start-Sleep 30",
    )
    .unwrap();
    let peer = Peer::spawn(
        "cmd",
        &[
            "/D".into(),
            "/C".into(),
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File hold.ps1".into(),
        ],
        tmp.path(),
        &[],
        Arc::new(NoopHandler),
        Box::new(|_| {}),
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !tmp.path().join("ready.txt").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let open = || std::fs::OpenOptions::new().read(true).share_mode(0).open(tmp.path().join("locked.txt"));
    assert_eq!(open().unwrap_err().raw_os_error(), Some(32));
    assert!(tokio::time::timeout(Duration::from_millis(200), peer.exited()).await.is_err());
    peer.kill();
    tokio::time::timeout(Duration::from_secs(5), peer.exited()).await.unwrap();
    drop(open().expect("exited must wait for the descendant's file handle to close"));
}

/// A launcher that prints in the system code page and exits before speaking the
/// protocol: `jdtls.bat` on a Chinese Windows when its Python step fails, then
/// `pause` prints `请按任意键继续. . .` in GBK on stdout.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn output_before_the_handshake_is_reported_not_dropped() {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = lines.clone();
    let script = r"printf 'python: not found\n' >&2; printf '\307\353\260\264\310\316\322\342\274\374\274\314\320\370. . .\r\n'; exit 1";
    let peer = Peer::spawn(
        "sh",
        &["-c".into(), script.into()],
        &std::env::temp_dir(),
        &[],
        Arc::new(NoopHandler),
        Box::new(move |l| sink.lock().push(l)),
    )
    .unwrap();
    let init = peer.request::<_, Value>("initialize", json!({}), None).await;
    assert!(matches!(init, Err(RpcError::Closed)), "{init:?}");
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), peer.closed()).await.unwrap(), Some(1));
    // Everything the process wrote is in by the time the close is reported.
    let lines = lines.lock().clone();
    assert!(lines.iter().any(|l| l == "python: not found"), "{lines:?}");
    assert!(lines.iter().any(|l| l.ends_with(". . .") && l.len() > 6), "{lines:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn incoming_messages_are_normalized_before_dispatch() {
    struct Server;
    impl Handler for Server {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, _: &str, params: Value) -> Result<Value, (i64, String)> {
            Ok(params)
        }
    }
    struct Client;
    impl Handler for Client {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
            Err((codes::METHOD_NOT_FOUND, "no".into()))
        }
        fn normalize_incoming(&self, message: &mut Value) {
            if let Some(result) = message.get_mut("result") {
                *result = json!("normalized");
            }
        }
    }
    let (client, _server) = pair(Arc::new(Client), Arc::new(Server));
    let v: Value = client.request("echo", "raw", None).await.unwrap();
    assert_eq!(v, json!("normalized"));
}

#[tokio::test(flavor = "multi_thread")]
async fn connect_framed_with_pid_exposes_live_pid_without_blocking_exited() {
    let (a_io, b_io) = duplex(64 * 1024);
    let (ar, aw) = tokio::io::split(a_io);
    let (br, bw) = tokio::io::split(b_io);
    let pid = Arc::new(AtomicU32::new(0));
    let client = Peer::connect_framed_with_pid(ar, aw, Arc::new(NoopHandler), Framing::Lines, pid.clone());
    let _server = Peer::connect_framed(br, bw, Arc::new(Recorder::default()), Framing::Lines);
    assert_eq!(client.pid(), None);
    pid.store(4242, Ordering::Release);
    assert_eq!(client.pid(), Some(4242));
    // Non-supervised peers resolve `exited()` immediately even while a shared PID is set.
    tokio::time::timeout(Duration::from_millis(100), client.exited()).await.unwrap();
    pid.store(0, Ordering::Release);
    assert_eq!(client.pid(), None);
}

/// What each call puts on the wire, read back byte by byte on the other side.
mod wire {
    use super::super::*;
    use serde::Serializer;
    use std::collections::BTreeMap;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWrite, BufReader, DuplexStream, ReadHalf, WriteHalf, duplex};

    const FRAMINGS: [Framing; 2] = [Framing::ContentLength, Framing::Lines];

    struct Remote {
        framing: Framing,
        reader: BufReader<ReadHalf<DuplexStream>>,
        writer: WriteHalf<DuplexStream>,
    }

    impl Remote {
        /// The next message, parsed.
        async fn next(&mut self) -> Value {
            serde_json::from_slice(&self.next_body().await).unwrap()
        }

        /// The next message's bytes, with its framing checked: the header states the body's exact
        /// length, and a line holds one whole message.
        async fn next_body(&mut self) -> Vec<u8> {
            let mut line = Vec::new();
            self.reader.read_until(b'\n', &mut line).await.unwrap();
            match self.framing {
                Framing::ContentLength => {
                    let header = std::str::from_utf8(&line).unwrap();
                    let len: usize = header
                        .strip_prefix("Content-Length: ")
                        .and_then(|rest| rest.strip_suffix("\r\n"))
                        .unwrap_or_else(|| panic!("header {header:?}"))
                        .parse()
                        .unwrap();
                    let mut blank = [0; 2];
                    self.reader.read_exact(&mut blank).await.unwrap();
                    assert_eq!(&blank, b"\r\n");
                    let mut body = vec![0; len];
                    self.reader.read_exact(&mut body).await.unwrap();
                    body
                }
                Framing::Lines => {
                    assert_eq!(line.pop(), Some(b'\n'));
                    assert!(!line.contains(&b'\r'));
                    line
                }
            }
        }

        async fn send(&mut self, message: Value) {
            self.framing.write(&mut self.writer, message.to_string().as_bytes(), false, None).await.unwrap();
        }
    }

    fn connect(framing: Framing, handler: Arc<dyn Handler>) -> (Peer, Remote) {
        let (local, remote) = duplex(64 * 1024);
        let (lr, lw) = tokio::io::split(local);
        let (rr, writer) = tokio::io::split(remote);
        let peer = Peer::connect_framed(lr, lw, handler, framing);
        (peer, Remote { framing, reader: BufReader::new(rr), writer })
    }

    fn expected(method: &str, id: Option<&Value>, params: Option<&Value>) -> Value {
        let mut message = json!({ "jsonrpc": "2.0", "method": method });
        if let Some(id) = id {
            message["id"] = id.clone();
        }
        if let Some(params) = params {
            message["params"] = params.clone();
        }
        message
    }

    /// Sends `params` as a notification and as a request, and compares both messages.
    async fn sends<P>(peer: &Peer, remote: &mut Remote, params: P, wire: Option<Value>)
    where
        P: Serialize + Clone + Send + 'static,
    {
        peer.notify("note/\"quoted\"", params.clone()).unwrap();
        assert_eq!(remote.next().await, expected("note/\"quoted\"", None, wire.as_ref()));

        let request = tokio::spawn({
            let peer = peer.clone();
            async move { peer.request::<_, Value>("ask", params, None).await }
        });
        let message = remote.next().await;
        let id = message["id"].clone();
        assert!(id.is_i64(), "{id}");
        assert_eq!(message, expected("ask", Some(&id), wire.as_ref()));
        remote.send(json!({ "jsonrpc": "2.0", "id": id, "result": 1 })).await;
        assert_eq!(request.await.unwrap().unwrap(), json!(1));
    }

    #[derive(Clone, Serialize)]
    struct Document {
        uri: String,
        version: i32,
        text: String,
        ratio: f32,
        missing: Option<u8>,
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn params_reach_the_other_side_and_null_params_are_left_out() {
        for framing in FRAMINGS {
            let (peer, mut remote) = connect(framing, Arc::new(NoopHandler));
            let (p, r) = (&peer, &mut remote);
            sends(p, r, (), None).await;
            sends(p, r, None::<u32>, None).await;
            sends(p, r, Value::Null, None).await;
            sends(p, r, f64::NAN, None).await;
            sends(p, r, "null", Some(json!("null"))).await;
            sends(p, r, json!({ "b": null, "a": [null] }), Some(json!({ "a": [null], "b": null }))).await;
            sends(p, r, BTreeMap::from([(2, "two"), (1, "one")]), Some(json!({ "1": "one", "2": "two" }))).await;
            let tricky = "a \"quote\" \\ slash\nline\r\ttab \u{0}\u{1f} é 漢 \u{2028} \u{1F600}".to_owned();
            sends(p, r, tricky.clone(), Some(json!(tricky))).await;
            let document =
                Document { uri: "file:///a".into(), version: 3, text: tricky.clone(), ratio: 0.1, missing: None };
            let wire = json!({ "uri": "file:///a", "version": 3, "text": tricky, "ratio": 0.1f32, "missing": null });
            sends(p, r, document, Some(wire)).await;
        }
    }

    /// Once, with one framing: megabytes are slow to escape and compare in a debug build.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_two_megabyte_string_arrives_whole() {
        let (peer, mut remote) = connect(Framing::ContentLength, Arc::new(NoopHandler));
        let large = "0123456789\n\"".repeat(175_000);
        sends(&peer, &mut remote, large.clone(), Some(json!(large))).await;
    }

    /// Fails after part of it has been serialized.
    struct Broken;

    impl Serialize for Broken {
        fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            use serde::ser::{Error, SerializeSeq};
            let mut seq = serializer.serialize_seq(None)?;
            seq.serialize_element("x".repeat(100_000).as_str())?;
            Err(S::Error::custom("broken params"))
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn params_that_fail_to_serialize_send_nothing() {
        for framing in FRAMINGS {
            let (peer, mut remote) = connect(framing, Arc::new(NoopHandler));
            let broken = |result: Result<(), RpcError>| match result {
                Err(RpcError::Protocol(message)) => assert_eq!(message, "broken params"),
                other => panic!("{other:?}"),
            };
            broken(peer.notify("note", Broken));
            broken(Peer::prepare_notify("note", Broken).map(drop));
            broken(peer.request::<_, Value>("ask", Broken, None).await.map(drop));
            assert!(peer.inner.pending.lock().is_empty());
            peer.notify("next", 1).unwrap();
            assert_eq!(remote.next().await, expected("next", None, Some(&json!(1))));
        }
    }

    struct Replies;

    impl Handler for Replies {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, _: &str, _: Value) -> Result<Value, (i64, String)> {
            unreachable!("on_request_with_data answers")
        }
        fn on_request_with_data(&self, method: &str, params: Value) -> Result<Value, (i64, String, Option<Value>)> {
            match method {
                "echo" => Ok(params),
                "fail" => Err((7, "no \"way\"\n".into(), None)),
                "data" => Err((8, "why".into(), Some(params))),
                _ => panic!("boom"),
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn replies_carry_the_result_or_the_error() {
        for framing in FRAMINGS {
            let (_peer, mut remote) = connect(framing, Arc::new(Replies));
            let big = json!({ "items": vec!["line\n\"é\"".to_owned(); 8_000] });
            let panicked = json!({ "code": codes::INTERNAL_ERROR, "message": "handler for panic panicked" });
            let cases = [
                (json!(1), "echo", Value::Null, "result", Value::Null),
                (json!("s-2"), "echo", big.clone(), "result", big),
                (json!(3), "fail", Value::Null, "error", json!({ "code": 7, "message": "no \"way\"\n" })),
                (json!(4), "data", json!([1]), "error", json!({ "code": 8, "message": "why", "data": [1] })),
                (json!(5), "panic", Value::Null, "error", panicked),
            ];
            for (id, method, params, key, value) in cases {
                remote.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await;
                let mut wanted = json!({ "jsonrpc": "2.0", "id": id });
                wanted[key] = value;
                assert_eq!(remote.next().await, wanted);
            }
        }
    }

    #[derive(Clone, Serialize)]
    struct Position {
        line: u32,
        character: u32,
    }

    /// Parsing to `Value` would hide a repeated key and the order of the keys.
    #[tokio::test(flavor = "multi_thread")]
    async fn bodies_go_out_byte_for_byte() {
        let (peer, mut remote) = connect(Framing::ContentLength, Arc::new(Replies));
        let text = |body: Vec<u8>| String::from_utf8(body).unwrap();

        peer.notify("note", ()).unwrap();
        assert_eq!(text(remote.next_body().await), r#"{"jsonrpc":"2.0","method":"note"}"#);

        let request = tokio::spawn({
            let peer = peer.clone();
            async move { peer.request::<_, Value>("ask", Position { line: 1, character: 2 }, None).await }
        });
        assert_eq!(
            text(remote.next_body().await),
            r#"{"jsonrpc":"2.0","id":1,"method":"ask","params":{"line":1,"character":2}}"#
        );
        remote.send(json!({ "jsonrpc": "2.0", "id": 1, "result": null })).await;
        assert_eq!(request.await.unwrap().unwrap(), Value::Null);

        remote.send(json!({ "jsonrpc": "2.0", "id": 7, "method": "echo", "params": [1] })).await;
        assert_eq!(text(remote.next_body().await), r#"{"jsonrpc":"2.0","id":7,"result":[1]}"#);
    }

    /// Takes a few bytes per call, so every frame needs many partial writes.
    #[derive(Default)]
    struct Trickle {
        vectored: bool,
        written: Vec<u8>,
        calls: usize,
        flushes: usize,
    }

    impl AsyncWrite for Trickle {
        fn poll_write(mut self: Pin<&mut Self>, _: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
            let n = buf.len().min(7);
            self.written.extend_from_slice(&buf[..n]);
            self.calls += 1;
            Poll::Ready(Ok(n))
        }
        fn poll_write_vectored(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            bufs: &[std::io::IoSlice<'_>],
        ) -> Poll<std::io::Result<usize>> {
            // Like tokio's default, a writer without vectored writes takes one slice per call.
            if !self.vectored {
                let first = bufs.iter().find(|buf| !buf.is_empty()).map_or(&[][..], |buf| &**buf);
                return self.poll_write(cx, first);
            }
            let mut left = 7;
            for buf in bufs {
                let n = buf.len().min(left);
                self.written.extend_from_slice(&buf[..n]);
                left -= n;
            }
            self.calls += 1;
            Poll::Ready(Ok(7 - left))
        }
        fn is_write_vectored(&self) -> bool {
            self.vectored
        }
        fn poll_flush(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            self.flushes += 1;
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    /// Notes whether a call was handed `body` itself rather than a copy of it.
    struct Borrowing {
        body: *const u8,
        borrowed: bool,
        calls: usize,
    }

    impl AsyncWrite for Borrowing {
        fn poll_write(mut self: Pin<&mut Self>, _: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
            self.borrowed |= buf.as_ptr() == self.body;
            self.calls += 1;
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_write_vectored(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            bufs: &[std::io::IoSlice<'_>],
        ) -> Poll<std::io::Result<usize>> {
            self.borrowed |= bufs.iter().any(|buf| buf.as_ptr() == self.body);
            self.calls += 1;
            Poll::Ready(Ok(bufs.iter().map(|buf| buf.len()).sum()))
        }
        fn is_write_vectored(&self) -> bool {
            true
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn a_vectored_writer_takes_the_whole_frame_without_a_copy_of_the_body() {
        let body = br#"{"jsonrpc":"2.0","method":"m"}"#;
        for framing in FRAMINGS {
            let mut out = Borrowing { body: body.as_ptr(), borrowed: false, calls: 0 };
            framing.write(&mut out, body, false, None).await.unwrap();
            assert!(out.borrowed, "{framing:?}: the body was copied");
            assert_eq!(out.calls, 1, "{framing:?}");
        }
    }

    #[tokio::test]
    async fn partial_writes_frame_every_byte_and_flush_once() {
        let body = br#"{"text":"0123456789012345678901234567890123456789"}"#;
        let header = format!("Content-Length: {}\r\n\r\n", body.len());
        let framed = [
            (Framing::ContentLength, [header.as_bytes(), body].concat()),
            (Framing::Lines, [&body[..], b"\n"].concat()),
        ];
        for (framing, wanted) in framed {
            for vectored in [false, true] {
                for timeout in [None, Some(Duration::from_secs(1))] {
                    let mut out = Trickle { vectored, ..Default::default() };
                    framing.write(&mut out, body, false, timeout).await.unwrap();
                    assert_eq!(out.written, wanted, "{framing:?} vectored={vectored} {timeout:?}");
                    assert_eq!((out.calls, out.flushes), (wanted.len().div_ceil(7), 1));
                }
            }
        }
    }

    /// Accepts no bytes. Every other poll is pending, so a write loop that keeps retrying still
    /// lets the test's timeout fire.
    #[derive(Default)]
    struct Full {
        vectored: bool,
        pending: bool,
    }

    impl Full {
        fn refuse(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<usize>> {
            self.pending = !self.pending;
            if self.pending {
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            Poll::Ready(Ok(0))
        }
    }

    impl AsyncWrite for Full {
        fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, _: &[u8]) -> Poll<std::io::Result<usize>> {
            self.refuse(cx)
        }
        fn poll_write_vectored(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            _: &[std::io::IoSlice<'_>],
        ) -> Poll<std::io::Result<usize>> {
            self.refuse(cx)
        }
        fn is_write_vectored(&self) -> bool {
            self.vectored
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn a_writer_that_takes_nothing_ends_with_write_zero() {
        for framing in FRAMINGS {
            for vectored in [false, true] {
                let mut out = Full { vectored, ..Default::default() };
                let write = framing.write(&mut out, b"{}", false, None);
                let result = tokio::time::timeout(Duration::from_secs(1), write).await;
                let kind = result.map(|written| written.map_err(|e| e.kind()));
                assert_eq!(kind, Ok(Err(std::io::ErrorKind::WriteZero)), "{framing:?} vectored={vectored}");
            }
        }
    }
}

/// Reads one frame's header lines and its body as sent.
async fn raw_frame<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R) -> (String, Vec<u8>) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};
    let mut header = String::new();
    loop {
        let start = header.len();
        reader.read_line(&mut header).await.unwrap();
        if &header[start..] == "\r\n" {
            break;
        }
    }
    let len = header.lines().find_map(|l| l.strip_prefix("Content-Length: ")).unwrap().parse().unwrap();
    let mut body = vec![0; len];
    reader.read_exact(&mut body).await.unwrap();
    (header, body)
}

#[tokio::test]
async fn large_messages_are_compressed_only_for_a_peer_that_accepts_gzip() {
    let (client, server) = duplex(64 * 1024);
    let (reader, writer) = tokio::io::split(server);
    let peer = Peer::connect(reader, writer, Arc::new(NoopHandler));
    let mut client = BufReader::new(client);
    let payload = "commit ".repeat(100_000);

    peer.notify("event", &payload).unwrap();
    let (header, body) = raw_frame(&mut client).await;
    assert!(!header.contains("Content-Encoding"));
    assert!(body.len() > payload.len());

    peer.compress_output();
    peer.notify("event", "small").unwrap();
    let (header, body) = raw_frame(&mut client).await;
    assert!(!header.contains("Content-Encoding"));
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["params"], "small");

    peer.notify("event", &payload).unwrap();
    let (header, body) = raw_frame(&mut client).await;
    assert!(header.contains("Content-Encoding: gzip\r\n"));
    assert!(body.len() < payload.len() / 10);

    // The reader of the same version gets the original message, and what follows it.
    peer.notify("event", &payload).unwrap();
    peer.notify("event", "after").unwrap();
    let first = framing::read_message(&mut client).await.unwrap().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&first).unwrap()["params"], payload);
    let next = framing::read_message(&mut client).await.unwrap().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&next).unwrap()["params"], "after");
}

#[tokio::test]
async fn a_compressed_message_cannot_grow_past_the_limit_and_unknown_encodings_fail() {
    let (packed, gzip) = framing::compress(vec![b'x'; 100_000]).await;
    assert!(gzip);
    assert_eq!(framing::gunzip(&packed, 100_000).unwrap().len(), 100_000);
    assert_eq!(framing::gunzip(&packed, 99_999).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
    let mut input = &b"Content-Length: 2\r\nContent-Encoding: br\r\n\r\n{}"[..];
    assert!(framing::read_message(&mut input).await.is_err());
}
