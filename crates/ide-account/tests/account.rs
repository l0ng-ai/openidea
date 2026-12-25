//! The account against a stand-in service on this computer.

use ide_account::Account;
use ide_account::reviews::{ReportReason, ReportTarget, ReviewNewsKind, ReviewSort};
use ide_core::CancellationToken;
use ide_core::error::ErrorKind;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

type Requests = Arc<Mutex<Vec<String>>>;

/// Answers every request with what `answer` makes of its head and body; keeps them.
fn service(answer: impl Fn(&str) -> (u16, String) + Send + 'static) -> (String, Requests) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Requests::default();
    let seen = requests.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let request = read(&mut stream);
            let (status, body) = answer(&request);
            seen.lock().unwrap().push(request);
            let head = format!("HTTP/1.1 {status} -\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
            stream.write_all(format!("{head}{body}").as_bytes()).unwrap();
        }
    });
    (url, requests)
}

fn read(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let text = String::from_utf8_lossy(&bytes).into_owned();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length = head
                .lines()
                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                .unwrap_or(0);
            if body.len() >= length {
                return text;
            }
        }
        let count = stream.read(&mut buffer).unwrap();
        if count == 0 {
            return text;
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
}

/// The browser, coming back from the sign-in page `url` with `query`; its page.
fn come_back(url: &str, query: &str) -> std::thread::JoinHandle<String> {
    let page = reqwest::Url::parse(url).unwrap();
    let value = |name: &str| page.query_pairs().find(|(k, _)| k == name).unwrap().1.into_owned();
    let back = reqwest::Url::parse(&value("redirect_uri")).unwrap();
    let address = format!("127.0.0.1:{}", back.port().unwrap());
    let target = format!("{}?{query}&state={}", back.path(), value("state"));
    std::thread::spawn(move || {
        let get = |target: &str| {
            let mut stream = TcpStream::connect(&address).unwrap();
            stream.write_all(format!("GET {target} HTTP/1.1\r\nhost: x\r\n\r\n").as_bytes()).unwrap();
            let mut page = String::new();
            stream.read_to_string(&mut page).unwrap();
            page
        };
        assert!(get("/callback?code=forged&state=wrong").starts_with("HTTP/1.1 404"));
        get(&target)
    })
}

