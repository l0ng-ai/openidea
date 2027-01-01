use openidea_plugin::{Error, HttpOptions, HttpRequest, HttpResponse, host, mock::MockHost};

#[test]
fn requests_follow_redirects_unless_the_options_say_otherwise() {
    let mock = MockHost::install().with_capabilities(&["net:api.example.com"]);
    mock.on_fetch(|_| {
        Ok(HttpResponse { status: 307, headers: vec![("location".into(), "/next".into())], body: vec![] })
    });
    let request = HttpRequest::get("https://api.example.com/items");
    let stop = HttpOptions::default().follow_redirects(false);

    host::fetch(&request).unwrap();
    host::fetch_stream(&request).unwrap();
    host::start_fetch(&request, None).unwrap();
    assert_eq!(mock.request_options(), [HttpOptions::default(); 3]);
    assert!(HttpOptions::default().follow_redirects);

    assert_eq!(host::fetch_with_options(&request, &stop).unwrap().status, 307);
    assert_eq!(host::fetch_stream_with_options(&request, &stop).unwrap().status(), 307);
    let pending = host::start_fetch_with_options(&request, None, &stop).unwrap();
    mock.finish_fetches();
    assert_eq!(pending.poll().unwrap().unwrap().status, 307);
    assert_eq!(mock.request_options()[3..], [stop; 3]);
    assert_eq!(mock.requests().len(), 6);
}

#[test]
fn options_change_no_grant() {
    let mock = MockHost::install().with_capabilities(&[]);
    let request = HttpRequest::get("https://api.example.com/items");
    let stop = HttpOptions::default().follow_redirects(false);
    let denied = |e: Option<Error>| matches!(e, Some(Error::Denied(c)) if c == "net:api.example.com");
    assert!(denied(host::fetch_with_options(&request, &stop).err()));
    assert!(denied(host::fetch_stream_with_options(&request, &stop).err()));
    assert!(denied(host::start_fetch_with_options(&request, None, &stop).err()));
    assert!(mock.requests().is_empty() && mock.request_options().is_empty());
}
