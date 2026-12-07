# Android WebView shell

This is the fastest Android deliverable for validating the NAS, Subsonic
connection and responsive player on a real phone.

## Requirements

- JDK 17
- Android SDK 35
- Gradle 8.11 or newer

The machine used for this development pass had none of those tools installed,
so this project has not been compiled here.

## Build

```sh
gradle :app:assembleDebug
```

Install the APK, then enter the Web player URL. The dialog accepts the QNAP Web
URL and persists it on the device. You can change it by clearing app data or
adding a settings screen in a later iteration.

## Limits

This shell is intentionally transitional:

- It does not manage native background audio.
- It does not implement offline download.
- It depends on Android WebView media support.

Use the Flutter client when native background playback and cache management are
required. The WebView shell is useful only for immediate integration testing.
