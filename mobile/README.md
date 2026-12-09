# OpenIDEA Mobile

The phone runs the shared workbench against the paired desktop's backend. The desktop must be running the mobile-pairing branch.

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
