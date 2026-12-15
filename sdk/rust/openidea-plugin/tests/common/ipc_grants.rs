// Shared by the standalone SDK tests and ide-plugin's api_compat test.
pub const CASES: &[(&str, &str, bool)] = &[
    ("ipc:/tmp/app", "/tmp/app", true),
    ("ipc:/tmp/app", "/tmp/app2", false),
    ("ipc: /tmp/app ", "/tmp/app", true),
    ("ipc:/tmp/app ", "/tmp/app ", false),
    ("ipc:/tmp/discord-ipc-*-socket", "/tmp/discord-ipc-0-socket", true),
    ("ipc:/tmp/discord-ipc-*-socket", "/tmp/discord-ipc--socket", true),
    ("ipc:/tmp/discord-ipc-*-socket", "/tmp/discord-ipc-0-socket.bak", false),
    ("ipc:/tmp/*", "/tmp/nested/app", false),
    ("ipc:/tmp/*", "/tmp2/app", false),
    ("ipc:/tmp/a*b*c", "/tmp/a-β-b-c", true),
    ("ipc:/tmp/a*b*c", "/tmp/acb", false),
    ("ipc:/tmp/ab*bc", "/tmp/abc", false),
    (r"ipc:\\.\pipe\demo-*", r"\\.\pipe\demo-0", true),
    (r"ipc:\\.\pipe\demo-*", r"\\.\pipe\demo-0\other", false),
    (r"ipc:\\.\pipe\demo-*", r"\\.\pipe\other-0", false),
];