fn standard(request: &str) -> (u16, String) {
    let line = request.lines().next().unwrap();
    if line.starts_with("POST /v1/auth/token ") {
        (200, r#"{"token":"secret-token","session_id":"s1","expires_at":1}"#.into())
    } else if line.starts_with("GET /v1/me ") {
        let me = r#"{"id":"u1","display_name":"Ann","avatar_url":null,"banned":false,"identities":[{"provider":"github","login":"ann"}]}"#;
        (200, me.into())
    } else if line.starts_with("GET /v1/sessions ") {
        let list = r#"{"sessions":[{"id":"s1","device_name":"Mac","created_at":1700000000000,"last_used_at":1700000000000,"current":true}]}"#;
        (200, list.into())
    } else {
        (204, String::new())
    }
}

fn account(url: &str) -> (Account, tempfile::TempDir) {
    ide_ssh::secrets::testing::use_memory_store();
    let dir = tempfile::tempdir().unwrap();
    (Account::new(url, dir.path().join("account.json")), dir)
}

async fn sign_in(account: &Account) {
    let mut browser = None;
    account
        .sign_in("Mac", &CancellationToken::new(), |url| {
            browser = Some(come_back(url, "code=one-time"));
            Ok(())
        })
        .await
        .unwrap();
    let page = tokio::task::spawn_blocking(|| browser.unwrap().join().unwrap()).await.unwrap();
    assert!(page.contains("Signed in to OpenIDEA"), "{page}");
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_in_keeps_the_session_and_signs_out() {
    let (url, requests) = service(standard);
    let (account, dir) = account(&url);
    assert_eq!(account.profile().await.unwrap(), None);
    assert!(requests.lock().unwrap().is_empty(), "nobody is signed in: nothing to ask");

    sign_in(&account).await;
    assert!(requests.lock().unwrap()[0].contains(r#""code":"one-time""#));

    // The next start finds the session; its token is not in a file.
    let restarted = Account::new(&url, dir.path().join("account.json"));
    assert_eq!(restarted.profile().await.unwrap().unwrap().display_name, "Ann");
    assert!(requests.lock().unwrap().last().unwrap().to_lowercase().contains("authorization: bearer secret-token"));
    assert!(ide_ssh::secrets::testing::files_containing(dir.path(), "secret-token").is_empty());
    assert_eq!(restarted.sessions().await.unwrap()[0].device_name, "Mac");

    restarted.sign_out().await;
    assert!(requests.lock().unwrap().last().unwrap().starts_with("DELETE /v1/sessions/current "));
    assert!(!restarted.is_signed_in());
    assert!(!Account::new(&url, dir.path().join("account.json")).is_signed_in());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_the_service_ended_is_forgotten_but_an_outage_keeps_it() {
    let status = Arc::new(Mutex::new(503));
    let answers = status.clone();
    let (url, _) = service(move |request| {
        if request.starts_with("GET /v1/me ") {
            (*answers.lock().unwrap(), r#"{"error":{"code":"x","message":"Not now"}}"#.into())
        } else {
            standard(request)
        }
    });
    let (account, _dir) = account(&url);
    sign_in(&account).await;
    assert_eq!(account.profile().await.unwrap_err().message, "Not now");
    assert!(account.is_signed_in());
    *status.lock().unwrap() = 401;
    assert_eq!(account.profile().await.unwrap(), None);
    assert!(!account.is_signed_in());
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_out_and_can_be_cancelled_without_the_service() {
    let (account, _dir) = account("http://127.0.0.1:1");
    let cancel = CancellationToken::new();
    cancel.cancel();
    let error = account.sign_in("Mac", &cancel, |_| Ok(())).await.unwrap_err();
    assert_eq!(error.kind, ErrorKind::Cancelled);

    let mut browser = None;
    let refused = account
        .sign_in("Mac", &CancellationToken::new(), |url| {
            browser = Some(come_back(url, "error=access_denied"));
            Ok(())
        })
        .await
        .unwrap_err();
    assert_eq!(refused.message, "The sign-in was cancelled on GitHub");
    let page = tokio::task::spawn_blocking(|| browser.unwrap().join().unwrap()).await.unwrap();
    assert!(page.contains("Sign-in failed"));
    account.sign_out().await;
}

#[tokio::test]
async fn revokes_only_what_looks_like_a_session() {
    let (account, _dir) = account("http://127.0.0.1:1");
    assert_eq!(account.revoke("../me").await.unwrap_err().kind, ErrorKind::InvalidInput);
}

#[tokio::test(flavor = "multi_thread")]
async fn reads_reviews_without_an_account_and_writes_them_with_one() {
    const REVIEW: &str = r#"{"id":"r1","rating":4,"body":"Good","language":null,"plugin_version":"1.0.0","author":{"display_name":"Bob","avatar_url":null},"created_at":1700000000000,"updated_at":1700000000000,"reply":null"#;
    let (url, requests) = service(|request| {
        let line = request.lines().next().unwrap();
        if line.starts_with("GET /v1/plugins/alice.arthas/reviews?") {
            let rating = r#"{"count":1,"average":null,"distribution":[0,0,0,1,0]}"#;
            (200, format!(r#"{{"rating":{rating},"reviews":[{REVIEW}}}],"next_cursor":"4_1700_r1"}}"#))
        } else if line.starts_with("GET /v1/plugins/alice.arthas/me ") {
            (200, format!(r#"{{"review":{REVIEW},"hidden":true}},"owner":false}}"#))
        } else if line.starts_with("GET /v1/plugins/new.plugin/me ") {
            (200, r#"{"review":null,"owner":true}"#.into())
        } else {
            standard(request)
        }
    });
    let last = || requests.lock().unwrap().last().unwrap().clone();
    let (account, _dir) = account(&url);
    let page = account.reviews("alice.arthas", ReviewSort::Lowest, Some("4_1700_r1")).await.unwrap();
    assert!(last().starts_with("GET /v1/plugins/alice.arthas/reviews?sort=lowest&cursor=4_1700_r1 "));
    assert!(!last().to_lowercase().contains("authorization"));
    assert_eq!((page.rating.count, page.reviews[0].author.display_name.as_str()), (1, "Bob"));
    assert_eq!(page.next_cursor.as_deref(), Some("4_1700_r1"));
    assert_eq!(account.own_review("alice.arthas").await.unwrap(), None);
    let refused = account.save_review("alice.arthas", 5, "Hi", "1.0.0", None).await.unwrap_err();
    assert_eq!(refused.kind, ErrorKind::PermissionDenied);

    sign_in(&account).await;
    let own = account.own_review("alice.arthas").await.unwrap().unwrap();
    assert!(own.hidden && !own.owner && own.review.is_some());
    let own = account.own_review("new.plugin").await.unwrap().unwrap();
    assert!(own.owner && own.review.is_none());
    account.save_review("alice.arthas", 5, " Hi ", "1.0.0", Some("zh-CN")).await.unwrap();
    assert!(last().starts_with("PUT /v1/plugins/alice.arthas/review "));
    assert!(last().contains(r#""body":"Hi""#) && last().contains(r#""language":"zh-CN""#));
    account.reply("r1", None).await.unwrap();
    assert!(last().starts_with("DELETE /v1/reviews/r1/reply "));
    account.report("r1", ReportTarget::Reply, ReportReason::OffTopic, "").await.unwrap();
    assert!(last().contains(r#""reason":"off-topic""#) && last().contains(r#""target":"reply""#));
    assert!(account.reviews("../../me", ReviewSort::Newest, None).await.is_err());
}

#[tokio::test]
async fn hands_out_unread_news_once_and_marks_it_read() {
    const ENTRY: &str = r#""review_id":"r1","from":"Bob""#;
    let (url, requests) = service(|request| {
        let line = request.lines().next().unwrap();
        if line.starts_with("GET /v1/notifications ") {
            let entries = [("review", 30, false), ("reply", 20, false), ("review", 10, true)].map(|(kind, at, read)| {
                format!(r#"{{"id":"{at}","kind":"{kind}","plugin":"alice.arthas",{ENTRY},"created_at":{at},"read":{read}}}"#)
            });
            (200, format!(r#"{{"notifications":[{}]}}"#, entries.join(",")))
        } else if line.starts_with("POST /v1/notifications/read ") {
            (204, String::new())
        } else {
            standard(request)
        }
    });
    let (account, _dir) = account(&url);
    assert!(account.take_news().await.unwrap().is_empty());
    assert!(requests.lock().unwrap().is_empty(), "nobody is signed in");

    sign_in(&account).await;
    let news = account.take_news().await.unwrap();
    assert_eq!(news.iter().map(|n| n.kind).collect::<Vec<_>>(), [ReviewNewsKind::Review, ReviewNewsKind::Reply]);
    assert_eq!((news[0].plugin.as_str(), news[0].from.as_str()), ("alice.arthas", "Bob"));
    let asked = requests.lock().unwrap().len();
    assert!(requests.lock().unwrap()[asked - 1].contains(r#"{"until":30}"#));
    assert!(account.take_news().await.unwrap().is_empty(), "another window");
    assert_eq!(requests.lock().unwrap().len(), asked);
}
