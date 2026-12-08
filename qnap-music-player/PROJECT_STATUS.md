# Project status

## Delivered

### Documentation

- Architecture and open-source baseline.
- MVP acceptance criteria.
- Deployment and security.
- Android implementation route.
- Risk register and prerequisites.

### Web / iOS first pass

- Responsive desktop and phone UI.
- Subsonic token authentication.
- Recent albums and album detail.
- Search, queue and browser media controls.
- PWA manifest and application shell cache.
- Same-origin nginx proxy for `/rest/*`.
- Automated end-to-end mobile browser test.

### NAS deployment

- Docker Compose with Navidrome.
- Target hardware: TS-453D, Intel J4125, QTS 5.211.3683.
- Read-only music mount.
- Persistent data directory.
- Web client container.
- Tailscale Serve instructions.

### Android

- Native WebView shell source.
- Flutter native client source with login, library, album, search, playback
  service and sequential download implementation.

## Verified here

```json
{"result":"E2E_OK","albums":2,"playback":"Lights","search":"Sunrise","pwa":"controlled"}
```

The Web JavaScript passes syntax checks. All expected Web assets return HTTP
200 from the local preview server. The end-to-end test also requires a
controlled service worker, so the offline application shell is exercised.

The full regression suite also verifies authentication failures, persisted
server/username preferences, password non-persistence, mobile and desktop
layouts without horizontal overflow, queue controls, end-of-queue behavior,
logout cleanup, search empty states, and offline PWA shell startup.

### Verified against real Navidrome 0.65.0 (docker compose, not yet on QNAP)

Admin creation, scan, Web login, newest albums, playback, range seeking (206),
Chinese-title search, cover art, proxy surviving a Navidrome restart, and
server-side MP3 transcoding for formats the browser cannot decode (tested with
WMA) including seeking inside a transcoded stream via `timeOffset`.

## Known limitations

- Home shows the 36 newest albums only; no artist/genre browsing or paging yet.
- Plays are not reported to Navidrome (`scrobble`), so play counts stay at 0.
- The password is not stored, so a page reload asks for login again.
- No bitrate cap for remote (Tailscale) listening; lossless files stream as-is.

## Not verified here

- Docker deployment on the user's NAS.
- Navidrome against the real music library.
- Tailscale Serve from an iPhone.
- Android APK compilation, because Flutter/Android SDK are absent.
- iOS background playback; the first pass deliberately uses Web.
- DSD/APE transcoding with real files.

## Next executable step

Deploy `deploy/docker-compose.yml` on the NAS with the actual music path, then
open the Web player from LAN. If it scans and plays correctly, build the
Android shell or Flutter client on a machine with JDK 17 and Android SDK 35.

## Build order

1. Start `deploy/` on the NAS and verify the real library.
2. Open the Web address from LAN and Tailscale on iPhone.
3. Build `android-shell/` when only immediate Web validation is needed.
4. Generate Flutter platform files, run `build_runner`, and build `android/`.
