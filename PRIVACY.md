# Privacy policy

Last reviewed: 2026-12-21

OpenIDEA runs on your computer. This policy covers the software built from this repository, not the services you connect it to.

## Commitments

- **No telemetry.** No analytics, tracking or crash-reporting SDK, and nothing is sent to the maintainers.
- **No sale or sharing.** The project does not receive, sell or share your code, prompts, settings or credentials.
- **Local by default.** Settings, history, indexes and logs stay on your machine (see [Data directories and logs](docs/en/reference/data-directories.mdx)).
- **You start every connection.** Exports such as trace export, settings sync and download mirrors are off until you set them up.
- **Changes are visible.** A change that adds a destination or a kind of data must update this policy ([AGENTS.md](AGENTS.md#privacy)).

## Connections

| Destination                                                                                                               | What is sent and why                                                                                                                                                                                                     | Control                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| GitHub releases of `l0ng-ai/openidea`                                                                                     | Update check and download, and the official plugin index. GitHub sees your IP. Updates are signature-checked.                                                                                                            | Update settings                                                                                           |
| Package, tool and symbol hosts (GitHub, npm, PyPI, Maven Central, NuGet, Adoptium, Microsoft symbol servers, and similar) | Package requests to install language servers, debuggers and SDKs.                                                                                                                                                        | Use your own registry, or skip the tool                                                                   |
| MCP, ACP agent and GitHub registries                                                                                      | Search and install requests.                                                                                                                                                                                             | Don't use the pickers                                                                                     |
| Download mirror (`githubMirror`, empty by default)                                                                        | GitHub download URLs go to the mirror operator.                                                                                                                                                                          | Leave empty                                                                                               |
| AI model services you configure, and agents you install                                                                   | Prompts and code context go to that provider, under its policy.                                                                                                                                                          | Configure none                                                                                            |
| Provider usage endpoints                                                                                                  | Your existing login, to that provider, to show subscription limits.                                                                                                                                                      | Unconfirmed: the Usage limits setting hides the display, and we haven't checked that it stops the request |
| Pairing relays and address lookup (mobile pairing, P2P remote development)                                                | Your public key and connection metadata, including your IP, go to iroh's public relays and lookup service (run by n0). No relay is built in, and `mobile.relayUrls` adds yours. Session content is end-to-end encrypted. | Don't pair. Address lookup can't be turned off yet                                                        |
| OTLP endpoint (empty by default)                                                                                          | Agent traces to your collector. Only global settings can set it.                                                                                                                                                         | Leave empty                                                                                               |
| WebDAV server (Settings Sync)                                                                                             | Your settings files, to your server.                                                                                                                                                                                     | Don't enable                                                                                              |
| Servers you connect to (SSH, databases, HTTP client, Git hosts)                                                           | What you send them.                                                                                                                                                                                                      | Don't connect                                                                                             |

The web view limits scripts and network calls to the app's backend, but it can load images over HTTP and HTTPS. That reveals your IP to the image host.

Plugins and agents you install can make their own requests. Untrusted projects open in Restricted Mode.

## Verify and report

Run the app behind an intercepting proxy to check this table, and report any other traffic as a bug. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Other questions go in a GitHub issue.
