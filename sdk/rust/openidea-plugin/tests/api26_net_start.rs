use openidea_plugin::{Error, Event, HttpRequest, HttpResponse, host, mock::MockHost};

#[test]
fn a_started_request_is_checked_at_start_and_its_outcome_is_polled_once() {
    let mock = MockHost::install().with_capabilities(&[]);
    mock.on_fetch(|r| Ok(HttpResponse { status: 200, headers: vec![], body: r.url.clone().into_bytes() }));
    assert!(matches!(
        host::start_fetch(&HttpRequest::get("https://api.example.com/items"), None),
        Err(Error::Denied(c)) if c == "net:api.example.com"
    ));
    let mock = mock.with_capabilities(&["net:api.example.com"]);
    let secret = HttpRequest::get("https://api.example.com/items").header("Authorization", "Bearer {{secret:token}}");
    assert!(matches!(host::start_fetch(&secret, None), Err(Error::Denied(c)) if c == "secrets"));
    assert!(mock.requests().is_empty(), "refused requests are never sent");
    assert!(host::start_fetch(&HttpRequest::get("https://api.example.com/items"), Some("")).is_err());

    let pending = host::start_fetch(&HttpRequest::get("https://api.example.com/items"), Some("items")).unwrap();
    assert!(pending.poll().is_none(), "in flight");
    assert_eq!(mock.finish_fetches(), [Event::Timer("items".into())]);
    let response = pending.poll().unwrap().unwrap();
    assert_eq!(response.body, b"https://api.example.com/items");
    assert!(matches!(pending.poll(), Some(Err(Error::Invalid(_)))), "taken once");
}

#[test]
fn at_most_eight_are_pending_and_cancel_or_drop_frees_one() {
    let mock = MockHost::install().with_capabilities(&["net:api.example.com"]);
    mock.on_fetch(|_| Ok(HttpResponse { status: 204, headers: vec![], body: vec![] }));
    let request = HttpRequest::get("https://api.example.com/");
    let mut pending: Vec<_> = (0..8).map(|_| host::start_fetch(&request, None).unwrap()).collect();
    assert!(matches!(host::start_fetch(&request, None), Err(Error::Invalid(m)) if m.contains("at most eight")));
    pending[0].cancel();
    assert!(matches!(pending[0].poll(), Some(Err(Error::Cancelled))));
    pending.remove(1);
    let last = host::start_fetch(&request, None).unwrap();
    assert!(mock.finish_fetches().is_empty(), "no timers asked for");
    assert_eq!(last.poll().unwrap().unwrap().status, 204);
}
