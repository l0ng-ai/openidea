# Privacy policy

Last reviewed: 2026-12-21

OpenIDEA is a desktop IDE that runs on your computer. This policy says what data the software handles, where it goes, and what the project commits to. It describes the software as built from this repository; it does not cover the services you choose to connect it to.

## Our commitments

- **No telemetry.** OpenIDEA contains no analytics, usage tracking, advertising or crash-reporting SDK, and sends none of that data to the maintainers or anyone else.
- **No sale or sharing of user data.** The project does not receive, sell, rent or share your code, files, prompts, settings, credentials or identifiers with third parties.
- **Local by default.** Settings, history, indexes, caches and logs stay on your machine (see [Data directories and logs](docs/en/reference/data-directories.mdx)).
- **You start every connection.** The app contacts an external service only for a feature you use or a service you configure, and only the data that feature needs.
- **Opt-in for anything that exports data.** Trace export, settings sync and download mirrors are off until you configure them.
- **Changes are visible.** A change that adds an outbound destination or a new kind of data must update this policy in the same pull request (see [AGENTS.md](AGENTS.md#privacy)).

## Data stored on your device

OpenIDEA keeps settings, recent projects, Local History, scratch files, installed plugins, symbol indexes, downloaded tools, agent session records and logs in its data directories, and per-project settings in `.openidea/`. Agent observability summaries are written locally and are on by default; they are uploaded only if you set an OTLP endpoint (below). Credentials for model services are resolved by the backend only, for the endpoint you saved. To remove everything, close the app and delete the directories listed in the page above.

## Connections the software can make

Each row is triggered by a feature or a setting, not by the app running in the background.

| Destination | Purpose | What is sent | Control |
| --- | --- | --- | --- |
| `github.com/l0ng-ai/openidea` releases | Update check and download; official plugin index | A normal HTTPS request, which reveals your IP address to GitHub. Updates are verified against a signed key. | Update settings |
| Package and tool hosts (GitHub, npm, PyPI, Maven Central, `dl.google.com`, and similar) | Install language servers, debuggers, SDKs and agent bridges | Package or file requests | Use a company registry or mirror; do not install the tool |
| MCP registry (`api.mcp.github.com`), ACP registry, `skills.sh`/GitHub | Find and install MCP servers, agents and skills | Your search and install requests | Do not use the pickers |
| Download mirror (`githubMirror`, empty by default) | Optional proxy prefix for GitHub downloads | The GitHub download URL, visible to the mirror operator | Leave empty |
| AI model services you configure | Chat, completion and agent features | The prompts and code context you submit, plus the credential you saved, sent to that provider | Configure none, or choose the provider |
| Agents you install (for example Claude Code, Codex) | Run as separate programs | Whatever that agent sends to its own vendor, under the vendor's policy | Do not install them |
| Provider usage endpoints | Show subscription limits in Session Info | Your existing login for that provider, sent to that provider | Turn off Usage limits in Settings › Agents › General |
| OTLP endpoint (`otlpEndpoint`, empty by default) | Export agent traces to a collector you run | Agent trace data to the endpoint you set. Secret-bearing headers are refused. Only global settings can set it; a project cannot. | Leave empty |
| WebDAV server (Settings Sync) | Sync settings between your computers | Your settings files, to the server you choose | Do not enable Settings Sync |
| Servers you connect to (SSH, remote development, databases, HTTP client, Git hosts) | The features themselves | What you send them | Do not connect |

The app's web view only allows connections to its own backend (a content security policy sets `connect-src ipc:`), so interface code cannot contact other hosts directly.

## Plugins and agents

Plugins and agent extensions you install run with the permissions you grant and may make their own network requests. Review them before installing. Projects you have not trusted open in Restricted Mode, which blocks commands such as the Claude Code status line and database tools.

## Security of your data

Credentials for model services are held in a secret store and resolved only by the backend, and secret-bearing headers are refused in trace export. Contributors must keep secrets out of logs and exports (see AGENTS.md). Report a vulnerability privately as described in [SECURITY.md](SECURITY.md).

## Verify it yourself

The source is open under Apache 2.0. To check behaviour, run the app behind an intercepting proxy or a per-application firewall and watch the destinations at start-up and while idle; you should see no destination beyond those in the table above. Please report any other traffic as a bug.

## Children

OpenIDEA is a developer tool and is not directed at children.

## Changes and contact

We update this policy in this repository, and the review date above changes with it. Questions and concerns can be raised in a GitHub issue, or privately through the security advisory form in [SECURITY.md](SECURITY.md).
