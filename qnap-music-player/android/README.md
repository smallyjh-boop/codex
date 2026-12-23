# Flutter client

> Superseded by `../android-app/`. Never compiled; kept for reference only.

This is the native Android client source, using:

- Flutter and Riverpod.
- just_audio and audio_service.
- Dio and Subsonic token authentication.
- Drift/SQLite for indexed metadata and download records.
- `flutter_secure_storage` for server credentials.

## What is implemented

- Login and server normalization.
- Recent albums.
- Album detail and queue playback.
- Search.
- Media notification and hardware controls via`audio_service`.
- Sequential, resumable download implementation with temporary files and
  atomic rename.

## What still requires a real device

- Android background playback and media notifications.
- HTTP, HTTPS and Tailscale network switching.
- FLAC, AAC, MP3, and server-transcoded files.
- Cache eviction policy and battery behavior.
- iOS audio session, which is intentionally secondary to the Web client.

## Generate and build

The source was written without a Flutter SDK installed on this development
machine.

```sh
cd android
flutter create --platforms=android,ios --org dev.qnapmusic .
flutter pub get
dart run build_runner build --delete-conflicting-outputs
flutter analyze
flutter run
```

`flutter create` should add the missing Gradle wrapper and standard iOS
project files. Its generated files must be reviewed before the first build.
`db.g.dart` is generated from [`lib/data/db.dart`](lib/data/db.dart) and is not
committed yet.

Do not ship a release APK until:

1. `flutter analyze` passes.
2. A signed release build has been tested on an arm64 Android device.
3. A real Subsonic server has completed login, album, search and stream tests.
4. Cached and pinned downloads can be identified and removed.
