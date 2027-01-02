# OpenIDEA Mobile

The phone runs the shared workbench against a running desktop or a standalone `openidea-server`. Files, agent processes and terminals stay on the chosen machine. No OpenIDEA account is required. See [Connect from a phone](../docs/en/guide/remote/mobile.mdx) ([中文](../docs/zh/guide/remote/mobile.mdx)) for setup, switching, agent requests and revocation.

**Add Connection** puts P2P (iroh) pairing first: scan a QR code or enter a pairing code manually for either a desktop or a standalone server (the code identifies the destination), open **Where do I find my QR code?** for setup instructions, or choose **Connect via SSH** for direct SSH. The first hop to a desktop app is always P2P (iroh).

| Route                             | Phone connects to | Where the project runs                                 |
| --------------------------------- | ----------------- | ------------------------------------------------------ |
| **Paired computer (Local)**       | Desktop over P2P  | The running desktop app, including unsaved edits       |
| **Paired computer (via desktop)** | Desktop over P2P  | An SSH, P2P, WSL or Dev Container project via desktop  |
| **Direct connection (P2P)**       | Server over P2P   | The server daemon, without a desktop                   |
| **Direct connection (SSH)**       | Server over SSH   | The same daemon, with an option to start it if stopped |

For direct SSH, put a compatible `openidea-server` on the Linux or macOS account's `PATH`. The phone runs `openidea-server --mobile-stdio`, a phone-scoped attach to the same `h-*.sock` as desktop `--attach` clients. It can start a stopped daemon only after confirmation, never replace a running one. SSH to a computer running the desktop app still reaches the separate server, not the GUI or its remote connections. The phone does not support SSH jump hosts.

A QR code authorizes P2P pairing; it doesn't install an SSH key. **Share Public Key** exports only the public half of the phone's key (iOS Keychain or Android Keystore).

To pair directly with a remote host, open its SSH or P2P project on the desktop. Click the host in the status bar, choose **Pair Mobile Device with ‹host›…**, then scan the QR code or paste the pairing code on the phone. The host appears under **Direct Connections**. No desktop pairing is required, and the desktop can be off while `openidea-server` is running. Use the same host menu to revoke a phone's access. The settings menu's **Pair Mobile Device…** always pairs with the desktop.

A paired computer expands inline on **Connections** to list its local projects (**Local**) alongside open or recent bridged remotes (such as **SSH · Build VM**), keeping both hops explicit and the computer's keys on the computer. Keep the desktop app running to share live edits or open its WSL and Dev Container projects. For SSH and P2P remotes, **Connect without** that computer requests a separate direct P2P grant for the phone. Keep the server running to reconnect independently.

Cold launch loads cached workspaces without opening a project session. Each opened project has a scoped backend window. Switching parks the previous window and releases its streams, so switching back reuses it.

Pairing suggests an editable name based on the phone's persistent public endpoint ID. **Delete** queues a self-unpair for that specific P2P pairing in the same write that removes it from the picker. A pending request retries without starting a workbench session, including after restart. The host checks the authenticated endpoint and pairing ID, not the display name. Direct server grants and SSH keys aren't revoked by deleting a desktop connection on the phone.

## Android

Install the Android SDK (including the platform matching `mobile/gen/android/app/build.gradle.kts`), NDK, an Android emulator or a connected phone, and a compatible JDK. Set `ANDROID_HOME`, `NDK_HOME` and `JAVA_HOME`, and put the SDK's `platform-tools` on PATH.

From the repository root:

```sh
rustup target add aarch64-linux-android
pnpm install
cd mobile
pnpm exec tauri android build --debug --target aarch64 --apk
adb install -r gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
adb shell am start -n ai.l0ng.openidea.mobile/.MainActivity
```

For a live development session, run `pnpm exec tauri android dev` from `mobile/`. Use `pnpm exec tauri` here rather than the repository's desktop-only `pnpm tauri` wrapper.

On the desktop, run **Pair Mobile Device…**, select **Copy Pairing Code**, and paste the code into the phone's pairing screen.

## Pairing relays

The desktop, phone and `openidea-server` share the endpoint builder in `crates/ide-pair`. It adds the OpenIDEA relay in China to iroh's production relays. Each endpoint measures the candidates and chooses a home relay. Direct connections and n0 address lookup remain enabled. The phone's link indicator shows the active path type and round-trip time.

The relay is configurable: Settings › Tools › Mobile Pairing lists the relay URLs (`[mobile] relayUrls` in `settings.toml`, comma-separated), defaulting to `https://122.51.164.233` — point it at your own relay to cut latency, or when the built-in one is unreachable. `openidea-server` reads the same setting from its config directory; the phone reads its own `relays.json` (a JSON array of the same URLs) from its app data directory, falling back to the built-in relay without one. Invalid URLs are skipped with a warning, and a change takes effect on restart. When the desktop pairs over a different relay, the pairing ticket carries it, so the phone reaches the desktop without extra configuration.

Enable **Use only custom relays** (off by default) next to the relay URLs, or set `[mobile] useOnlyCustomRelays = true` in `settings.toml`. Replace the prefilled built-in address with your own relay URL before enabling this option. The explicit list must contain at least one valid HTTP(S) relay URL, must not contain the built-in relay, and at least one configured relay must be reachable. Errors are returned instead of falling back to public relays. This disables N0 public address lookup and iroh's built-in public DNS/DoH fallback; normal system DNS can still resolve explicitly configured relay hostnames. Restart each participating app/server after changing its configuration; existing endpoints and sessions still follow the policy they were created with until restart. On the phone, the previous `relays.json` array continues to use ordinary mode; use an object such as `{"relayUrls":["https://relay.example.net"],"useOnlyCustomRelays":true}` for custom-only. The desktop/server environment override `OPENIDEA_IROH_RELAY_URL` applies only in ordinary mode; the explicit list takes precedence. Configure each participating endpoint. Outbound connections reject pairing tickets and saved addresses containing an unapproved relay even if a direct IP is also present; after changing configuration, re-pair with a fresh ticket as needed. This is not an operating-system network egress allowlist.

## Releasing

`.github/workflows/mobile.yml` builds both platforms at the workspace version. Push a `mobile-v<version>` tag on a commit with that version: the iOS build goes to TestFlight and a signed arm64 APK goes to a draft `mobile-v<version>` release. A manual run of the workflow builds and signs both without uploading. Pull requests that touch the phone app build both unsigned.

Android installs an APK over an older one only when its version is higher, so each Android release needs a new version; TestFlight builds only need a higher build number, which defaults to the time.

To upload from a Mac signed in to the team in Xcode: `mobile/scripts/testflight.sh` (`--no-upload` exports a signed `.ipa`, `--unsigned` only archives).

Starting in April 2027, App Store Connect requires the iOS 27 SDK or later for TestFlight and App Store uploads (ITMS-90725). Before then, select Xcode 27 or later on the release Mac and the iOS CI runner. Check both with `xcodebuild -version` and `xcrun --sdk iphoneos --show-sdk-version`.

The workflow reads the repository secrets `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8` (an App Store Connect API key with the App Manager role) and `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and the variable `ANDROID_CERT_SHA256` (the release key certificate's SHA-256, lowercase hex without colons).
