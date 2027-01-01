use openidea_plugin::{host, mock::MockHost};

#[test]
fn language_for_path_resolves_builtins_and_overrides_without_a_capability() {
    let mock = MockHost::install().with_capabilities(&[]);
    for (path, expected) in [
        ("site.yml", Some("yaml")),
        ("/project/SITE.YML", Some("yaml")),
        ("daemon.json", Some("json")),
        ("app.service", Some("ini")),
        ("config.toml", Some("toml")),
        ("index.d.ts", Some("typescript")),
        ("page.html.tmpl", Some("html")),
        ("Dockerfile.dev", Some("dockerfile")),
        ("Dockerfile.dockerignore", Some("ignore")),
        (".env.local", Some("dotenv")),
        (".envrc", Some("shellscript")),
        ("Makefile.am", Some("makefile")),
        ("foo.tmpl", Some("gotmpl")),
        ("Cargo.lock", Some("toml")),
        ("cargo.lock", Some("toml")),
        (".gitconfig", Some("ini")),
        (".GITCONFIG", Some("ini")),
        ("foo.unknown", None),
        ("notes.txt", None),
        ("", None),
        ("/", None),
    ] {
        assert_eq!(host::language_for_path(path).as_deref(), expected, "{path}");
    }
    mock.set_language_for_path("/a/foo.sources", Some("ansible-sources"));
    assert_eq!(host::language_for_path("foo.sources").as_deref(), Some("ansible-sources"));
    mock.set_language_for_path("foo.sources", None);
    assert_eq!(host::language_for_path("foo.sources"), None);
}
