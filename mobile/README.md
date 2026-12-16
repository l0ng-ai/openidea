# OpenIDEA Mobile

The phone runs the shared workbench against the paired desktop's backend. A project open on both is one project: the phone and the desktop show the same unsaved edits, agent conversations and terminals.

To pair directly with a remote host instead, open its SSH or P2P project on the desktop. Click the host in the status bar, choose **Pair Mobile Device with ‹host›…**, then scan the QR code or paste the pairing code on the phone. The host appears under **Direct Connections**. No desktop pairing is required, and the desktop can be off while `openidea-server` is running. Use the same host menu to revoke a phone's access. The settings menu's **Pair Mobile Device…** always pairs with the desktop.

Under **Direct Connections**, tap **Allow** next to an SSH host from the desktop’s recent projects. The paired desktop must be online for this step. It reuses an open connection or starts `openidea-server` over SSH in the background without opening a project window. The phone then connects directly and can reconnect while the desktop is off. If the host restarts, start the server again by opening a remote project from the desktop.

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

## Releasing

`.github/workflows/mobile.yml` builds both platforms at the workspace version. Push a `mobile-v<version>` tag on a commit with that version: the iOS build goes to TestFlight and a signed arm64 APK goes to a draft `mobile-v<version>` release. A manual run of the workflow builds and signs both without uploading. Pull requests that touch the phone app build both unsigned.

Android installs an APK over an older one only when its version is higher, so each Android release needs a new version; TestFlight builds only need a higher build number, which defaults to the time.

To upload from a Mac signed in to the team in Xcode: `mobile/scripts/testflight.sh` (`--no-upload` exports a signed `.ipa`, `--unsigned` only archives).

Starting in April 2027, App Store Connect requires the iOS 27 SDK or later for TestFlight and App Store uploads (ITMS-90725). Before then, select Xcode 27 or later on the release Mac and the iOS CI runner. Check both with `xcodebuild -version` and `xcrun --sdk iphoneos --show-sdk-version`.

The workflow reads the repository secrets `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8` (an App Store Connect API key with the App Manager role) and `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and the variable `ANDROID_CERT_SHA256` (the release key certificate's SHA-256, lowercase hex without colons).
